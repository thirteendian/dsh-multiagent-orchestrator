/**
 * Pure Host capability detection for the orchestrator plugin.
 *
 * DSH releases change service shapes between rc builds. The plugin must never
 * assume that a service exists, and it must never silently keep working while a
 * required integration point is gone. This module is the single, side-effect-free
 * place that answers "what does this Host actually expose?".
 *
 * Design rules:
 * - Detection only inspects method presence; it does not call `register`,
 *   `startActivation`, `update`, `edit`, `resolveCallConfig`, `fetch.register`,
 *   `currentSelection`, `workingDirectory.get`, or `sandboxPolicy.resolve`.
 *   The workspace and sandbox capabilities are presence-only probes: their
 *   owners (session-workspace, worker-sandbox) do the actual reads.
 * - The only optional invocation is `tools.schemas(scope)`, used when the caller
 *   explicitly asks to verify that public schema listing is callable. The private
 *   `tools.view` / `tools.current()` entry points are never inspected or called.
 * - Service lookup goes through `ctx.get(name)` for a Cordis context. A plain
 *   object is treated as an already-resolved service map, which keeps tests and
 *   diagnostics simple. Lookup failures degrade to "missing", never throw.
 * - `llm.listProviders` and `llm.listModels` are optional model catalog helpers:
 *   their absence is visible in `capabilities` but does not fail the Host. A
 *   manual route can still be resolved with `llm.resolveCallConfig`.
 */

const freeze = (value) => Object.freeze(value);

/**
 * One row per probed integration point. `paths` is an OR list for capabilities
 * that may be served by either of two public methods.
 */
export const HOST_CAPABILITY_SPECS = freeze([
  freeze({
    id: 'sessionProjections.register',
    group: 'routeLock',
    required: true,
    service: 'sessionProjections',
    paths: freeze([freeze(['register'])]),
  }),
  freeze({
    id: 'subagents.startActivation',
    group: 'routeLock',
    required: true,
    service: 'subagents',
    paths: freeze([freeze(['startActivation'])]),
  }),
  freeze({
    id: 'settings.describe',
    group: 'setup',
    required: true,
    service: 'settings',
    paths: freeze([freeze(['describe'])]),
  }),
  freeze({
    id: 'settings.update',
    group: 'setup',
    required: true,
    service: 'settings',
    paths: freeze([freeze(['update'])]),
  }),
  freeze({
    id: 'configEditor.edit',
    group: 'setup',
    required: true,
    service: 'configEditor',
    paths: freeze([freeze(['edit'])]),
  }),
  freeze({
    id: 'llm.resolveCallConfig',
    group: 'setup',
    required: true,
    service: 'llm',
    paths: freeze([freeze(['resolveCallConfig'])]),
  }),
  freeze({
    id: 'llm.listProviders',
    group: 'setup',
    required: false,
    service: 'llm',
    paths: freeze([freeze(['listProviders'])]),
  }),
  freeze({
    id: 'llm.listModels',
    group: 'setup',
    required: false,
    service: 'llm',
    paths: freeze([freeze(['listModels'])]),
  }),
  freeze({
    id: 'connection.fetch.register',
    group: 'clientApi',
    required: true,
    service: 'connection',
    paths: freeze([freeze(['fetch', 'register'])]),
  }),
  freeze({
    id: 'agents.get|resume',
    group: 'setup',
    required: true,
    service: 'agents',
    paths: freeze([freeze(['get']), freeze(['resume'])]),
  }),
  freeze({
    id: 'agentDefaultModel.currentSelection',
    group: 'setup',
    required: true,
    service: 'agentDefaultModel',
    paths: freeze([freeze(['currentSelection'])]),
  }),
  freeze({
    id: 'workingDirectory.get',
    group: 'diagnostics',
    required: false,
    service: 'workingDirectory',
    paths: freeze([freeze(['get'])]),
  }),
  freeze({
    id: 'sandboxPolicy.resolve',
    group: 'diagnostics',
    required: false,
    service: 'sandboxPolicy',
    paths: freeze([freeze(['resolve'])]),
  }),
  freeze({
    id: 'tools.schemas',
    group: 'diagnostics',
    required: true,
    service: 'tools',
    paths: freeze([freeze(['schemas'])]),
  }),
]);

/** Required capability ids in stable diagnostic order. */
export const REQUIRED_CAPABILITY_IDS = freeze(
  HOST_CAPABILITY_SPECS.filter((spec) => spec.required).map((spec) => spec.id),
);

/** Optional capability ids; absence is reported but does not make the Host unusable. */
export const OPTIONAL_CAPABILITY_IDS = freeze(
  HOST_CAPABILITY_SPECS.filter((spec) => !spec.required).map((spec) => spec.id),
);

/**
 * Capability ids that gate each public action. A group is available only when
 * every required member is available; optional members are not listed here.
 */
export const HOST_CAPABILITY_GROUPS = freeze({
  routeLock: freeze([
    'sessionProjections.register',
    'subagents.startActivation',
  ]),
  setup: freeze([
    'settings.describe',
    'settings.update',
    'configEditor.edit',
    'llm.resolveCallConfig',
    'agents.get|resume',
    'agentDefaultModel.currentSelection',
  ]),
  clientApi: freeze(['connection.fetch.register']),
  diagnostics: freeze(['tools.schemas']),
});

/**
 * Error thrown by `assertHostCapabilities` when a required integration point is
 * absent. `missing` is a frozen copy so callers can display exactly what to fix.
 */
