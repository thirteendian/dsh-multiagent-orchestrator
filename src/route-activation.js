/**
 * The single `ctx.subagents.startActivation` integration point.
 *
 * The wrapper is deliberately thin: it asks the injected Session policy
 * resolver for the parent Session's policy, defers the decision to
 * `route-facts.js`, checks the backend capability, runs live route preflight
 * and only then dispatches the original activation. Every failure is explicit;
 * there is no parent-model fallback and no second allowlist here.
 *
 * Integration notes:
 * - `startActivation` is a prototype method in rc.5, so installation creates an
 *   own property and disposal deletes it to expose the prototype method again.
 *   When the service already owns a data descriptor, its full descriptor is
 *   saved and restored.
 * - Repeated installation on the same service is reference-counted; wrappers
 *   never stack.
 * - Disposal only restores the method when it is still this wrapper; a foreign
 *   replacement is never overwritten.
 */

import {
  ROUTE_CODES,
  RouteDecisionError,
  assertBackendSupportsAgentOptions,
  decideRoute,
} from './route-facts.js';

/** Default live-preflight deadline, mirroring the setup preview budget. */
export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 5000;

/** @type {WeakMap<object, RouteActivationRecord>} */
const INSTALLATIONS = new WeakMap();

/**
 * Install the route-lock wrapper on a subagents service.
 *
 * @param {object} options - Installation dependencies.
 * @param {object} options.subagents - `ctx.subagents` service.
 * @param {(input: { spec: object, parent?: object, subagents: object }) =>
 *   (object | null | Promise<object | null>)} options.resolvePolicy -
 *   Reads the parent Session's `{ enabled, allowedModels, stateVersion,
 *   defaultReasoningEffort? }` policy (or an envelope carrying the optional
 *   default); returns `null` when none is recorded. This module never reads
 *   global `current()` nor writes settings.
 * @param {(route: object, context?: { signal?: AbortSignal, spec?: object, agentOptions?: object })
 *   => unknown | Promise<unknown>} [options.preflight] - Live `resolveCallConfig`-style check;
 *   `agentOptions` is the normalized per-child options that will be dispatched.
 * @param {{ resolveCallConfig?: Function }} [options.llm] - Convenience alternative
 *   to `preflight`.
 * @param {number} options.expectedStateVersion - Projection version understood by
 *   this build (rc.5: `1`).
 * @param {'enforce' | 'audit'} [options.mode] - `audit` lets a missing policy pass
 *   with a one-time warning; version mismatches still fail closed.
 * @param {number} [options.preflightTimeoutMs] - Preflight deadline; `0` disables.
 * @param {{ info?: Function, warn?: Function, error?: Function } | Function} [options.logger] -
 *   Receives `route.lock.*` events (never prompts or secrets).
 * @param {(name: string) => unknown} [options.getProvider] - Provider lookup;
 *   defaults to `subagents.getProvider`.
 * @returns {{ wrapper: Function, dispose: () => { restored: boolean, reason?: string, error?: unknown } }}
 *   Installation handle. `dispose` is idempotent.
 */
