/**
 * Pure route-lock decision table (PLAN.md section 5.3).
 *
 * This module owns every route decision so the activation wrapper, prompts and
 * the Client never duplicate the rules. It has no I/O: callers supply the
 * Session policy, the expected projection stateVersion and (for the backend
 * capability check) a provider lookup. All failures are explicit; nothing here
 * silently inherits the parent model.
 */

/** Stable error codes returned through {@link RouteDecisionError#code}. */
export const ROUTE_CODES = Object.freeze({
  /** The parent Session has no recorded model-selection policy. */
  POLICY_MISSING_NEW_SESSION_REQUIRED: 'ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED',
  /** The recorded policy was produced by an unsupported projection version. */
  POLICY_STATE_VERSION_UNSUPPORTED: 'ROUTE_POLICY_STATE_VERSION_UNSUPPORTED',
  /** The recorded policy itself is malformed (empty routes, bad shape). */
  POLICY_INVALID: 'ROUTE_POLICY_INVALID',
  /** A known subagent backend cannot honor per-child Agent options. */
  BACKEND_CAPABILITY_UNSUPPORTED: 'ROUTE_BACKEND_CAPABILITY_UNSUPPORTED',
  /** The normalized route failed live resolveCallConfig preflight. */
  PREFLIGHT_FAILED: 'ROUTE_PREFLIGHT_FAILED',
  /** The caller cancelled before the route was preflighted. */
  PREFLIGHT_ABORTED: 'ROUTE_PREFLIGHT_ABORTED',
  /** Live preflight did not finish inside the configured deadline. */
  PREFLIGHT_TIMEOUT: 'ROUTE_PREFLIGHT_TIMEOUT',
});

/**
 * Fail-closed route error. `code` is stable for integration and logs; `details`
 * carries non-secret context (routes, versions, Session ids).
 */