export class HostCapabilityError extends Error {
  constructor(missing, capabilities = {}) {
    const ids = [...new Set(
      Array.isArray(missing) ? missing : missing == null ? [] : [missing],
    )];
    super(`HOST_CAPABILITY_MISSING: ${ids.join(', ')}`);
    this.name = 'HostCapabilityError';
    this.code = 'HOST_CAPABILITY_MISSING';
    this.missing = freeze(ids);
    this.capabilities = freeze({ ...capabilities });
  }
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/**
 * Resolve one service without assuming it exists.
 *
 * A Cordis context owns `get(name)`; a diagnostic/test fixture can instead pass
 * a plain service map. Both paths swallow lookup failures so a not-yet-loaded
 * service reads as absent instead of aborting the Host.
 */
function readService(input, name) {
  if (!isObjectLike(input)) return undefined;
  try {
    if (typeof input.get === 'function') return input.get(name);
    return input[name];
  } catch {
    return undefined;
  }
}

/** Read a method through a property path; non-functions, nulls, and throws count as absent. */
function readMethod(service, path) {
  if (!isObjectLike(service)) return undefined;
  try {
    let current = service;
    for (const key of path) {
      if (!isObjectLike(current)) return undefined;
      current = current[key];
    }
    return typeof current === 'function' ? current : undefined;
  } catch {
    return undefined;
  }
}

function hasAnyMethod(service, paths) {
  return paths.some((path) => readMethod(service, path) !== undefined);
}

/**
 * Read the public `tools.schemas(scope)` projection.
 *
 * Returns the schema array on success, or `undefined` when the service/method is
 * absent, throws, or returns a non-array shape. This helper never touches the
 * private `tools.view` / `tools.current()` APIs.
 */
export function readToolSchemas(input, scope) {
  const tools = readService(input, 'tools');
  const schemas = readMethod(tools, ['schemas']);
  if (schemas === undefined) return undefined;
  try {
    const value = schemas.call(tools, scope);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function toolsProbeOptions(options) {
  const requested = options.probeToolsSchemas;
  if (requested === false) return { probe: false, scope: undefined };
  if (requested === true) {
    return {
      probe: true,
      scope: Object.hasOwn(options, 'toolsScope')
        ? options.toolsScope
        : Object.hasOwn(options, 'scope')
          ? options.scope
          : options.agent,
    };
  }
  // Supplying a scope is itself a request to prove the callable path works.
  if (Object.hasOwn(options, 'toolsScope')) return { probe: true, scope: options.toolsScope };
  if (Object.hasOwn(options, 'scope')) return { probe: true, scope: options.scope };
  if (Object.hasOwn(options, 'agent')) return { probe: true, scope: options.agent };
  return { probe: false, scope: undefined };
}

function isHostCapabilityReport(value) {
  return isObjectLike(value)
    && typeof value.ok === 'boolean'
    && isObjectLike(value.capabilities);
}

function requiredMissingFrom(capabilities) {
  return REQUIRED_CAPABILITY_IDS.filter((id) => capabilities?.[id] !== true);
}

/**
 * Probe a Host context or service map and return a stable diagnostic report.
 *
 * @param {unknown} input Cordis context (`get(name)`), plain service map, or
 *   anything else. Invalid input yields an all-missing report instead of throwing.
 * @param {object} [options]
 * @param {boolean} [options.probeToolsSchemas] Force/skip the `tools.schemas`
 *   callable probe. Defaults to probing only when a scope is supplied.
 * @param {unknown} [options.toolsScope] Scope passed to `tools.schemas(scope)`.
 * @param {unknown} [options.scope] Alias for `toolsScope`.
 * @param {unknown} [options.agent] Alias for `toolsScope`.
 * @returns {{ok: boolean, capabilities: Readonly<Record<string, boolean>>,
 *   missing: ReadonlyArray<string>, routeLockAvailable: boolean,
 *   setupAvailable: boolean, clientApiAvailable: boolean}}
 */
export function detectHostCapabilities(input, options = {}) {
  const probeOptions = toolsProbeOptions(options ?? {});
  const capabilities = {};
  const missing = [];

  for (const spec of HOST_CAPABILITY_SPECS) {
    const service = readService(input, spec.service);
    let available = hasAnyMethod(service, spec.paths);

    if (spec.id === 'tools.schemas' && probeOptions.probe) {
      available = readToolSchemas(input, probeOptions.scope) !== undefined;
    }

    capabilities[spec.id] = available;
    if (!available && spec.required) missing.push(spec.id);
  }

  const groupAvailable = (group) => HOST_CAPABILITY_GROUPS[group]
    .every((id) => capabilities[id] === true);

  return freeze({
    ok: missing.length === 0,
    capabilities: freeze(capabilities),
    missing: freeze(missing),
    routeLockAvailable: groupAvailable('routeLock'),
    setupAvailable: groupAvailable('setup'),
    clientApiAvailable: groupAvailable('clientApi'),
  });
}

/**
 * Assert that a Host exposes every required capability.
 *
 * Accepts either a report from `detectHostCapabilities` or the raw input for it.
 * Optional capabilities (the model catalog) may be missing without throwing.
 *
 * @throws {HostCapabilityError} with `code: "HOST_CAPABILITY_MISSING"` and the
 *   required `missing` ids when any required capability is unavailable.
 */
export function assertHostCapabilities(input, options = {}) {
  const report = isHostCapabilityReport(input)
    ? input
    : detectHostCapabilities(input, options);

  if (report.ok) return report;

  const missing = Array.isArray(report.missing) && report.missing.length > 0
    ? report.missing
    : requiredMissingFrom(report.capabilities);
  throw new HostCapabilityError(missing, report.capabilities);
}