export function installRouteActivation(options = {}) {
  const subagents = options.subagents;
  if (subagents === null || typeof subagents !== 'object') {
    throw new TypeError('route activation: options.subagents is required');
  }

  const existing = INSTALLATIONS.get(subagents);
  if (existing !== undefined) {
    existing.refs += 1;
    return makeHandle(existing);
  }

  if (typeof options.resolvePolicy !== 'function') {
    throw new TypeError('route activation: options.resolvePolicy must be a function');
  }
  const preflight = resolvePreflight(options);
  const expectedStateVersion = options.expectedStateVersion;
  if (!Number.isInteger(expectedStateVersion) || expectedStateVersion < 1) {
    throw new TypeError('route activation: options.expectedStateVersion must be a positive integer');
  }
  const mode = options.mode ?? 'enforce';
  if (mode !== 'enforce' && mode !== 'audit') {
    throw new TypeError(`route activation: unknown mode "${String(mode)}"`);
  }
  const preflightTimeoutMs = normalizeTimeout(options.preflightTimeoutMs);
  const logger = normalizeLogger(options.logger);

  const original = subagents.startActivation;
  if (typeof original !== 'function') {
    throw new Error('subagent route lock: subagents.startActivation is unavailable');
  }
  const originalDescriptor = Object.getOwnPropertyDescriptor(subagents, 'startActivation');
  const getProvider = options.getProvider
    ?? (typeof subagents.getProvider === 'function' ? subagents.getProvider.bind(subagents) : undefined);
  if (typeof getProvider !== 'function') {
    throw new TypeError('route activation: options.getProvider or subagents.getProvider is required');
  }

  /** @type {RouteActivationRecord} */
  const record = {
    subagents,
    original,
    originalDescriptor,
    resolvePolicy: options.resolvePolicy,
    preflight,
    getProvider,
    logger,
    mode,
    expectedStateVersion,
    preflightTimeoutMs,
    refs: 1,
    disposed: false,
    warnedPolicyMissing: false,
    wrapper: undefined,
  };

  record.wrapper = async function routeActivationWrapper(spec) {
    return activate(record, this, spec);
  };

  try {
    Object.defineProperty(subagents, 'startActivation', {
      value: record.wrapper,
      writable: true,
      enumerable: originalDescriptor?.enumerable ?? false,
      configurable: true,
    });
  } catch (cause) {
    throw new Error('subagent route lock: cannot install the startActivation wrapper', { cause });
  }

  INSTALLATIONS.set(subagents, record);
  return makeHandle(record);
}

/**
 * @param {RouteActivationRecord} record - Installation record.
 * @param {object} wrapperThis - Receiver of the original call.
 * @param {object} spec - Activation spec.
 * @returns {Promise<unknown>} Original activation result.
 */
async function activate(record, wrapperThis, spec) {
  let policy;
  try {
    policy = await record.resolvePolicy({ spec, parent: spec?.parent, subagents: record.subagents });
  } catch (cause) {
    if (record.mode === 'audit') {
      warnPolicyMissing(record, spec, cause);
      log(record, 'info', 'route.lock.skipped', { ...activationDetails(spec), reason: 'policy_missing' });
      return record.original.call(wrapperThis, spec);
    }
    log(record, 'error', 'route.lock.policy_missing', {
      ...activationDetails(spec),
      error: errorMessage(cause),
    });
    throw new RouteDecisionError(
      ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED,
      'route lock: failed to read the Session subagent model-selection policy; '
      + 'create a new coordinator Session before delegating',
      { cause, parentSessionId: parentSessionIdOf(spec) },
    );
  }

  let decision;
  try {
    decision = decideRoute({
      spec,
      policy,
      expectedStateVersion: record.expectedStateVersion,
      mode: record.mode,
    });
  } catch (error) {
    if (error instanceof RouteDecisionError && error.code === ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED) {
      log(record, 'error', 'route.lock.policy_missing', activationDetails(spec));
    } else {
      log(record, 'error', 'route.lock.rejected', {
        ...activationDetails(spec),
        code: error?.code,
        error: errorMessage(error),
      });
    }
    throw error;
  }

  if (decision.action === 'skip') {
    if (decision.reason === 'policy_missing') warnPolicyMissing(record, spec);
    log(record, 'info', 'route.lock.skipped', {
      ...activationDetails(spec),
      reason: decision.reason,
    });
    return record.original.call(wrapperThis, spec);
  }

  const route = decision.route;
  try {
    assertBackendSupportsAgentOptions(record.getProvider, spec.provider, route);
  } catch (error) {
    log(record, 'error', 'route.lock.backend_unsupported', {
      ...activationDetails(spec),
      route,
    });
    throw error;
  }

  try {
    await preflightRoute(record, decision, spec);
  } catch (error) {
    log(record, 'error', 'route.lock.preflight_failed', {
      ...activationDetails(spec),
      route,
      code: error?.code,
      error: errorMessage(error),
    });
    throw error;
  }

  log(record, 'info', 'route.lock.applied', {
    ...activationDetails(spec),
    reason: decision.reason,
    route,
  });
  return record.original.call(wrapperThis, decision.spec);
}

