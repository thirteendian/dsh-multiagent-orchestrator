/**
 * rc.5-compatible Session projection for `subagentModelSelectionPolicy`.
 *
 * The Host package `@deepseek-ai/dsh-tool-subagent` owns this projection
 * (`src/model-selection-state.ts` in DSH 0.2.2-rc.5). A plugin cannot import
 * that TS source: it is not a public export, and the settings service's
 * `current()` is private. Re-registering the same key/stateVersion followed by
 * `handle.stateOf(session)` shares the platform unit instead.
 *
 * Compatibility facts verified in the rc.5 registry source
 * (`@deepseek-ai/dsh-session-projection/src/index.ts`):
 * - `register()` compares only `key`, `stateVersion`, and `wire.summary` for a
 *   shared key. It never compares the `stateSchema` object identity, and the
 *   only runtime call on `stateSchema` is `parse(value)` during checkpoint
 *   restore. A small local Zod-compatible `.parse` is therefore sufficient and
 *   needs no runtime dependency.
 * - The first live registrant owns `init`/`apply`/`stateSchema`; later
 *   registrants only add references. So this definition must stay
 *   behaviourally identical to the platform one.
 * - `register()` returns an exotic thenable that is also the effect disposer;
 *   awaiting it yields the handle. The wrapper below normalizes either that
 *   shape or a plain `Promise<ProjectionHandle>` without assuming platform
 *   internals.
 *
 * The platform schema is
 * `z.array(z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict()).min(1).nullable()`:
 * nullable, non-empty, exactly two string fields per route, and (as with Zod)
 * duplicate routes are rejected by `apply` rather than by the durable schema.
 */

/** Projection key shared with the platform's subagent tool. */
export const SUBAGENT_MODEL_SELECTION_POLICY_KEY = 'subagentModelSelectionPolicy';

/** Durable projection version shared with the platform's subagent tool. */
export const SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION = 1;

/** Log-only Session event that records the authorized child routes. */
export const SUBAGENT_MODEL_SELECTION_POLICY_EVENT = 'subagent/model-selection-policy';

/**
 * @typedef {{ provider: string, model: string }} AllowedModelRoute
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Copy exactly one route, dropping prototype or extra fields so projection
 * state stays canonical and JSON-safe.
 * @param {AllowedModelRoute} route
 * @returns {AllowedModelRoute}
 */
function cloneRoute(route) {
  return { provider: route.provider, model: route.model };
}

/**
 * Reject malformed or duplicate route policy entries at a durable or
 * configuration boundary. Mirrors rc.5 `assertAllowedModelRoutes`: extra keys
 * are tolerated here (the event boundary historically did), while persisted
 * state is validated separately by {@link subagentModelSelectionPolicySchema}.
 * @param {unknown} routes
 * @returns {asserts routes is AllowedModelRoute[]}
 */
export function assertAllowedModelRoutes(routes) {
  if (!Array.isArray(routes)) {
    throw new Error('subagent model selection requires an array of routes');
  }
  const seen = new Set();
  for (const candidate of routes) {
    if (
      !isPlainRecord(candidate)
      || !('provider' in candidate)
      || typeof candidate.provider !== 'string'
      || !('model' in candidate)
      || typeof candidate.model !== 'string'
      || candidate.provider.length === 0
      || candidate.model.length === 0
    ) {
      throw new Error('subagent model selection requires non-empty provider and model ids');
    }
    const provider = candidate.provider;
    const model = candidate.model;
    const key = `${provider}\0${model}`;
    if (seen.has(key)) {
      throw new Error(`subagent model selection repeats route "${provider}/${model}"`);
    }
    seen.add(key);
  }
}

/**
 * Validate and detach a persisted projection state.
 *
 * Zod-compatible surface (`.parse`) is what the registry calls; `safeParse` and
 * the Standard Schema `~standard` entry point make the object usable by hosts
 * that validate opportunistically. No Zod instance is imported, so the plugin
 * adds no runtime dependency.
 * @param {unknown} value
 * @returns {AllowedModelRoute[] | null}
 */