export class RouteDecisionError extends Error {
  /**
   * @param {string} code - One of {@link ROUTE_CODES}.
   * @param {string} message - Operator-readable explanation.
   * @param {Record<string, unknown>} [details] - Non-secret structured context.
   */
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'RouteDecisionError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * Whether an object is a complete provider/model route.
 * @param {unknown} route - Candidate route or Agent options.
 * @returns {boolean} true when both ids are non-empty strings.
 */
export function isCompleteRoute(route) {
  return route !== null
    && typeof route === 'object'
    && typeof route.provider === 'string'
    && route.provider.length > 0
    && typeof route.model === 'string'
    && route.model.length > 0;
}

/**
 * Route identity used for allowlist membership (effort is not a permission axis).
 * @param {{ provider?: unknown, model?: unknown }} route - Candidate route.
 * @returns {string} `${provider}\0${model}`.
 */
export function routeKey(route) {
  return `${String(route?.provider)}\0${String(route?.model)}`;
}

/**
 * Classify a backend's ability to enforce Agent options.
 * An unknown backend (provider lookup returns undefined) is left to the platform
 * to reject with its own `NO_PROVIDER` error; only a known backend without the
 * `agentOptions` capability is a route-lock failure.
 * @param {((name: string) => unknown) | undefined} getProvider - Provider lookup.
 * @param {string} backendName - Registered backend name (`spawn`, `fork`, ...).
 * @returns {'supported' | 'unknown' | 'unsupported'} Capability classification.
 */
export function backendCapability(getProvider, backendName) {
  if (typeof getProvider !== 'function') return 'unknown';
  const provider = getProvider(backendName);
  if (provider === null || provider === undefined) return 'unknown';
  return provider.capabilities?.agentOptions === true ? 'supported' : 'unsupported';
}

/**
 * Fail closed when a known backend cannot honor the normalized route.
 * @param {((name: string) => unknown) | undefined} getProvider - Provider lookup.
 * @param {string} backendName - Registered backend name.
 * @param {{ provider: string, model: string }} route - Normalized LLM route.
 * @throws {RouteDecisionError} `ROUTE_BACKEND_CAPABILITY_UNSUPPORTED`.
 */
export function assertBackendSupportsAgentOptions(getProvider, backendName, route) {
  if (backendCapability(getProvider, backendName) !== 'unsupported') return;
  throw new RouteDecisionError(
    ROUTE_CODES.BACKEND_CAPABILITY_UNSUPPORTED,
    `subagent route lock: backend "${backendName}" cannot enforce the selected route `
    + `${route.provider}/${route.model}; choose an in-process subagent backend`,
    { backend: backendName, route: { ...route } },
  );
}

/**
 * Decide what the activation wrapper should do for one launch.
 *
 * Policy contract (provided by the Session policy module):
 * `{ enabled: boolean, allowedModels: { provider, model }[], stateVersion: number,
 * defaultReasoningEffort?: string }`. `defaultReasoningEffort` may also sit on
 * the envelope `{ stateVersion, policy, defaultReasoningEffort }`; the envelope
 * value wins. `null`/`undefined` (or `{ status: 'missing' }`) means the parent
 * Session has no recorded policy.
 *
 * @param {object} input - Decision input.
 * @param {object} input.spec - `ctx.subagents.startActivation` spec.
 * @param {object | null | undefined} input.policy - Session policy record.
 * @param {number} input.expectedStateVersion - Projection version this build understands.
 * @param {'enforce' | 'audit'} [input.mode] - `audit` only relaxes a missing policy.
 * @returns {{ action: 'skip', reason: 'disabled' | 'policy_missing', spec: object, warn?: boolean }
 *   | { action: 'apply', reason: 'explicit' | 'fallback' | 'partial' | 'default', spec: object,
 *       agentOptions: object, route: { provider: string, model: string, reasoningEffort?: string } }}
 * @throws {RouteDecisionError} For a missing policy in enforce mode, an unsupported
 *   stateVersion, a malformed policy, or an empty route list.
 */
export function decideRoute({ spec, policy: input, expectedStateVersion, mode = 'enforce' } = {}) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('route facts: activation spec must be an object');
  }
  if (mode !== 'enforce' && mode !== 'audit') {
    throw new TypeError(`route facts: unknown mode "${String(mode)}"`);
  }
  assertExpectedStateVersion(expectedStateVersion);

  const policy = normalizePolicy(input);
  if (policy === null) {
    if (mode === 'audit') {
      return { action: 'skip', reason: 'policy_missing', spec, warn: true };
    }
    throw new RouteDecisionError(
      ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED,
      'route lock: this Session has no recorded subagent model-selection policy; '
      + 'create a new coordinator Session before delegating',
      { parentSessionId: sessionIdOf(spec) },
    );
  }

  // Disabled means no enforcement at all. It intentionally short-circuits the
  // version check so an installation with the lock switched off keeps working
  // across projection upgrades; it can never apply an unapproved route.
  if (policy.enabled === false) {
    return { action: 'skip', reason: 'disabled', spec };
  }

  if (policy.stateVersion !== expectedStateVersion) {
    throw new RouteDecisionError(
      ROUTE_CODES.POLICY_STATE_VERSION_UNSUPPORTED,
      'route lock: unsupported subagent model-selection policy stateVersion '
      + `${String(policy.stateVersion)} (expected ${expectedStateVersion}); `
      + 'upgrade DeepSeek Harness or re-run setup',
      { stateVersion: policy.stateVersion, expectedStateVersion },
    );
  }

  if (policy.enabled !== true) {
    throw policyInvalid('policy.enabled must be a boolean', { enabled: policy.enabled });
  }

  const defaultEffort = configuredDefaultEffort(policy);
  const routes = policy.allowedModels;
  if (!Array.isArray(routes) || routes.length === 0) {
    throw policyInvalid('enabled route lock requires a non-empty allowedModels array');
  }
  for (const route of routes) {
    if (!isCompleteRoute(route)) {
      throw policyInvalid('allowedModels must contain complete provider/model routes', { route });
    }
  }

  const requested = spec.agentOptions;
  const complete = isCompleteRoute(requested);
  const retained = complete && routes.some(route => sameRoute(route, requested));
  const explicitEffort = explicitEffortOf(requested);
  if (retained) {
    // Explicitly allowed: keep the requested route and its explicit effort.
    // The global default only fills an omitted/empty effort; it never replaces
    // an explicit one.
    const agentOptions = { ...requested };
    if (explicitEffort === undefined && defaultEffort !== undefined) {
      agentOptions.reasoningEffort = defaultEffort;
    }
    return {
      action: 'apply',
      reason: 'explicit',
      spec: { ...spec, agentOptions },
      agentOptions,
      route: routeOf(agentOptions),
    };
  }

  // Omitted, partial or disallowed: fall back to the first configured worker.
  // A fallback is a route change, so the global default replaces any effort
  // carried by the rejected request. Without a default the own
  // `reasoningEffort: undefined` property deliberately clears effort inherited
  // from the parent route; other options (maxTokens, ...) survive either way.
  const selected = routes[0];
  const fallbackEffort = defaultEffort;
  const agentOptions = {
    ...requested,
    provider: selected.provider,
    model: selected.model,
    reasoningEffort: fallbackEffort,
  };
  return {
    action: 'apply',
    reason: complete ? 'fallback' : hasRequestedRouteField(requested) ? 'partial' : 'default',
    spec: { ...spec, agentOptions },
    agentOptions,
    route: routeOf(agentOptions),
  };
}