/**
 * Run live preflight with caller cancellation and a deadline, keeping the two
 * causes distinguishable. A caller-aborted signal never masquerades as timeout.
 * @param {RouteActivationRecord} record - Installation record.
 * @param {{ route: object, agentOptions: object }} decision - Normalized route decision.
 * @param {object} spec - Activation spec (its `signal` is the caller signal).
 */
async function preflightRoute(record, decision, spec) {
  const route = decision.route;
  const external = isAbortSignal(spec?.signal) ? spec.signal : undefined;
  if (external?.aborted) {
    throw new RouteDecisionError(
      ROUTE_CODES.PREFLIGHT_ABORTED,
      'route lock: route preflight was aborted by the caller before it started',
      { cause: external.reason, route: { ...route } },
    );
  }

  const timeoutSignal = record.preflightTimeoutMs > 0 && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(record.preflightTimeoutMs)
    : undefined;
  const signals = [external, timeoutSignal].filter(signal => isAbortSignal(signal));
  const signal = signals.length === 0
    ? undefined
    : signals.length === 1
      ? signals[0]
      : AbortSignal.any(signals);

  try {
    await record.preflight(route, { signal, spec, agentOptions: decision.agentOptions });
  } catch (cause) {
    if (external?.aborted) {
      throw new RouteDecisionError(
        ROUTE_CODES.PREFLIGHT_ABORTED,
        'route lock: route preflight was aborted by the caller',
        { cause: cause ?? external.reason, route: { ...route } },
      );
    }
    if (timeoutSignal?.aborted) {
      throw new RouteDecisionError(
        ROUTE_CODES.PREFLIGHT_TIMEOUT,
        `route lock: route preflight timed out after ${record.preflightTimeoutMs}ms`,
        { cause, route: { ...route }, timeoutMs: record.preflightTimeoutMs },
      );
    }
    if (cause instanceof RouteDecisionError && cause.code.startsWith('ROUTE_PREFLIGHT_')) throw cause;
    throw new RouteDecisionError(
      ROUTE_CODES.PREFLIGHT_FAILED,
      `route lock: route preflight failed for ${route.provider}/${route.model}`,
      { cause, route: { ...route } },
    );
  }
}

/**
 * @param {RouteActivationRecord} record - Installation record.
 * @returns {{ wrapper: Function, dispose: () => object }} Installation handle.
 */
function makeHandle(record) {
  return {
    wrapper: record.wrapper,
    dispose() {
      return releaseRouteActivation(record);
    },
  };
}

/**
 * Reference-counted disposal. The method is restored only when this wrapper is
 * still installed, and an own data descriptor is restored field for field.
 * @param {RouteActivationRecord} record - Installation record.
 * @returns {{ restored: boolean, reason?: string, error?: unknown }} Disposal report.
 */
function releaseRouteActivation(record) {
  if (record.disposed) return { restored: false, reason: 'disposed' };
  record.refs -= 1;
  if (record.refs > 0) return { restored: false, reason: 'still-installed' };

  record.disposed = true;
  INSTALLATIONS.delete(record.subagents);

  const { subagents, wrapper, originalDescriptor } = record;
  if (subagents.startActivation !== wrapper) {
    return { restored: false, reason: 'superseded' };
  }

  try {
    if (originalDescriptor === undefined) {
      // The original method lived on the prototype; removing the own property
      // exposes it again instead of leaving a bound copy behind.
      delete subagents.startActivation;
    } else {
      Object.defineProperty(subagents, 'startActivation', originalDescriptor);
    }
  } catch (cause) {
    return { restored: false, reason: 'restore-failed', error: cause };
  }
  return { restored: true };
}

/**
 * @param {object} options - Installation options.
 * @returns {Function} Live preflight function.
 */