function parsePolicyState(value) {
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error('subagent/model-selection-policy state must be null or an array of routes');
  }
  if (value.length === 0) {
    throw new Error('subagent/model-selection-policy requires at least one route');
  }
  const routes = [];
  for (let index = 0; index < value.length; index += 1) {
    const candidate = value[index];
    if (!isPlainRecord(candidate)) {
      throw new Error(`subagent/model-selection-policy route at index ${index} must be an object`);
    }
    const keys = Object.keys(candidate);
    if (
      keys.length !== 2
      || !Object.hasOwn(candidate, 'provider')
      || !Object.hasOwn(candidate, 'model')
    ) {
      throw new Error(
        `subagent/model-selection-policy route at index ${index} must contain only "provider" and "model"`,
      );
    }
    const { provider, model } = candidate;
    if (typeof provider !== 'string' || provider.length === 0
      || typeof model !== 'string' || model.length === 0) {
      throw new Error(
        `subagent/model-selection-policy route at index ${index} requires non-empty provider and model ids`,
      );
    }
    routes.push({ provider, model });
  }
  return routes;
}

/**
 * Minimal Zod/StandardSchema-compatible schema for the durable state.
 *
 * The rc.5 registry only calls `parse`, but exposing both surfaces keeps this
 * object usable by a host that performs its own compatibility validation.
 */
export const subagentModelSelectionPolicySchema = Object.freeze({
  parse: parsePolicyState,
  /**
   * @param {unknown} value
   * @returns {{ success: true, data: AllowedModelRoute[] | null } | { success: false, error: Error }}
   */
  safeParse(value) {
    try {
      return { success: true, data: parsePolicyState(value) };
    } catch (error) {
      return { success: false, error };
    }
  },
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-multiagent-orchestrator',
    /**
     * @param {unknown} value
     * @returns {{ value: AllowedModelRoute[] | null } | { issues: { message: string }[] }}
     */
    validate(value) {
      try {
        return { value: parsePolicyState(value) };
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
      }
    },
  }),
});

/**
 * Projection definition accepted by `ctx.sessionProjections.register()`.
 *
 * Host-only: no `wire` view, so the policy is never sent to clients. `init`
 * yields null; `apply` accepts only the first
 * `subagent/model-selection-policy` event and validates it before returning a
 * detached route array. Later events keep the previous state reference, which
 * is what the registry's `Object.is` change detection expects.
 */
export const subagentModelSelectionPolicyDefinition = Object.freeze({
  key: SUBAGENT_MODEL_SELECTION_POLICY_KEY,
  stateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
  stateSchema: subagentModelSelectionPolicySchema,
  init: () => null,
  /**
   * @param {AllowedModelRoute[] | null} policy
   * @param {{ type?: string, data?: { allowedModels?: unknown } }} event
   * @returns {AllowedModelRoute[] | null}
   */
  apply(policy, event) {
    if (policy !== null || event?.type !== SUBAGENT_MODEL_SELECTION_POLICY_EVENT) {
      return policy;
    }
    const allowedModels = event?.data?.allowedModels;
    assertAllowedModelRoutes(allowedModels);
    if (allowedModels.length === 0) {
      throw new Error('subagent/model-selection-policy requires at least one route');
    }
    return allowedModels.map(cloneRoute);
  },
});

/**
 * Resolve the registry seam accepted by
 * {@link registerSubagentModelSelectionPolicy}.
 * @param {Function | { register: Function }} register
 * @returns {(definition: object) => unknown}
 */
function resolveRegister(register) {
  if (typeof register === 'function') return register;
  if (isPlainRecord(register) && typeof register.register === 'function') {
    return (definition) => register.register(definition);
  }
  throw new TypeError(
    'registerSubagentModelSelectionPolicy requires ctx.sessionProjections.register or a { register } object',
  );
}

/**
 * Validate and detach one resolved projection handle.
 * @param {unknown} handle
 * @returns {{ stateOf: (session: object) => unknown }}
 */
function assertProjectionHandle(handle) {
  if (!isPlainRecord(handle) || typeof handle.stateOf !== 'function') {
    throw new Error('sessionProjections.register() did not resolve to a projection handle with stateOf(session)');
  }
  return handle;
}