/**
 * @param {unknown} value - Candidate expected projection version.
 */
function assertExpectedStateVersion(value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError('route facts: expectedStateVersion must be a positive integer');
  }
}

/**
 * @param {unknown} input - Raw policy or envelope.
 * @returns {{ enabled: unknown, allowedModels: unknown, stateVersion: unknown } | null}
 */
function normalizePolicy(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw policyInvalid('policy must be an object or null');
  }
  if (input.status === 'missing') return null;

  const wrapped = Object.prototype.hasOwnProperty.call(input, 'policy');
  if (wrapped && (input.policy === null || input.policy === undefined)) return null;
  const base = wrapped ? input.policy : input;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) {
    throw policyInvalid('policy payload must be an object');
  }
  return {
    enabled: base.enabled,
    allowedModels: base.allowedModels,
    stateVersion: base.stateVersion ?? input.stateVersion,
    // The optional global default may live on the envelope or on the policy
    // record itself; an envelope-level value wins, including empty string.
    defaultReasoningEffort: input.defaultReasoningEffort !== undefined
      ? input.defaultReasoningEffort
      : base.defaultReasoningEffort,
  };
}

/**
 * @param {unknown} value - Candidate Agent options.
 * @returns {string | undefined} Non-empty explicit reasoning effort.
 */
function explicitEffortOf(value) {
  return typeof value?.reasoningEffort === 'string' && value.reasoningEffort.length > 0
    ? value.reasoningEffort
    : undefined;
}

/**
 * Validate and normalize the optional global default effort from a policy.
 * `undefined`, `null` and the empty string all mean "not configured".
 * @param {{ defaultReasoningEffort?: unknown }} policy - Normalized policy.
 * @returns {string | undefined} Usable global default effort.
 * @throws {RouteDecisionError} `ROUTE_POLICY_INVALID` for a non-string value.
 */
function configuredDefaultEffort(policy) {
  const value = policy.defaultReasoningEffort;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw policyInvalid('policy.defaultReasoningEffort must be a string');
  }
  return value.length > 0 ? value : undefined;
}

/**
 * @param {object} left - One complete route.
 * @param {object} right - Another complete route.
 * @returns {boolean} Whether provider and model match.
 */
function sameRoute(left, right) {
  return left.provider === right.provider && left.model === right.model;
}

/**
 * @param {object} options - Normalized Agent options with a complete route.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }} Route for preflight.
 */
function routeOf(options) {
  const route = { provider: options.provider, model: options.model };
  if (options.reasoningEffort !== undefined) route.reasoningEffort = options.reasoningEffort;
  return route;
}

/**
 * @param {unknown} requested - Requested Agent options.
 * @returns {boolean} Whether any provider/model field was supplied.
 */
function hasRequestedRouteField(requested) {
  return requested?.provider !== undefined || requested?.model !== undefined;
}

/**
 * @param {object} spec - Activation spec.
 * @returns {string | undefined} Parent Session id when available.
 */
function sessionIdOf(spec) {
  return spec.parent?.id ?? spec.parent?.session?.id;
}

/**
 * @param {string} message - Human-readable policy defect.
 * @param {Record<string, unknown>} [details] - Non-secret context.
 * @returns {RouteDecisionError} A `ROUTE_POLICY_INVALID` error.
 */
function policyInvalid(message, details = {}) {
  return new RouteDecisionError(ROUTE_CODES.POLICY_INVALID, `route lock: ${message}`, details);
}