function resolvePreflight(options) {
  if (typeof options.preflight === 'function') return options.preflight;
  const llm = options.llm;
  if (llm !== null && typeof llm === 'object' && typeof llm.resolveCallConfig === 'function') {
    return (route, { signal } = {}) => llm.resolveCallConfig(route, signal);
  }
  throw new TypeError('route activation: options.preflight or options.llm.resolveCallConfig is required');
}

/**
 * @param {unknown} value - Candidate preflight deadline.
 * @returns {number} Validated deadline in milliseconds; `0` disables it.
 */
function normalizeTimeout(value) {
  if (value === undefined) return DEFAULT_PREFLIGHT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('route activation: options.preflightTimeoutMs must be a non-negative finite number');
  }
  return value;
}

/**
 * @param {unknown} logger - Logger object or function.
 * @returns {object | Function | null} Normalized logger.
 */
function normalizeLogger(logger) {
  if (logger === undefined || logger === null) return null;
  if (typeof logger === 'function' || typeof logger === 'object') return logger;
  throw new TypeError('route activation: options.logger must be an object or function');
}

/**
 * @param {RouteActivationRecord} record - Installation record.
 * @param {object} spec - Activation spec.
 * @param {unknown} [cause] - Resolver failure, if any.
 */
function warnPolicyMissing(record, spec, cause) {
  if (record.warnedPolicyMissing) return;
  record.warnedPolicyMissing = true;
  log(record, 'warn', 'route.lock.policy_missing', {
    ...activationDetails(spec),
    mode: 'audit',
    ...(cause === undefined ? {} : { error: errorMessage(cause) }),
  });
}

/**
 * Logging must never break dispatch.
 * @param {RouteActivationRecord} record - Installation record.
 * @param {'info' | 'warn' | 'error'} level - Log level.
 * @param {string} event - Stable event name.
 * @param {Record<string, unknown>} data - Non-secret payload.
 */
function log(record, level, event, data) {
  const sink = record.logger;
  if (sink === null || sink === undefined) return;
  try {
    if (typeof sink === 'function') {
      sink(event, { level, ...data });
      return;
    }
    const method = sink[level];
    if (typeof method === 'function') method.call(sink, event, data);
  } catch {
    // A broken logger cannot be allowed to fail child creation.
  }
}

/**
 * @param {object} spec - Activation spec.
 * @returns {Record<string, unknown>} Non-secret activation references.
 */
function activationDetails(spec) {
  const parentSessionId = parentSessionIdOf(spec);
  return {
    backend: spec?.provider,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(spec?.childId === undefined ? {} : { childId: spec.childId }),
    ...(spec?.name === undefined ? {} : { name: spec.name }),
  };
}

/**
 * @param {object} spec - Activation spec.
 * @returns {string | undefined} Parent Session id.
 */
function parentSessionIdOf(spec) {
  return spec?.parent?.id ?? spec?.parent?.session?.id;
}

/**
 * @param {unknown} value - Candidate signal.
 * @returns {value is AbortSignal} Whether it behaves like an AbortSignal.
 */
function isAbortSignal(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function';
}

/**
 * @param {unknown} error - Thrown value.
 * @returns {string} Message for logs (never secrets).
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @typedef {object} RouteActivationRecord
 * @property {object} subagents - Service being wrapped.
 * @property {Function} original - Method that was installed when wrapping began.
 * @property {PropertyDescriptor | undefined} originalDescriptor - Own descriptor, if any.
 * @property {Function} wrapper - Installed wrapper.
 * @property {Function} resolvePolicy - Injected Session policy reader.
 * @property {Function} preflight - Injected live route check.
 * @property {Function} getProvider - Bound provider lookup.
 * @property {object | Function | null} logger - Logger sink.
 * @property {'enforce' | 'audit'} mode - Enforcement mode.
 * @property {number} expectedStateVersion - Accepted projection version.
 * @property {number} preflightTimeoutMs - Preflight deadline; `0` disables.
 * @property {number} refs - Installation reference count.
 * @property {boolean} disposed - Whether the record has been disposed.
 * @property {boolean} warnedPolicyMissing - Whether audit already warned.
 */