/**
 * Register the shared policy projection on behalf of the Host.
 *
 * The returned `ready` promise resolves to the registry handle; `handle` is the
 * same value once resolved, and `dispose` releases this registration exactly
 * once. The registry reference-counts the key, so several Host consumers may
 * register it independently and the last `dispose` removes it from live drives.
 *
 * Pass a bound seam: `(definition) => ctx.sessionProjections.register(definition)`
 * or `ctx.sessionProjections.register.bind(ctx.sessionProjections)`. Passing
 * the bare method loses its `this`; passing the `ctx.sessionProjections` object
 * itself is also accepted and keeps the receiver.
 *
 * @param {Function | { register: Function }} register `ctx.sessionProjections.register`.
 * @returns {{
 *   ready: Promise<{ stateOf: (session: object) => unknown }>,
 *   readonly handle: { stateOf: (session: object) => unknown } | undefined,
 *   dispose: () => Promise<void>,
 *   disposer: () => Promise<void>,
 * }}
 */
export function registerSubagentModelSelectionPolicy(register) {
  const registerFn = resolveRegister(register);
  const rawRegistration = registerFn(subagentModelSelectionPolicyDefinition);

  /** @type {{ stateOf: (session: object) => unknown } | undefined} */
  let resolvedHandle;
  const ready = Promise.resolve(rawRegistration).then((handle) => {
    resolvedHandle = assertProjectionHandle(handle);
    return resolvedHandle;
  });
  // A Host may register fire-and-forget; never let an unobserved rejection
  // surface as an unhandled rejection while still rejecting `ready`.
  void ready.catch(() => {});

  /** @type {Promise<void> | undefined} */
  let disposal;
  const dispose = () => {
    disposal ??= (async () => {
      if (typeof rawRegistration === 'function') {
        // rc.5 returns the effect disposer itself (also a thenable); calling it
        // releases before the handle handoff is observed.
        await rawRegistration();
        return;
      }
      const handle = await ready.catch(() => undefined);
      if (handle !== undefined) {
        await handle.dispose();
        return;
      }
      if (isPlainRecord(rawRegistration) && typeof rawRegistration.dispose === 'function') {
        await rawRegistration.dispose();
      }
    })();
    return disposal;
  };

  return {
    ready,
    get handle() {
      return resolvedHandle;
    },
    dispose,
    /** Alias for hosts whose effect contract calls the release a disposer. */
    disposer: dispose,
  };
}

/**
 * Resolve a handle accepted by {@link readSubagentModelSelectionPolicy}.
 * @param {unknown} policyHandle
 * @returns {{ stateOf: (session: object) => unknown }}
 */
function resolvePolicyHandle(policyHandle) {
  if (isPlainRecord(policyHandle) && typeof policyHandle.stateOf === 'function') {
    return policyHandle;
  }
  if (isPlainRecord(policyHandle) && isPlainRecord(policyHandle.handle)
    && typeof policyHandle.handle.stateOf === 'function') {
    return policyHandle.handle;
  }
  throw new TypeError(
    'readSubagentModelSelectionPolicy requires an awaited projection handle with stateOf(session)',
  );
}

/**
 * Read the Session's durable child-route policy.
 *
 * `handle.stateOf(session)` returns the live registry state; this function
 * returns a detached copy so callers cannot corrupt the projection cache.
 *
 * @param {{ stateOf: (session: object) => unknown } | { handle?: { stateOf: (session: object) => unknown } }} policyHandle
 *   The awaited handle, or the registration object after `ready` resolves.
 * @param {object} session Session whose committed policy events are folded.
 * @returns {AllowedModelRoute[] | undefined} detached routes, or undefined when
 *   no policy was recorded. Undefined means "no policy" (old Session, cold
 *   restore, or no inheritance) — never "unlimited".
 */
export function readSubagentModelSelectionPolicy(policyHandle, session) {
  const handle = resolvePolicyHandle(policyHandle);
  const state = handle.stateOf(session);
  if (state === null || state === undefined) return undefined;
  if (!Array.isArray(state)) {
    throw new Error('subagent/model-selection-policy read a non-array policy state');
  }
  return state.map((route) => cloneRoute(route));
}

/** Alias matching the platform reader's name, for Host drop-in use. */
export const subagentModelSelectionPolicy = readSubagentModelSelectionPolicy;
