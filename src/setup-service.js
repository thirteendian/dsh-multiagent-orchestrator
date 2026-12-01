/**
 * Portable coordinator/worker setup service.
 *
 * The service owns the narrow, user-confirmed path that changes three DSH
 * settings namespaces:
 *
 * - `agent-default-model` (root coordinator provider/model/effort), and
 * - `subagent-model-selection-settings` (worker route lock + allowed routes),
 * - `multiagent-orchestrator` (this plugin's own default worker effort).
 *
 * It is deliberately transport free: `setup-http.js` adapts the exported
 * `createSetupService()` instance to an owner-only Fetch route. Every Host
 * dependency can be injected directly so the service is testable without a
 * running DSH.
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

/** Settings namespaces this service is allowed to write. */
export const SETUP_NAMESPACES = Object.freeze({
  ROOT: 'agent-default-model',
  SUBAGENT: 'subagent-model-selection-settings',
  WORKER: 'multiagent-orchestrator',
})

/** Version of the preview/apply plan envelope. */
export const PLAN_VERSION = 1

/** Default per-route preflight budget (PLAN 5.1). */
export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 5_000

/** Default lifetime of an issued plan before apply must preview again. */
export const DEFAULT_PLAN_TTL_MS = 15 * 60 * 1_000

/** Default HTTP body cap; the platform cap is much larger, so we enforce ours. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024

/** Default tolerance for clocks that created a Session just before apply returned. */
export const DEFAULT_CLOCK_SKEW_MS = 5_000

/** Stable machine-readable error codes. */
export const SETUP_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
  CLIENT_REQUEST_ID_REQUIRED: 'CLIENT_REQUEST_ID_REQUIRED',
  PLAN_HASH_REQUIRED: 'PLAN_HASH_REQUIRED',
  PLAN_UNKNOWN: 'PLAN_UNKNOWN',
  PLAN_EXPIRED: 'PLAN_EXPIRED',
  PLAN_STALE: 'PLAN_STALE',
  PLAN_MISMATCH: 'PLAN_MISMATCH',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  APPLY_IN_PROGRESS: 'APPLY_IN_PROGRESS',
  ROUTE_INVALID: 'ROUTE_INVALID',
  ROUTE_DUPLICATE: 'ROUTE_DUPLICATE',
  WORKER_ROUTES_REQUIRED: 'WORKER_ROUTES_REQUIRED',
  ROUTE_UNKNOWN_PROVIDER: 'ROUTE_UNKNOWN_PROVIDER',
  ROUTE_UNKNOWN_MODEL: 'ROUTE_UNKNOWN_MODEL',
  ROUTE_PREFLIGHT_FAILED: 'ROUTE_PREFLIGHT_FAILED',
  ROUTE_PREFLIGHT_TIMEOUT: 'ROUTE_PREFLIGHT_TIMEOUT',
  ROUTE_PREFLIGHT_ABORTED: 'ROUTE_PREFLIGHT_ABORTED',
  HOST_CAPABILITY_MISSING: 'HOST_CAPABILITY_MISSING',
  SETTINGS_NAMESPACE_MISSING: 'SETTINGS_NAMESPACE_MISSING',
  SETTINGS_CONFLICT: 'SETTINGS_CONFLICT',
  READBACK_MISMATCH: 'READBACK_MISMATCH',
  BIND_SESSION_INVALID: 'BIND_SESSION_INVALID',
  BIND_SESSION_STARTED: 'BIND_SESSION_STARTED',
  BIND_SESSION_NOT_NEW: 'BIND_SESSION_NOT_NEW',
  BIND_SESSION_UNVERIFIABLE: 'BIND_SESSION_UNVERIFIABLE',
  BIND_SESSION_MISMATCH: 'BIND_SESSION_MISMATCH',
  BIND_ROUTE_MISMATCH: 'BIND_ROUTE_MISMATCH',
  BIND_DEFAULT_MODEL_MISMATCH: 'BIND_DEFAULT_MODEL_MISMATCH',
  BIND_SELECT_FAILED: 'BIND_SELECT_FAILED',
  NO_APPLIED_ROUTE: 'NO_APPLIED_ROUTE',
  TRANSPORT_UNAVAILABLE: 'TRANSPORT_UNAVAILABLE',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  INVALID_JSON: 'INVALID_JSON',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  SNAPSHOT_UNAVAILABLE: 'SNAPSHOT_UNAVAILABLE',
  READBACK_FAILED: 'READBACK_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
})

const E = SETUP_ERROR_CODES

const HTTP_STATUS_BY_CODE = Object.freeze({
  [E.INVALID_INPUT]: 400,
  [E.CONFIRM_REQUIRED]: 400,
  [E.CLIENT_REQUEST_ID_REQUIRED]: 400,
  [E.PLAN_HASH_REQUIRED]: 400,
  [E.PLAN_UNKNOWN]: 400,
  [E.PLAN_EXPIRED]: 409,
  [E.PLAN_STALE]: 409,
  [E.PLAN_MISMATCH]: 409,
  [E.IDEMPOTENCY_CONFLICT]: 409,
  [E.APPLY_IN_PROGRESS]: 409,
  [E.ROUTE_INVALID]: 400,
  [E.ROUTE_DUPLICATE]: 400,
  [E.WORKER_ROUTES_REQUIRED]: 400,
  [E.ROUTE_UNKNOWN_PROVIDER]: 400,
  [E.ROUTE_UNKNOWN_MODEL]: 400,
  [E.ROUTE_PREFLIGHT_FAILED]: 400,
  [E.ROUTE_PREFLIGHT_TIMEOUT]: 408,
  [E.ROUTE_PREFLIGHT_ABORTED]: 408,
  [E.HOST_CAPABILITY_MISSING]: 503,
  [E.SETTINGS_NAMESPACE_MISSING]: 503,
  [E.SETTINGS_CONFLICT]: 409,
  [E.READBACK_MISMATCH]: 409,
  [E.BIND_SESSION_INVALID]: 404,
  [E.BIND_SESSION_STARTED]: 409,
  [E.BIND_SESSION_NOT_NEW]: 409,
  [E.BIND_SESSION_UNVERIFIABLE]: 409,
  [E.BIND_SESSION_MISMATCH]: 409,
  [E.BIND_ROUTE_MISMATCH]: 409,
  [E.BIND_DEFAULT_MODEL_MISMATCH]: 409,
  [E.BIND_SELECT_FAILED]: 500,
  [E.NO_APPLIED_ROUTE]: 409,
  [E.TRANSPORT_UNAVAILABLE]: 503,
  [E.NOT_FOUND]: 404,
  [E.PAYLOAD_TOO_LARGE]: 413,
  [E.UNSUPPORTED_MEDIA_TYPE]: 415,
  [E.INVALID_JSON]: 400,
  [E.UNKNOWN_ACTION]: 400,
  [E.SNAPSHOT_UNAVAILABLE]: 501,
  [E.READBACK_FAILED]: 503,
  [E.INTERNAL_ERROR]: 500,
})

/**
 * @param {string} code
 * @returns {number} HTTP status for a setup error code.
 */
export function httpStatusForCode(code) {
  return HTTP_STATUS_BY_CODE[code] ?? 500
}

/** A setup failure with a stable code and optional serializable details. */
export class SetupError extends Error {
  /**
   * @param {string} code stable code from {@link SETUP_ERROR_CODES}
   * @param {string} message human-readable message
   * @param {Record<string, unknown>} [details] wire-safe extra data
   * @param {{httpStatus?: number, cause?: unknown}} [options]
   */
  constructor(code, message, details = {}, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SetupError'
    this.code = code
    this.details = details
    this.httpStatus = options.httpStatus ?? httpStatusForCode(code)
  }
}

function isRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(value, key) {
  return isRecord(value) && Object.hasOwn(value, key)
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson)
  if (isRecord(value)) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = cloneJson(entry)
    }
    return out
  }
  return value
}

function sortForJson(value) {
  if (Array.isArray(value)) return value.map(sortForJson)
  if (isRecord(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortForJson(value[key])
    }
    return out
  }
  return value
}

/** Deterministic JSON used for plan hashes and idempotency comparisons. */
export function stableStringify(value) {
  return JSON.stringify(sortForJson(value))
}

function hashPlan(planCore) {
  return createHash('sha256').update(stableStringify(planCore)).digest('hex')
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function fail(code, message, details = {}) {
  throw new SetupError(code, message, details)
}

/**
 * Parse a `provider/model[/reasoningEffort]` string or a route object.
 *
 * Worker routes intentionally reject `reasoningEffort`: the subagent
 * `allowedModels` schema only stores provider/model pairs, and silently
 * dropping an effort would make the preview lie about what is written.
 *
 * @param {unknown} value
 * @param {'coordinator'|'worker'} [role]
 * @returns {{provider: string, model: string, reasoningEffort?: string}}
 */
export function parseRoute(value, role = 'coordinator') {
  /** @type {{provider: unknown, model: unknown, reasoningEffort: unknown}} */
  let raw
  if (typeof value === 'string') {
    const parts = value.split('/')
    if (parts.length < 2 || parts.length > 3) {
      fail(E.ROUTE_INVALID, `invalid ${role} route "${value}": expected provider/model[/reasoningEffort]`, {
        role,
        route: value,
      })
    }
    raw = { provider: parts[0], model: parts[1], reasoningEffort: parts[2] }
    if (parts.length === 2) raw.reasoningEffort = undefined
  } else if (isRecord(value)) {
    raw = {
      provider: value.provider,
      model: value.model,
      reasoningEffort: value.reasoningEffort,
    }
  } else {
    fail(E.ROUTE_INVALID, `invalid ${role} route: expected a string or object`, { role })
  }

  if (!nonEmptyString(raw.provider) || !nonEmptyString(raw.model)) {
    fail(E.ROUTE_INVALID, `invalid ${role} route: provider and model must be non-empty strings`, { role })
  }
  if (raw.provider.includes('/') || raw.model.includes('/')) {
    fail(E.ROUTE_INVALID, `invalid ${role} route: provider and model must not contain "/"`, {
      role,
      route: `${String(raw.provider)}/${String(raw.model)}`,
    })
  }
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && !nonEmptyString(raw.reasoningEffort)) {
    fail(E.ROUTE_INVALID, `invalid ${role} route: reasoningEffort must be a non-empty string when supplied`, { role })
  }
  if (role === 'worker' && raw.reasoningEffort !== undefined && raw.reasoningEffort !== null) {
    fail(E.ROUTE_INVALID, 'worker routes must not include reasoningEffort', {
      role,
      route: `${String(raw.provider)}/${String(raw.model)}`,
    })
  }

  const route = { provider: raw.provider.trim(), model: raw.model.trim() }
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null) {
    route.reasoningEffort = raw.reasoningEffort.trim()
  }
  return route
}

function parseRouteList(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(E.INVALID_INPUT, 'workerRoutes must be an array')
  return value.map((route) => parseRoute(route, 'worker'))
}

/**
 * Validate the user-provided setup request without touching the Host.
 *
 * @param {unknown} input
 * @returns {{
 *   coordinatorRoute: {provider: string, model: string, reasoningEffort?: string},
 *   workerRoutes: Array<{provider: string, model: string}>,
 *   routeLockEnabled: boolean,
 * }}
 */
export function parseSetupInput(input) {
  if (!isRecord(input)) fail(E.INVALID_INPUT, 'setup input must be a JSON object')
  if (!hasOwn(input, 'coordinatorRoute')) fail(E.INVALID_INPUT, 'coordinatorRoute is required')
  const coordinatorRoute = parseRoute(input.coordinatorRoute, 'coordinator')
  const workerRoutes = parseRouteList(input.workerRoutes)

  let defaultWorkerReasoningEffort
  if (input.defaultWorkerReasoningEffort !== undefined && input.defaultWorkerReasoningEffort !== null) {
    if (typeof input.defaultWorkerReasoningEffort !== 'string') {
      fail(E.INVALID_INPUT, 'defaultWorkerReasoningEffort must be a string')
    }
    const effort = input.defaultWorkerReasoningEffort.trim()
    if (effort.length > 64) {
      fail(E.INVALID_INPUT, 'defaultWorkerReasoningEffort must be at most 64 characters')
    }
    if (effort.includes('/')) {
      fail(E.INVALID_INPUT, 'defaultWorkerReasoningEffort must not contain "/"')
    }
    if (effort.length > 0) defaultWorkerReasoningEffort = effort
  }

  let routeLockEnabled = true
  if (input.routeLockEnabled !== undefined) {
    if (typeof input.routeLockEnabled !== 'boolean') {
      fail(E.INVALID_INPUT, 'routeLockEnabled must be a boolean')
    }
    routeLockEnabled = input.routeLockEnabled
  }

  const seen = new Set()
  for (const route of workerRoutes) {
    const key = `${route.provider}\u0000${route.model}`
    if (seen.has(key)) {
      fail(E.ROUTE_DUPLICATE, `duplicate worker route "${route.provider}/${route.model}"`, { route })
    }
    seen.add(key)
  }

  if (routeLockEnabled && workerRoutes.length === 0) {
    fail(E.WORKER_ROUTES_REQUIRED, 'at least one worker route is required when routeLockEnabled is true')
  }

  return {
    coordinatorRoute,
    workerRoutes,
    routeLockEnabled,
    ...(defaultWorkerReasoningEffort === undefined ? {} : { defaultWorkerReasoningEffort }),
  }
}

function normalizeRoot(value) {
  const out = {}
  if (isRecord(value)) {
    if (nonEmptyString(value.provider)) out.provider = value.provider
    if (nonEmptyString(value.model)) out.model = value.model
    if (nonEmptyString(value.reasoningEffort)) out.reasoningEffort = value.reasoningEffort
  }
  return out
}

function normalizeRootUser(value) {
  if (!isRecord(value)) return {}
  const out = {}
  if (hasOwn(value, 'provider') && typeof value.provider === 'string') out.provider = value.provider
  if (hasOwn(value, 'model') && typeof value.model === 'string') out.model = value.model
  if (hasOwn(value, 'reasoningEffort') && typeof value.reasoningEffort === 'string') {
    out.reasoningEffort = value.reasoningEffort
  }
  return out
}

function normalizeAllowedModels(value) {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!isRecord(entry) || !nonEmptyString(entry.provider) || !nonEmptyString(entry.model)) return []
    return [{ provider: entry.provider, model: entry.model }]
  })
}

function normalizeSub(value) {
  const source = isRecord(value) ? value : {}
  return {
    enabled: source.enabled === true,
    allowedModels: normalizeAllowedModels(source.allowedModels),
  }
}

function normalizeSubUser(value) {
  if (!isRecord(value)) return {}
  const out = {}
  if (hasOwn(value, 'enabled') && typeof value.enabled === 'boolean') out.enabled = value.enabled
  if (hasOwn(value, 'allowedModels')) out.allowedModels = normalizeAllowedModels(value.allowedModels)
  return out
}

function normalizeWorker(value) {
  const out = {}
  if (isRecord(value) && nonEmptyString(value.defaultWorkerReasoningEffort)) {
    out.defaultWorkerReasoningEffort = value.defaultWorkerReasoningEffort
  }
  return out
}

function normalizeWorkerUser(value) {
  if (!isRecord(value)) return {}
  const out = {}
  if (hasOwn(value, 'defaultWorkerReasoningEffort')
    && typeof value.defaultWorkerReasoningEffort === 'string'
    && value.defaultWorkerReasoningEffort.length > 0) {
    out.defaultWorkerReasoningEffort = value.defaultWorkerReasoningEffort
  }
  return out
}

function projectionFor(ns, value) {
  if (ns === SETUP_NAMESPACES.ROOT) return normalizeRoot(value)
  if (ns === SETUP_NAMESPACES.WORKER) return normalizeWorker(value)
  return normalizeSub(value)
}

function userProjectionFor(ns, value) {
  if (ns === SETUP_NAMESPACES.ROOT) return normalizeRootUser(value)
  if (ns === SETUP_NAMESPACES.WORKER) return normalizeWorkerUser(value)
  return normalizeSubUser(value)
}

function sourceOf(field, user, base) {
  if (hasOwn(user, field)) return 'user'
  if (hasOwn(base, field)) return 'inherited'
  return 'default'
}

function sameRoute(left, right) {
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
}

function routeKey(route) {
  return `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`
}

function routeLabel(route) {
  return route.reasoningEffort === undefined
    ? `${route.provider}/${route.model}`
    : `${route.provider}/${route.model}/${route.reasoningEffort}`
}

/**
 * Build the immutable plan for a parsed setup request and one descriptor
 * snapshot. Exported for focused tests; normal callers use `preview`.
 *
 * @param {ReturnType<typeof parseSetupInput>} parsed
 * @param {{root: Record<string, unknown>, sub: Record<string, unknown>, worker: Record<string, unknown>}} descriptors
 */
export function buildSetupPlan(parsed, descriptors) {
  const root = descriptors.root
  const sub = descriptors.sub
  const worker = descriptors.worker ?? { value: {}, base: {}, user: {}, revision: 0 }
  const targetRoot = { ...parsed.coordinatorRoute }
  const targetSub = {
    enabled: parsed.routeLockEnabled,
    allowedModels: parsed.workerRoutes.length > 0 ? parsed.workerRoutes.map((route) => ({ ...route })) : null,
  }
  const targetWorker = parsed.defaultWorkerReasoningEffort === undefined
    ? {}
    : { defaultWorkerReasoningEffort: parsed.defaultWorkerReasoningEffort }

  const rootBefore = normalizeRoot(root.value)
  const rootBase = normalizeRoot(root.base)
  const rootUser = normalizeRootUser(root.user)
  const subBefore = normalizeSub(sub.value)
  const subBase = normalizeSub(sub.base)
  const subUser = normalizeSubUser(sub.user)
  const workerBefore = normalizeWorker(worker.value)
  const workerBase = normalizeWorker(worker.base)
  const workerUser = normalizeWorkerUser(worker.user)

  const rootChanged = []
  if (rootBefore.provider !== targetRoot.provider) rootChanged.push('provider')
  if (rootBefore.model !== targetRoot.model) rootChanged.push('model')
  const targetHasEffort = hasOwn(targetRoot, 'reasoningEffort')
  if (targetHasEffort) {
    if (rootBefore.reasoningEffort !== targetRoot.reasoningEffort) rootChanged.push('reasoningEffort')
  } else if (hasOwn(rootUser, 'reasoningEffort') && rootUser.reasoningEffort !== rootBase.reasoningEffort) {
    // The target omits effort, so a user preference that changes the
    // effective effort must be removed. A preference that merely repeats the
    // inherited value does not change the effective route and is a no-op.
    rootChanged.push('reasoningEffort')
  }

  const subChanged = []
  if (targetSub.allowedModels !== null && !isDeepStrictEqual(subBefore.allowedModels, targetSub.allowedModels)) {
    subChanged.push('allowedModels')
  }
  if (subBefore.enabled !== targetSub.enabled) subChanged.push('enabled')

  const workerChanged = []
  const workerAfter = { ...workerBefore }
  if (parsed.defaultWorkerReasoningEffort !== undefined) {
    if (workerBefore.defaultWorkerReasoningEffort !== parsed.defaultWorkerReasoningEffort) {
      workerChanged.push('defaultWorkerReasoningEffort')
      workerAfter.defaultWorkerReasoningEffort = parsed.defaultWorkerReasoningEffort
    }
  } else if (hasOwn(workerUser, 'defaultWorkerReasoningEffort')
    && workerUser.defaultWorkerReasoningEffort !== workerBase.defaultWorkerReasoningEffort) {
    // An unconfigured setup target means the plugin preference should be
    // removed; an inherited value, if any, becomes effective again.
    workerChanged.push('defaultWorkerReasoningEffort')
    if (hasOwn(workerBase, 'defaultWorkerReasoningEffort')) {
      workerAfter.defaultWorkerReasoningEffort = workerBase.defaultWorkerReasoningEffort
    } else {
      Reflect.deleteProperty(workerAfter, 'defaultWorkerReasoningEffort')
    }
  }

  const rootSources = {
    provider: sourceOf('provider', rootUser, rootBase),
    model: sourceOf('model', rootUser, rootBase),
    reasoningEffort: sourceOf('reasoningEffort', rootUser, rootBase),
  }
  const subSources = {
    enabled: sourceOf('enabled', subUser, subBase),
    allowedModels: sourceOf('allowedModels', subUser, subBase),
  }
  const workerSources = {
    defaultWorkerReasoningEffort: sourceOf('defaultWorkerReasoningEffort', workerUser, workerBase),
  }

  const shadowedRoot = Object.keys(rootUser).filter((field) => !isDeepStrictEqual(rootUser[field], rootBase[field]))
  const shadowedSub = Object.keys(subUser).filter((field) => !isDeepStrictEqual(subUser[field], subBase[field]))
  const shadowedWorker = Object.keys(workerUser).filter((field) => !isDeepStrictEqual(workerUser[field], workerBase[field]))
  const shadowedFields = [
    ...shadowedWorker.map((field) => `${SETUP_NAMESPACES.WORKER}.${field}`),
    ...shadowedRoot.map((field) => `${SETUP_NAMESPACES.ROOT}.${field}`),
    ...shadowedSub.map((field) => `${SETUP_NAMESPACES.SUBAGENT}.${field}`),
  ]

  const planCore = {
    planVersion: PLAN_VERSION,
    coordinatorRoute: targetRoot,
    workerRoutes: parsed.workerRoutes,
    routeLockEnabled: parsed.routeLockEnabled,
    defaultWorkerReasoningEffort: parsed.defaultWorkerReasoningEffort ?? null,
    settings: {
      [SETUP_NAMESPACES.WORKER]: {
        revision: Number(worker.revision) || 0,
        value: workerBefore,
        user: workerUser,
        base: workerBase,
      },
      [SETUP_NAMESPACES.ROOT]: {
        revision: Number(root.revision) || 0,
        value: rootBefore,
        user: rootUser,
        base: rootBase,
      },
      [SETUP_NAMESPACES.SUBAGENT]: {
        revision: Number(sub.revision) || 0,
        value: subBefore,
        user: subUser,
        base: subBase,
      },
    },
  }
  const planHash = hashPlan(planCore)
  const inputKey = stableStringify({
    coordinatorRoute: targetRoot,
    workerRoutes: parsed.workerRoutes,
    routeLockEnabled: parsed.routeLockEnabled,
    defaultWorkerReasoningEffort: parsed.defaultWorkerReasoningEffort ?? null,
  })

  return {
    planVersion: PLAN_VERSION,
    planHash,
    inputKey,
    parsed,
    targetRoot,
    targetSub,
    targetWorker,
    before: { root: rootBefore, sub: subBefore, worker: workerBefore },
    after: {
      root: targetRoot,
      sub: {
        enabled: targetSub.enabled,
        allowedModels: targetSub.allowedModels ?? subBefore.allowedModels,
      },
      worker: workerAfter,
    },
    settings: planCore.settings,
    changes: [
      {
        ns: SETUP_NAMESPACES.ROOT,
        revision: Number(root.revision) || 0,
        before: rootBefore,
        after: targetRoot,
        changedFields: rootChanged,
        noOp: rootChanged.length === 0,
        userLayer: rootUser,
        inheritedLayer: rootBase,
        source: rootSources,
        shadowedFields: shadowedRoot,
      },
      {
        ns: SETUP_NAMESPACES.SUBAGENT,
        revision: Number(sub.revision) || 0,
        before: subBefore,
        after: {
          enabled: targetSub.enabled,
          allowedModels: targetSub.allowedModels ?? subBefore.allowedModels,
        },
        changedFields: subChanged,
        noOp: subChanged.length === 0,
        userLayer: subUser,
        inheritedLayer: subBase,
        source: subSources,
        shadowedFields: shadowedSub,
      },
      {
        ns: SETUP_NAMESPACES.WORKER,
        revision: Number(worker.revision) || 0,
        before: workerBefore,
        after: workerAfter,
        changedFields: workerChanged,
        noOp: workerChanged.length === 0,
        userLayer: workerUser,
        inheritedLayer: workerBase,
        source: workerSources,
        shadowedFields: shadowedWorker,
      },
    ],
    noOp: rootChanged.length === 0 && subChanged.length === 0 && workerChanged.length === 0,
    shadowedFields,
  }
}

function readDescriptorPair(settings, options = {}) {
  const requireWorker = options.requireWorker !== false
  let descriptors
  try {
    descriptors = settings.describe()
  } catch (error) {
    throw new SetupError(E.HOST_CAPABILITY_MISSING, `settings.describe() failed: ${error instanceof Error ? error.message : String(error)}`, {
      capability: 'settings',
    }, { cause: error })
  }
  if (!Array.isArray(descriptors)) {
    throw new SetupError(E.HOST_CAPABILITY_MISSING, 'settings.describe() did not return an array', {
      capability: 'settings',
    })
  }
  const root = descriptors.find((descriptor) => descriptor?.ns === SETUP_NAMESPACES.ROOT)
  const sub = descriptors.find((descriptor) => descriptor?.ns === SETUP_NAMESPACES.SUBAGENT)
  const worker = descriptors.find((descriptor) => descriptor?.ns === SETUP_NAMESPACES.WORKER)
  if (root === undefined || sub === undefined || (requireWorker && worker === undefined)) {
    const missing = []
    if (root === undefined) missing.push(SETUP_NAMESPACES.ROOT)
    if (sub === undefined) missing.push(SETUP_NAMESPACES.SUBAGENT)
    if (requireWorker && worker === undefined) missing.push(SETUP_NAMESPACES.WORKER)
    throw new SetupError(E.SETTINGS_NAMESPACE_MISSING, `settings namespace missing: ${missing.join(', ')}`, {
      missing,
    })
  }
  return { root, sub, worker }
}

function toSetupError(error, fallbackCode = E.INTERNAL_ERROR) {
  if (error instanceof SetupError) return error
  if (error !== null
    && typeof error === 'object'
    && (error.code === 'SETTINGS_CONFLICT' || error.name === 'SettingsConflictError')) {
    return new SetupError(E.SETTINGS_CONFLICT, error.message ?? 'settings changed since it was read', {
      expectedRevision: error.expected,
      actualRevision: error.actual,
    }, { cause: error })
  }
  if (error instanceof Error && /changed since it was read/i.test(error.message)) {
    return new SetupError(E.SETTINGS_CONFLICT, error.message, {}, { cause: error })
  }
  return new SetupError(fallbackCode, error instanceof Error ? error.message : String(error), {}, { cause: error })
}

/**
 * Create a portable setup service.
 *
 * @param {{
 *   ctx?: Record<string, any>,
 *   settings?: Record<string, any>,
 *   llm?: Record<string, any>,
 *   agentDefaultModel?: Record<string, any>,
 *   configEditor?: Record<string, any>,
 *   agents?: Record<string, any>,
 *   sessions?: Record<string, any>,
 *   preflightTimeoutMs?: number,
 *   planTtlMs?: number,
 *   clockSkewMs?: number,
 *   now?: () => number,
 *   timers?: {setTimeout?: Function, clearTimeout?: Function},
 *   logger?: {warn?: Function, error?: Function},
 *   version?: string,
 * }} [deps]
 */
export function createSetupService(deps = {}) {
  const owner = deps.ctx ?? {}
  const lookup = (name) => deps[name] ?? owner[name]
  const settings = () => lookup('settings')
  const llm = () => lookup('llm')
  const agentDefaultModel = () => lookup('agentDefaultModel')
  const configEditor = () => lookup('configEditor')
  const agents = () => lookup('agents')
  const sessions = () => lookup('sessions')

  const preflightTimeoutMs = Number.isFinite(deps.preflightTimeoutMs) && deps.preflightTimeoutMs > 0
    ? deps.preflightTimeoutMs
    : DEFAULT_PREFLIGHT_TIMEOUT_MS
  const planTtlMs = Number.isFinite(deps.planTtlMs) && deps.planTtlMs > 0 ? deps.planTtlMs : DEFAULT_PLAN_TTL_MS
  const clockSkewMs = Number.isFinite(deps.clockSkewMs) && deps.clockSkewMs >= 0
    ? deps.clockSkewMs
    : DEFAULT_CLOCK_SKEW_MS
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const setTimeoutFn = deps.timers?.setTimeout ?? globalThis.setTimeout
  const clearTimeoutFn = deps.timers?.clearTimeout ?? globalThis.clearTimeout
  const logger = deps.logger
  const version = deps.version ?? '0.1.0'

  /** @type {Map<string, ReturnType<typeof buildSetupPlan> & {createdAt: number, expiresAt: number}>} */
  const issuedPlans = new Map()
  /** @type {Map<string, {planHash: string, clientRequestId: string, status: 'in_progress'|'settled', startedAt: number, result?: Record<string, any>, httpStatus?: number}>} */
  const idempotency = new Map()
  /** @type {null | {at: number, planHash: string, clientRequestId: string, coordinatorRoute: Record<string, string>, workerRoutes: Array<Record<string, string>>, routeLockEnabled: boolean, boundSessions: Set<string>}} */
  let lastApplied = null
  const MAX_ISSUED_PLANS = 64
  const MAX_IDEMPOTENCY = 128

  function need(name) {
    const value = lookup(name)
    if (value === undefined || value === null) {
      throw new SetupError(E.HOST_CAPABILITY_MISSING, `host service "${name}" is unavailable`, { capability: name })
    }
    return value
  }

  function capabilities() {
    return {
      settings: settings() !== undefined && settings() !== null,
      llm: llm() !== undefined && llm() !== null,
      agentDefaultModel: agentDefaultModel() !== undefined && agentDefaultModel() !== null,
      configEditor: configEditor() !== undefined && configEditor() !== null,
      agents: agents() !== undefined && agents() !== null,
      routeLock: true,
    }
  }

  function rememberPlan(plan) {
    const issuedAt = now()
    const stored = { ...plan, createdAt: issuedAt, expiresAt: issuedAt + planTtlMs }
    for (const [key, value] of issuedPlans) {
      if (value.expiresAt <= issuedAt) issuedPlans.delete(key)
    }
    while (issuedPlans.size >= MAX_ISSUED_PLANS) {
      const oldest = issuedPlans.keys().next().value
      if (oldest === undefined) break
      issuedPlans.delete(oldest)
    }
    issuedPlans.set(plan.planHash, stored)
    return stored
  }

  function getIssuedPlan(planHash) {
    const plan = issuedPlans.get(planHash)
    if (plan === undefined) {
      throw new SetupError(E.PLAN_UNKNOWN, 'unknown planHash; run preview again', { planHash })
    }
    if (plan.expiresAt <= now()) {
      issuedPlans.delete(planHash)
      throw new SetupError(E.PLAN_EXPIRED, 'planHash expired; run preview again', { planHash })
    }
    return plan
  }

  async function withPreflightTimeout(factory, route, signal) {
    if (signal?.aborted) {
      throw new SetupError(E.ROUTE_PREFLIGHT_ABORTED, `route preflight aborted for ${routeLabel(route)}`, {
        route,
      })
    }
    return await new Promise((resolve, reject) => {
      const controller = new AbortController()
      let settled = false
      let timer
      const cleanup = () => {
        if (timer !== undefined) clearTimeoutFn(timer)
        signal?.removeEventListener?.('abort', onExternalAbort)
      }
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      const onExternalAbort = () => {
        controller.abort()
        settle(reject, new SetupError(E.ROUTE_PREFLIGHT_ABORTED, `route preflight aborted for ${routeLabel(route)}`, {
          route,
        }))
      }
      signal?.addEventListener?.('abort', onExternalAbort, { once: true })
      timer = setTimeoutFn(() => {
        controller.abort()
        settle(reject, new SetupError(E.ROUTE_PREFLIGHT_TIMEOUT, `route preflight timed out after ${preflightTimeoutMs}ms for ${routeLabel(route)}`, {
          route,
          timeoutMs: preflightTimeoutMs,
        }))
      }, preflightTimeoutMs)
      Promise.resolve()
        .then(() => factory(controller.signal))
        .then((value) => settle(resolve, value), (error) => {
          if (error instanceof SetupError) settle(reject, error)
          else if (error?.name === 'AbortError') {
            settle(reject, new SetupError(E.ROUTE_PREFLIGHT_ABORTED, `route preflight aborted for ${routeLabel(route)}`, {
              route,
            }, { cause: error }))
          } else {
            settle(reject, new SetupError(E.ROUTE_PREFLIGHT_FAILED, `route preflight failed for ${routeLabel(route)}: ${error instanceof Error ? error.message : String(error)}`, {
              route,
              cause: error instanceof Error ? (error.code ?? error.name) : undefined,
            }, { cause: error }))
          }
        })
    })
  }

  async function preflightRoutes(parsed, options) {
    const service = need('llm')
    const signal = options?.signal
    const routes = [
      { route: parsed.coordinatorRoute, role: 'coordinator' },
      ...parsed.workerRoutes.map((route, index) => ({
        route,
        role: index === 0 ? 'default-worker' : 'worker',
        ...(index === 0 && parsed.defaultWorkerReasoningEffort !== undefined
          ? { reasoningEffort: parsed.defaultWorkerReasoningEffort }
          : {}),
      })),
    ]

    let providerIds = null
    if (typeof service.listProviders === 'function') {
      try {
        const providers = service.listProviders()
        if (Array.isArray(providers) && providers.length > 0) {
          providerIds = new Set(providers.flatMap((provider) => nonEmptyString(provider?.id) ? [provider.id] : []))
        }
      } catch (error) {
        // Catalog unavailable: manual input remains possible; resolveCallConfig
        // below is still the authority.
        logger?.warn?.('setup: llm.listProviders() unavailable', error)
      }
    }

    const catalogs = new Map()
    if (typeof service.listModels === 'function') {
      const providers = [...new Set(routes.map((entry) => entry.route.provider))]
      for (const provider of providers) {
        if (providerIds !== null && providerIds.size > 0 && !providerIds.has(provider)) continue
        try {
          const models = await withPreflightTimeout(
            () => service.listModels(provider),
            { provider, model: '*', role: 'catalog' },
            signal,
          )
          if (Array.isArray(models)) {
            catalogs.set(provider, new Set(models.flatMap((model) => nonEmptyString(model?.id) ? [model.id] : [])))
          }
        } catch (error) {
          if (error instanceof SetupError && error.code === E.ROUTE_PREFLIGHT_ABORTED) throw error
          // A slow/broken catalog is not a route failure; resolveCallConfig
          // remains the authoritative check.
          logger?.warn?.(`setup: llm.listModels("${provider}") unavailable`, error)
        }
      }
    }

    for (const entry of routes) {
      const route = entry.route
      if (providerIds !== null && providerIds.size > 0 && !providerIds.has(route.provider)) {
        throw new SetupError(E.ROUTE_UNKNOWN_PROVIDER, `unknown provider "${route.provider}"`, {
          role: entry.role,
          route,
          knownProviders: [...providerIds],
        })
      }
      const catalog = catalogs.get(route.provider)
      if (catalog !== undefined && !catalog.has(route.model)) {
        throw new SetupError(E.ROUTE_UNKNOWN_MODEL, `unknown model "${route.provider}/${route.model}"`, {
          role: entry.role,
          route,
          knownModels: [...catalog],
        })
      }
      await withPreflightTimeout(
        (routeSignal) => service.resolveCallConfig({
          ...route,
          ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
        }, routeSignal),
        { ...route, role: entry.role, ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }) },
        signal,
      )
    }
  }

  function publicPreview(plan) {
    const warnings = []
    const notices = []
    const coordinatorChanged = plan.changes.some((change) => (
      (change.ns === SETUP_NAMESPACES.ROOT || change.ns === SETUP_NAMESPACES.SUBAGENT)
      && !change.noOp
    ))
    const workerChanged = plan.changes.some((change) => (
      change.ns === SETUP_NAMESPACES.WORKER && !change.noOp
    ))
    if (coordinatorChanged) {
      warnings.push('新的默认模型和 route lock 只影响之后新开的 Session；需要新建协调者 Session。')
    } else if (workerChanged) {
      notices.push('defaultWorkerReasoningEffort 只影响之后新开的 worker Session，不需要新建协调者 Session。')
    }
    if (plan.shadowedFields.length > 0) {
      warnings.push(`现有用户偏好覆盖继承配置：${plan.shadowedFields.join(', ')}；apply 会改写这些偏好。`)
    }
    if (plan.parsed.defaultWorkerReasoningEffort !== undefined) {
      notices.push('defaultWorkerReasoningEffort 只写入本插件自己的 multiagent-orchestrator 设置，并用于默认 worker 的 resolveCallConfig；官方 allowedModels 仍只包含 provider/model。')
      warnings.push('模型目录可能不包含 reasoningEffort 支持信息；preflight 已对默认 worker 使用 resolveCallConfig 校验，目录缺 effort 不会硬失败。')
    }
    if (plan.parsed.routeLockEnabled === false) {
      notices.push('routeLockEnabled=false：worker 路由不会被限制。')
    }
    if (agentDefaultModel() === undefined || agentDefaultModel() === null) {
      warnings.push('agentDefaultModel 不可用，apply 的 readback 将无法验证 currentSelection。')
    }
    if (configEditor() === undefined || configEditor() === null) {
      warnings.push('configEditor 不可用；失败回滚只能恢复生效值，无法精确移除新增偏好层。')
    }

    return {
      ok: true,
      status: 'ok',
      phase: 'preview',
      planVersion: plan.planVersion,
      planHash: plan.planHash,
      noOp: plan.noOp,
      coordinatorRoute: plan.targetRoot,
      workerRoutes: plan.parsed.workerRoutes,
      routeLockEnabled: plan.parsed.routeLockEnabled,
      defaultWorkerReasoningEffort: plan.parsed.defaultWorkerReasoningEffort ?? null,
      changes: plan.changes,
      before: plan.before,
      after: plan.after,
      requiresNewCoordinatorSession: coordinatorChanged,
      warnings,
      notices,
      capabilities: capabilities(),
      impact: {
        affectsExistingSessions: false,
        requiresNewCoordinatorSession: coordinatorChanged,
        routeLockEnabled: plan.parsed.routeLockEnabled,
        allowedWorkerRoutes: plan.parsed.workerRoutes.length,
        defaultWorkerReasoningEffort: plan.parsed.defaultWorkerReasoningEffort ?? null,
      },
    }
  }

  async function previewSetup(input, options = {}) {
    const parsed = parseSetupInput(input)
    need('settings')
    await preflightRoutes(parsed, options)
    const descriptors = readDescriptorPair(need('settings'), {
      requireWorker: parsed.defaultWorkerReasoningEffort !== undefined,
    })
    const plan = buildSetupPlan(parsed, descriptors)
    rememberPlan(plan)
    return publicPreview(plan)
  }

  function readbackSetup() {
    const descriptors = readDescriptorPair(need('settings'), { requireWorker: false })
    const rootValue = normalizeRoot(descriptors.root.value)
    const rootUser = normalizeRootUser(descriptors.root.user)
    const rootBase = normalizeRoot(descriptors.root.base)
    const subValue = normalizeSub(descriptors.sub.value)
    const subUser = normalizeSubUser(descriptors.sub.user)
    const subBase = normalizeSub(descriptors.sub.base)
    const workerAvailable = descriptors.worker !== undefined && descriptors.worker !== null
    const workerValue = workerAvailable ? normalizeWorker(descriptors.worker.value) : {}
    const workerUser = workerAvailable ? normalizeWorkerUser(descriptors.worker.user) : {}
    const workerBase = workerAvailable ? normalizeWorker(descriptors.worker.base) : {}

    let currentSelection = null
    let selectionAvailable = false
    let selectionError = null
    try {
      const manager = agentDefaultModel()
      if (manager !== undefined && manager !== null && typeof manager.currentSelection === 'function') {
        currentSelection = normalizeRoot(manager.currentSelection())
        selectionAvailable = true
      }
    } catch (error) {
      selectionError = error instanceof Error ? error.message : String(error)
    }
    const consistent = selectionAvailable
      && currentSelection.provider === rootValue.provider
      && currentSelection.model === rootValue.model
      && (!hasOwn(rootValue, 'reasoningEffort')
        || currentSelection.reasoningEffort === rootValue.reasoningEffort)

    return {
      ok: true,
      settings: {
        worker: {
          ns: SETUP_NAMESPACES.WORKER,
          revision: workerAvailable ? (Number(descriptors.worker.revision) || 0) : 0,
          value: workerValue,
          user: workerUser,
          base: workerBase,
          available: workerAvailable,
        },
        root: {
          ns: SETUP_NAMESPACES.ROOT,
          revision: Number(descriptors.root.revision) || 0,
          value: rootValue,
          user: rootUser,
          base: rootBase,
        },
        subagent: {
          ns: SETUP_NAMESPACES.SUBAGENT,
          revision: Number(descriptors.sub.revision) || 0,
          value: subValue,
          user: subUser,
          base: subBase,
        },
      },
      agentDefaultModel: {
        available: selectionAvailable,
        currentSelection,
        consistent,
        error: selectionError,
      },
    }
  }

  function ensureReadbackMatches(readback, plan) {
    if (usesWorker(plan)) {
      const workerReadback = readback.settings.worker
      if (workerReadback === undefined || workerReadback.available !== true) {
        throw new SetupError(E.SETTINGS_NAMESPACE_MISSING, `settings namespace missing: ${SETUP_NAMESPACES.WORKER}`, {
          missing: [SETUP_NAMESPACES.WORKER],
        })
      }
      const expectedWorkerEffort = plan.after.worker.defaultWorkerReasoningEffort
      if (workerReadback.value.defaultWorkerReasoningEffort !== expectedWorkerEffort) {
        throw new SetupError(E.READBACK_MISMATCH, 'readback defaultWorkerReasoningEffort does not match the target', {
          field: 'defaultWorkerReasoningEffort',
          expected: expectedWorkerEffort,
          actual: workerReadback.value.defaultWorkerReasoningEffort,
        })
      }
    }

    const root = readback.settings.root.value
    if (root.provider !== plan.targetRoot.provider) {
      throw new SetupError(E.READBACK_MISMATCH, `readback provider "${root.provider ?? ''}" != "${plan.targetRoot.provider}"`, {
        field: 'provider',
        expected: plan.targetRoot.provider,
        actual: root.provider,
      })
    }
    if (root.model !== plan.targetRoot.model) {
      throw new SetupError(E.READBACK_MISMATCH, `readback model "${root.model ?? ''}" != "${plan.targetRoot.model}"`, {
        field: 'model',
        expected: plan.targetRoot.model,
        actual: root.model,
      })
    }
    if (hasOwn(plan.targetRoot, 'reasoningEffort')
      && root.reasoningEffort !== plan.targetRoot.reasoningEffort) {
      throw new SetupError(E.READBACK_MISMATCH, 'readback reasoningEffort does not match the target', {
        field: 'reasoningEffort',
        expected: plan.targetRoot.reasoningEffort,
        actual: root.reasoningEffort,
      })
    }
    if (!hasOwn(plan.targetRoot, 'reasoningEffort')) {
      const userEffort = readback.settings.root.user.reasoningEffort
      const inheritedEffort = readback.settings.root.base.reasoningEffort
      // `mutate` cannot delete a scalar field that also exists in the
      // inherited layer: it restores an explicit inherited-valued preference.
      // That is still the requested "no explicit effort" outcome, so accept
      // it rather than failing a write that produced the correct effective
      // route.
      if (userEffort !== undefined && userEffort !== inheritedEffort) {
        throw new SetupError(E.READBACK_MISMATCH, 'readback still contains a user reasoningEffort preference', {
          field: 'reasoningEffort',
          actual: userEffort,
        })
      }
    }

    const sub = readback.settings.subagent.value
    if (sub.enabled !== plan.targetSub.enabled) {
      throw new SetupError(E.READBACK_MISMATCH, 'readback enabled does not match the target', {
        field: 'enabled',
        expected: plan.targetSub.enabled,
        actual: sub.enabled,
      })
    }
    if (plan.targetSub.allowedModels !== null
      && !isDeepStrictEqual(sub.allowedModels, plan.targetSub.allowedModels)) {
      throw new SetupError(E.READBACK_MISMATCH, 'readback allowedModels does not match the target', {
        field: 'allowedModels',
        expected: plan.targetSub.allowedModels,
        actual: sub.allowedModels,
      })
    }

    if (!readback.agentDefaultModel.available || readback.agentDefaultModel.currentSelection === null) {
      throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() is unavailable', {
        field: 'agentDefaultModel.currentSelection',
      })
    }
    const current = readback.agentDefaultModel.currentSelection
    if (current.provider !== plan.targetRoot.provider || current.model !== plan.targetRoot.model) {
      throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() does not match the target', {
        field: 'agentDefaultModel.currentSelection',
        expected: plan.targetRoot,
        actual: current,
      })
    }
    if (hasOwn(plan.targetRoot, 'reasoningEffort')
      && current.reasoningEffort !== plan.targetRoot.reasoningEffort) {
      throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() effort does not match the target', {
        field: 'agentDefaultModel.currentSelection.reasoningEffort',
        expected: plan.targetRoot.reasoningEffort,
        actual: current.reasoningEffort,
      })
    }
  }

  function ensurePlanCurrent(descriptor, plan, ns) {
    const snapshot = plan.settings[ns]
    if (Number(descriptor.revision) !== snapshot.revision) {
      throw new SetupError(E.PLAN_STALE, `${ns} revision changed since preview`, {
        ns,
        expectedRevision: snapshot.revision,
        actualRevision: descriptor.revision,
      })
    }
    const projected = projectionFor(ns, descriptor.value)
    if (!isDeepStrictEqual(projected, snapshot.value)) {
      throw new SetupError(E.PLAN_STALE, `${ns} effective value changed since preview`, {
        ns,
        expected: snapshot.value,
        actual: projected,
      })
    }
    const user = userProjectionFor(ns, descriptor.user)
    if (!isDeepStrictEqual(user, snapshot.user)) {
      throw new SetupError(E.PLAN_STALE, `${ns} user preference layer changed since preview`, {
        ns,
        expected: snapshot.user,
        actual: user,
      })
    }
  }

  function latestDescriptor(ns) {
    const pair = readDescriptorPair(need('settings'), { requireWorker: false })
    if (ns === SETUP_NAMESPACES.ROOT) return pair.root
    if (ns === SETUP_NAMESPACES.WORKER) {
      if (pair.worker === undefined) {
        throw new SetupError(E.SETTINGS_NAMESPACE_MISSING, `settings namespace missing: ${SETUP_NAMESPACES.WORKER}`, {
          missing: [SETUP_NAMESPACES.WORKER],
        })
      }
      return pair.worker
    }
    return pair.sub
  }

  function rootTargetFields(plan) {
    const fields = []
    if (plan.targetRoot.provider !== plan.before.root.provider) fields.push('provider')
    if (plan.targetRoot.model !== plan.before.root.model) fields.push('model')
    if (hasOwn(plan.targetRoot, 'reasoningEffort')
      || hasOwn(plan.settings[SETUP_NAMESPACES.ROOT].user, 'reasoningEffort')) {
      fields.push('reasoningEffort')
    }
    return fields
  }

  function subTargetFields(plan) {
    const fields = []
    if (plan.targetSub.allowedModels !== null) fields.push('allowedModels')
    fields.push('enabled')
    return fields
  }

  function workerTargetFields(plan) {
    if (plan.parsed.defaultWorkerReasoningEffort !== undefined
      || hasOwn(plan.settings[SETUP_NAMESPACES.WORKER].user, 'defaultWorkerReasoningEffort')) {
      return ['defaultWorkerReasoningEffort']
    }
    return []
  }

  function usesWorker(plan) {
    return plan.targetWorker.defaultWorkerReasoningEffort !== undefined
      || plan.changes.some((change) => (
        change.ns === SETUP_NAMESPACES.WORKER && change.changedFields.length > 0
      ))
  }

  function rootMatchesTarget(value, descriptor, plan) {
    const root = normalizeRoot(value)
    if (root.provider !== plan.targetRoot.provider) return false
    if (root.model !== plan.targetRoot.model) return false
    if (hasOwn(plan.targetRoot, 'reasoningEffort')) {
      return root.reasoningEffort === plan.targetRoot.reasoningEffort
    }
    const user = normalizeRootUser(descriptor.user)
    if (!hasOwn(user, 'reasoningEffort')) return true
    return user.reasoningEffort === normalizeRoot(descriptor.base).reasoningEffort
  }

  async function executePlan(plan, meta) {
    const settingsService = need('settings')
    const original = {
      [SETUP_NAMESPACES.WORKER]: {
        user: normalizeWorkerUser(plan.settings[SETUP_NAMESPACES.WORKER].user),
        value: cloneJson(plan.settings[SETUP_NAMESPACES.WORKER].value),
      },
      [SETUP_NAMESPACES.ROOT]: {
        user: normalizeRootUser(plan.settings[SETUP_NAMESPACES.ROOT].user),
        value: cloneJson(plan.settings[SETUP_NAMESPACES.ROOT].value),
      },
      [SETUP_NAMESPACES.SUBAGENT]: {
        user: normalizeSubUser(plan.settings[SETUP_NAMESPACES.SUBAGENT].user),
        value: cloneJson(plan.settings[SETUP_NAMESPACES.SUBAGENT].value),
      },
    }
    const applied = []
    const skipped = []

    try {
      if (plan.noOp) {
        if (usesWorker(plan)) {
          skipped.push({
            ns: SETUP_NAMESPACES.WORKER,
            fields: workerTargetFields(plan),
            reason: 'already-matching',
          })
        }
        skipped.push({
          ns: SETUP_NAMESPACES.ROOT,
          fields: rootTargetFields(plan),
          reason: 'already-matching',
        })
        skipped.push({
          ns: SETUP_NAMESPACES.SUBAGENT,
          fields: subTargetFields(plan),
          reason: 'already-matching',
        })
      } else {
        // Worker default effort is this plugin's own preference layer. Write it
        // before the subagent/root namespaces so a later failure rolls it back
        // first, in reverse order.
        const workerUsed = usesWorker(plan)
        let workerDescriptor = workerUsed ? latestDescriptor(SETUP_NAMESPACES.WORKER) : null
        if (workerUsed) ensurePlanCurrent(workerDescriptor, plan, SETUP_NAMESPACES.WORKER)
        const workerBefore = workerUsed ? normalizeWorker(workerDescriptor.value) : {}
        const workerWanted = plan.targetWorker.defaultWorkerReasoningEffort
        if (workerUsed && workerWanted !== undefined) {
          if (workerBefore.defaultWorkerReasoningEffort === workerWanted) {
            skipped.push({
              ns: SETUP_NAMESPACES.WORKER,
              fields: ['defaultWorkerReasoningEffort'],
              reason: 'already-matching',
            })
          } else {
            const expected = Number(workerDescriptor.revision)
            try {
              await settingsService.update(SETUP_NAMESPACES.WORKER, {
                defaultWorkerReasoningEffort: workerWanted,
              }, expected)
            } catch (error) {
              throw toSetupError(error)
            }
            applied.push({
              ns: SETUP_NAMESPACES.WORKER,
              label: 'defaultWorkerReasoningEffort',
              fields: ['defaultWorkerReasoningEffort'],
              after: { defaultWorkerReasoningEffort: workerWanted },
            })
            const after = latestDescriptor(SETUP_NAMESPACES.WORKER)
            const afterWorker = normalizeWorker(after.value)
            if (afterWorker.defaultWorkerReasoningEffort !== workerWanted) {
              throw new SetupError(E.READBACK_MISMATCH, 'defaultWorkerReasoningEffort was not read back', {
                ns: SETUP_NAMESPACES.WORKER,
                expected: workerWanted,
                actual: afterWorker.defaultWorkerReasoningEffort,
              })
            }
            workerDescriptor = after
          }
        } else if (workerUsed && hasOwn(normalizeWorkerUser(workerDescriptor.user), 'defaultWorkerReasoningEffort')) {
          const expected = Number(workerDescriptor.revision)
          try {
            await settingsService.mutate(SETUP_NAMESPACES.WORKER, [
              { op: 'unset', path: ['defaultWorkerReasoningEffort'] },
            ], expected)
          } catch (error) {
            throw toSetupError(error)
          }
          const expectedAfter = hasOwn(normalizeWorker(workerDescriptor.base), 'defaultWorkerReasoningEffort')
            ? normalizeWorker(workerDescriptor.base).defaultWorkerReasoningEffort
            : undefined
          applied.push({
            ns: SETUP_NAMESPACES.WORKER,
            label: 'defaultWorkerReasoningEffort',
            fields: ['defaultWorkerReasoningEffort'],
            after: expectedAfter === undefined ? {} : { defaultWorkerReasoningEffort: expectedAfter },
          })
          const after = latestDescriptor(SETUP_NAMESPACES.WORKER)
          const afterWorker = normalizeWorker(after.value)
          if (afterWorker.defaultWorkerReasoningEffort !== expectedAfter) {
            throw new SetupError(E.READBACK_MISMATCH, 'defaultWorkerReasoningEffort was not cleared', {
              ns: SETUP_NAMESPACES.WORKER,
              expected: expectedAfter,
              actual: afterWorker.defaultWorkerReasoningEffort,
            })
          }
        }

        // Subagent list first: an enabled=true write must never observe an
        // empty allowedModels list, and a replacement list is always non-empty.
        let subDescriptor = latestDescriptor(SETUP_NAMESPACES.SUBAGENT)
        ensurePlanCurrent(subDescriptor, plan, SETUP_NAMESPACES.SUBAGENT)

        if (plan.targetSub.allowedModels !== null) {
          const before = normalizeSub(subDescriptor.value)
          if (isDeepStrictEqual(before.allowedModels, plan.targetSub.allowedModels)) {
            skipped.push({
              ns: SETUP_NAMESPACES.SUBAGENT,
              fields: ['allowedModels'],
              reason: 'already-matching',
            })
          } else {
            const expected = Number(subDescriptor.revision)
            try {
              await settingsService.update(SETUP_NAMESPACES.SUBAGENT, {
                allowedModels: plan.targetSub.allowedModels,
              }, expected)
            } catch (error) {
              throw toSetupError(error)
            }
            // Record the successful write before the readback gates. If a
            // later check fails, rollback must know this namespace changed.
            applied.push({
              ns: SETUP_NAMESPACES.SUBAGENT,
              label: 'allowedModels',
              fields: ['allowedModels'],
              after: { allowedModels: cloneJson(plan.targetSub.allowedModels) },
            })
            const after = latestDescriptor(SETUP_NAMESPACES.SUBAGENT)
            const afterValue = normalizeSub(after.value)
            if (!isDeepStrictEqual(afterValue.allowedModels, plan.targetSub.allowedModels)) {
              throw new SetupError(E.READBACK_MISMATCH, 'allowedModels was not read back', {
                ns: SETUP_NAMESPACES.SUBAGENT,
                expected: plan.targetSub.allowedModels,
                actual: afterValue.allowedModels,
              })
            }
            subDescriptor = after
          }
        }

        const beforeEnabled = normalizeSub(subDescriptor.value)
        if (beforeEnabled.enabled === plan.targetSub.enabled) {
          skipped.push({
            ns: SETUP_NAMESPACES.SUBAGENT,
            fields: ['enabled'],
            reason: 'already-matching',
          })
        } else {
          const expected = Number(subDescriptor.revision)
          try {
            await settingsService.update(SETUP_NAMESPACES.SUBAGENT, {
              enabled: plan.targetSub.enabled,
            }, expected)
          } catch (error) {
            throw toSetupError(error)
          }
          applied.push({
            ns: SETUP_NAMESPACES.SUBAGENT,
            label: 'enabled',
            fields: ['enabled'],
            after: { enabled: plan.targetSub.enabled },
          })
          const after = latestDescriptor(SETUP_NAMESPACES.SUBAGENT)
          const afterValue = normalizeSub(after.value)
          if (afterValue.enabled !== plan.targetSub.enabled) {
            throw new SetupError(E.READBACK_MISMATCH, 'enabled was not read back', {
              ns: SETUP_NAMESPACES.SUBAGENT,
              expected: plan.targetSub.enabled,
              actual: afterValue.enabled,
            })
          }
        }

        const rootDescriptor = latestDescriptor(SETUP_NAMESPACES.ROOT)
        ensurePlanCurrent(rootDescriptor, plan, SETUP_NAMESPACES.ROOT)
        if (rootMatchesTarget(rootDescriptor.value, rootDescriptor, plan)) {
          skipped.push({
            ns: SETUP_NAMESPACES.ROOT,
            fields: rootTargetFields(plan),
            reason: 'already-matching',
          })
        } else {
          const current = normalizeRoot(rootDescriptor.value)
          const ops = []
          const changedFields = []
          if (current.provider !== plan.targetRoot.provider) {
            ops.push({ op: 'set', path: ['provider'], value: plan.targetRoot.provider })
            changedFields.push('provider')
          }
          if (current.model !== plan.targetRoot.model) {
            ops.push({ op: 'set', path: ['model'], value: plan.targetRoot.model })
            changedFields.push('model')
          }
          if (hasOwn(plan.targetRoot, 'reasoningEffort')) {
            if (current.reasoningEffort !== plan.targetRoot.reasoningEffort) {
              ops.push({ op: 'set', path: ['reasoningEffort'], value: plan.targetRoot.reasoningEffort })
              changedFields.push('reasoningEffort')
            }
          } else if (hasOwn(normalizeRootUser(rootDescriptor.user), 'reasoningEffort')) {
            ops.push({ op: 'unset', path: ['reasoningEffort'] })
            changedFields.push('reasoningEffort')
          }
          if (ops.length === 0) {
            skipped.push({
              ns: SETUP_NAMESPACES.ROOT,
              fields: rootTargetFields(plan),
              reason: 'already-matching',
            })
          } else {
            const expected = Number(rootDescriptor.revision)
            try {
              await settingsService.mutate(SETUP_NAMESPACES.ROOT, ops, expected)
            } catch (error) {
              throw toSetupError(error)
            }
            const expectedAfter = {}
            for (const field of changedFields) {
              if (field === 'reasoningEffort' && !hasOwn(plan.targetRoot, 'reasoningEffort')) {
                expectedAfter.reasoningEffort = normalizeRoot(rootDescriptor.base).reasoningEffort
              } else {
                expectedAfter[field] = plan.targetRoot[field]
              }
            }
            applied.push({
              ns: SETUP_NAMESPACES.ROOT,
              label: 'coordinatorRoute',
              fields: changedFields,
              after: expectedAfter,
            })
            const after = latestDescriptor(SETUP_NAMESPACES.ROOT)
            if (!rootMatchesTarget(after.value, after, plan)) {
              throw new SetupError(E.READBACK_MISMATCH, 'agent-default-model was not read back', {
                ns: SETUP_NAMESPACES.ROOT,
                expected: plan.targetRoot,
                actual: normalizeRoot(after.value),
              })
            }
            const manager = agentDefaultModel()
            if (manager === undefined || manager === null || typeof manager.currentSelection !== 'function') {
              throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() is unavailable', {
                ns: SETUP_NAMESPACES.ROOT,
              })
            }
            const selection = normalizeRoot(manager.currentSelection())
            if (selection.provider !== plan.targetRoot.provider || selection.model !== plan.targetRoot.model) {
              throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() did not follow the settings write', {
                ns: SETUP_NAMESPACES.ROOT,
                expected: plan.targetRoot,
                actual: selection,
              })
            }
            if (hasOwn(plan.targetRoot, 'reasoningEffort')
              && selection.reasoningEffort !== plan.targetRoot.reasoningEffort) {
              throw new SetupError(E.READBACK_MISMATCH, 'agentDefaultModel.currentSelection() effort did not follow the settings write', {
                ns: SETUP_NAMESPACES.ROOT,
                expected: plan.targetRoot,
                actual: selection,
              })
            }
          }
        }
      }

      const readback = readbackSetup()
      ensureReadbackMatches(readback, plan)
      return {
        ok: true,
        status: plan.noOp ? 'no-op' : 'applied',
        phase: 'apply',
        clientRequestId: meta.clientRequestId,
        planHash: plan.planHash,
        noOp: plan.noOp,
        applied,
        skipped,
        readback,
        rollback: null,
        httpStatus: 200,
      }
    } catch (error) {
      const failure = toSetupError(error)
      logger?.error?.('setup: apply failed', failure)
      const rollback = await rollbackApplied(plan, original, applied)
      let readback = null
      try {
        readback = readbackSetup()
      } catch (readbackError) {
        logger?.warn?.('setup: readback after rollback failed', readbackError)
      }
      return {
        ok: false,
        status: rollback.gaps.length > 0 ? 'rolled_back_with_gaps' : (rollback.attempted ? 'rolled_back' : 'failed'),
        phase: 'apply',
        clientRequestId: meta.clientRequestId,
        planHash: plan.planHash,
        noOp: false,
        applied,
        skipped,
        error: {
          code: failure.code,
          message: failure.message,
          details: failure.details,
        },
        rollback,
        readback,
        httpStatus: rollback.gaps.length > 0
          ? 500
          : (failure.httpStatus >= 400 && failure.httpStatus < 500 ? failure.httpStatus : 500),
      }
    }
  }

  async function rollbackApplied(plan, original, applied) {
    const rollback = {
      attempted: applied.length > 0,
      restored: [],
      gaps: [],
      notes: [],
    }
    if (applied.length === 0) return rollback

    /** @type {Map<string, {fields: Set<string>, after: Record<string, unknown>}>} */
    const affected = new Map()
    for (const step of applied) {
      const entry = affected.get(step.ns) ?? { fields: new Set(), after: {} }
      for (const field of step.fields) entry.fields.add(field)
      entry.after = { ...entry.after, ...step.after }
      affected.set(step.ns, entry)
    }

    const namespaces = [...affected.keys()].reverse()
    for (const ns of namespaces) {
      const fields = [...affected.get(ns).fields]
      try {
        const descriptor = latestDescriptor(ns)
        const current = projectionFor(ns, descriptor.value)
        const concurrent = fields.filter((field) => !isDeepStrictEqual(current[field], affected.get(ns).after[field]))
        if (concurrent.length > 0) {
          rollback.gaps.push({
            ns,
            fields: concurrent,
            code: 'ROLLBACK_SKIPPED_CONCURRENT_CHANGE',
            message: 'current value no longer matches this apply write; refusing to overwrite a concurrent edit',
            current: Object.fromEntries(concurrent.map((field) => [field, current[field]])),
          })
          continue
        }
        await restoreNamespace(ns, fields, original[ns].user, rollback)
        const after = latestDescriptor(ns)
        const restored = projectionFor(ns, after.value)
        const expected = original[ns].value
        const mismatch = fields.filter((field) => !isDeepStrictEqual(restored[field], expected[field]))
        if (mismatch.length > 0) {
          rollback.gaps.push({
            ns,
            fields: mismatch,
            code: 'ROLLBACK_READBACK_MISMATCH',
            message: 'rollback completed but the original effective value was not read back',
            expected: Object.fromEntries(mismatch.map((field) => [field, expected[field]])),
            actual: Object.fromEntries(mismatch.map((field) => [field, restored[field]])),
          })
        } else {
          rollback.restored.push({ ns, fields })
        }
      } catch (error) {
        const failure = toSetupError(error)
        rollback.gaps.push({
          ns,
          fields,
          code: failure.code,
          message: failure.message,
        })
      }
    }
    return rollback
  }

  async function restoreNamespace(ns, fields, originalUser, rollback) {
    const editor = configEditor()
    const settingsService = need('settings')
    if (editor !== undefined && editor !== null && typeof editor.edit === 'function' && typeof editor.entries === 'function') {
      const entry = editor.entries().find((candidate) => (candidate?.options?.id ?? candidate?.id) === ns)
      if (entry === undefined) throw new SetupError(E.INTERNAL_ERROR, `configEditor entry "${ns}" is unavailable`, { ns })
      await editor.edit(entry, (current, inherited) => {
        const next = { ...(isRecord(current) ? current : {}) }
        for (const field of fields) {
          if (hasOwn(originalUser, field)) next[field] = cloneJson(originalUser[field])
          else Reflect.deleteProperty(next, field)
        }
        if (Object.keys(next).length === 0) return cloneJson(inherited ?? {})
        return next
      })
      return
    }

    // Exact preference-layer removal needs configEditor.edit(). The settings
    // fallback still restores the effective value, but `unset` of a field with
    // an inherited value becomes an explicit inherited-valued preference.
    if (typeof settingsService.mutate !== 'function') {
      throw new SetupError(E.HOST_CAPABILITY_MISSING, `cannot restore "${ns}" without settings.mutate or configEditor`, {
        capability: 'configEditor',
        ns,
      })
    }
    const descriptor = latestDescriptor(ns)
    const ops = fields.map((field) => (hasOwn(originalUser, field)
      ? { op: 'set', path: [field], value: cloneJson(originalUser[field]) }
      : { op: 'unset', path: [field] }))
    await settingsService.mutate(ns, ops, Number(descriptor.revision))
    rollback.notes.push(`restored ${ns} through settings.mutate; exact preference-layer removal requires configEditor`)
  }

  async function applySetup(input, options = {}) {
    if (!isRecord(input)) fail(E.INVALID_INPUT, 'apply input must be a JSON object')
    if (input.confirm !== true) fail(E.CONFIRM_REQUIRED, 'apply requires confirm:true from an explicit user confirmation')
    if (!nonEmptyString(input.clientRequestId) || input.clientRequestId.length > 128) {
      fail(E.CLIENT_REQUEST_ID_REQUIRED, 'apply requires a non-empty clientRequestId of at most 128 characters')
    }
    if (!nonEmptyString(input.planHash)) fail(E.PLAN_HASH_REQUIRED, 'apply requires the planHash returned by preview')

    const clientRequestId = input.clientRequestId
    const planHash = input.planHash
    const parsed = parseSetupInput(input)

    const prior = idempotency.get(clientRequestId)
    if (prior !== undefined) {
      if (prior.planHash !== planHash) {
        throw new SetupError(E.IDEMPOTENCY_CONFLICT, 'clientRequestId was already used with a different planHash', {
          clientRequestId,
        })
      }
      if (prior.status === 'in_progress') {
        throw new SetupError(E.APPLY_IN_PROGRESS, 'an apply with this clientRequestId is already in progress', {
          clientRequestId,
        })
      }
      return { ...prior.result, idempotent: true }
    }

    const issued = getIssuedPlan(planHash)
    const parsedKey = stableStringify({
      coordinatorRoute: parsed.coordinatorRoute,
      workerRoutes: parsed.workerRoutes,
      routeLockEnabled: parsed.routeLockEnabled,
      defaultWorkerReasoningEffort: parsed.defaultWorkerReasoningEffort ?? null,
    })
    if (issued.inputKey !== parsedKey) {
      throw new SetupError(E.PLAN_MISMATCH, 'planHash was issued for a different setup request', {
        planHash,
      })
    }

    const settingsService = need('settings')
    let descriptors = readDescriptorPair(settingsService, {
      requireWorker: parsed.defaultWorkerReasoningEffort !== undefined,
    })
    let currentPlan = buildSetupPlan(parsed, descriptors)
    if (currentPlan.planHash !== planHash) {
      throw new SetupError(E.PLAN_STALE, 'settings changed since preview; run preview again', {
        planHash,
        previewSettings: issued.settings,
        currentSettings: currentPlan.settings,
      })
    }

    await preflightRoutes(parsed, options)

    // The preflight can take seconds; re-read descriptors so a concurrent
    // settings edit cannot slip in between preview and the first write.
    descriptors = readDescriptorPair(settingsService, {
      requireWorker: parsed.defaultWorkerReasoningEffort !== undefined,
    })
    currentPlan = buildSetupPlan(parsed, descriptors)
    if (currentPlan.planHash !== planHash) {
      throw new SetupError(E.PLAN_STALE, 'settings changed during route preflight; run preview again', {
        planHash,
      })
    }

    const record = {
      planHash,
      clientRequestId,
      status: 'in_progress',
      startedAt: now(),
    }
    idempotency.set(clientRequestId, record)
    if (idempotency.size > MAX_IDEMPOTENCY) {
      const oldest = idempotency.keys().next().value
      if (oldest !== undefined && oldest !== clientRequestId) idempotency.delete(oldest)
    }

    let result
    try {
      result = await executePlan(currentPlan, { clientRequestId, planHash })
    } catch (error) {
      const failure = toSetupError(error)
      result = {
        ok: false,
        status: 'failed',
        phase: 'apply',
        clientRequestId,
        planHash,
        noOp: false,
        applied: [],
        skipped: [],
        error: { code: failure.code, message: failure.message, details: failure.details },
        rollback: { attempted: false, restored: [], gaps: [], notes: [] },
        readback: null,
        httpStatus: failure.httpStatus,
      }
    }

    record.status = 'settled'
    record.result = result
    record.httpStatus = result.httpStatus ?? (result.ok ? 200 : 500)

    if (result.ok) {
      lastApplied = {
        at: now(),
        planHash,
        clientRequestId,
        coordinatorRoute: cloneJson(currentPlan.targetRoot),
        workerRoutes: cloneJson(parsed.workerRoutes),
        routeLockEnabled: parsed.routeLockEnabled,
        defaultWorkerReasoningEffort: parsed.defaultWorkerReasoningEffort,
        boundSessions: new Set(),
      }
    }
    return result
  }

  async function bindCoordinator(sessionIdOrInput, maybeRoute) {
    const input = typeof sessionIdOrInput === 'string'
      ? { sessionId: sessionIdOrInput, route: maybeRoute }
      : sessionIdOrInput
    if (!isRecord(input)) fail(E.INVALID_INPUT, 'bind input must be a JSON object')
    if (!nonEmptyString(input.sessionId)) {
      fail(E.BIND_SESSION_INVALID, 'bind requires a non-empty sessionId')
    }
    const sessionId = input.sessionId
    if (lastApplied === null) {
      fail(E.NO_APPLIED_ROUTE, 'no successful setup apply is registered; run apply before bindCoordinator')
    }

    if (input.clientRequestId !== undefined
      && (!nonEmptyString(input.clientRequestId) || input.clientRequestId.length > 128)) {
      fail(E.CLIENT_REQUEST_ID_REQUIRED, 'bind clientRequestId must be a non-empty string of at most 128 characters')
    }

    const requestedRoute = input.route ?? input.coordinatorRoute
    const expected = requestedRoute === undefined
      ? lastApplied.coordinatorRoute
      : parseRoute(requestedRoute, 'coordinator')
    if (!sameRoute(expected, lastApplied.coordinatorRoute)) {
      fail(E.BIND_ROUTE_MISMATCH, 'bind route does not match the route registered by the last apply', {
        expected: lastApplied.coordinatorRoute,
        actual: expected,
      })
    }

    const manager = need('agentDefaultModel')
    let defaultSelection
    try {
      defaultSelection = normalizeRoot(manager.currentSelection())
    } catch (error) {
      throw new SetupError(E.BIND_DEFAULT_MODEL_MISMATCH, `agentDefaultModel.currentSelection() failed: ${error instanceof Error ? error.message : String(error)}`, {}, { cause: error })
    }
    if (defaultSelection.provider !== expected.provider
      || defaultSelection.model !== expected.model
      || (hasOwn(expected, 'reasoningEffort') && defaultSelection.reasoningEffort !== expected.reasoningEffort)) {
      fail(E.BIND_DEFAULT_MODEL_MISMATCH, 'agent-default-model no longer matches the route registered by apply', {
        expected,
        actual: defaultSelection,
      })
    }

    // The applied route may intentionally omit reasoningEffort (leave it at
    // the Host/model default). Bind must select the effective route, not the
    // short target: agent.model.select() would otherwise replace an inherited
    // effort with an explicit "no effort" selection and the Agent's current
    // route would no longer match the settings readback.
    const effectiveSelection = { ...expected }
    if (!hasOwn(expected, 'reasoningEffort') && defaultSelection.reasoningEffort !== undefined) {
      effectiveSelection.reasoningEffort = defaultSelection.reasoningEffort
    }

    const agentService = need('agents')
    if (typeof agentService.get !== 'function') {
      fail(E.HOST_CAPABILITY_MISSING, 'agents.get() is unavailable', { capability: 'agents' })
    }

    let agent = agentService.get(sessionId)
    let handle = null
    if (agent === undefined || agent === null) {
      const sessionService = sessions()
      const persisted = typeof sessionService?.get === 'function' ? sessionService.get(sessionId) : undefined
      if (persisted === undefined || persisted === null || typeof agentService.resume !== 'function') {
        fail(E.BIND_SESSION_INVALID, 'bind session is not live and cannot be resumed safely', { sessionId })
      }
      try {
        handle = await agentService.resume({ resumeSessionId: sessionId })
      } catch (error) {
        throw new SetupError(E.BIND_SESSION_INVALID, `failed to resume session: ${error instanceof Error ? error.message : String(error)}`, {
          sessionId,
        }, { cause: error })
      }
      agent = handle?.agent
    }
    if (agent === undefined || agent === null) {
      fail(E.BIND_SESSION_INVALID, 'bind session has no live Agent', { sessionId })
    }

    try {
      const session = agent.session ?? sessions()?.get?.(sessionId)
      if (session === undefined || session === null) {
        fail(E.BIND_SESSION_MISMATCH, 'Agent has no readable Session', { sessionId })
      }
      const header = session.header
      if (header !== undefined && header !== null && header.id !== undefined && header.id !== sessionId) {
        fail(E.BIND_SESSION_MISMATCH, 'Agent Session id does not match sessionId', {
          sessionId,
          actualSessionId: header.id,
        })
      }
      const createdAt = header?.createdAt
      if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
        fail(E.BIND_SESSION_UNVERIFIABLE, 'Session creation time is unavailable; refusing to bind', { sessionId })
      }
      if (createdAt < lastApplied.at - clockSkewMs) {
        fail(E.BIND_SESSION_NOT_NEW, 'Session was created before the last successful apply', {
          sessionId,
          createdAt,
          appliedAt: lastApplied.at,
        })
      }
      if (agent.status !== 'idle') {
        fail(E.BIND_SESSION_STARTED, `Session Agent is "${String(agent.status)}", not idle`, {
          sessionId,
          status: agent.status,
        })
      }
      if (typeof agentService.turnBoundaryOf === 'function') {
        const boundary = agentService.turnBoundaryOf(session)
        if (boundary === undefined || boundary === null) {
          fail(E.BIND_SESSION_UNVERIFIABLE, 'turnBoundary projection is unavailable; refusing to bind', { sessionId })
        }
        if (boundary.lastTurn !== 0
          || boundary.lastStepStartSeq !== null
          || boundary.lastStepBoundary !== null
          || boundary.openTurnStartSeq !== null) {
          fail(E.BIND_SESSION_STARTED, 'Session has already started a turn or step', {
            sessionId,
            boundary,
          })
        }
      } else if (typeof session.requestHeader === 'function' && session.requestHeader() !== undefined) {
        fail(E.BIND_SESSION_STARTED, 'Session has already issued a model request', { sessionId })
      } else {
        fail(E.BIND_SESSION_UNVERIFIABLE, 'cannot prove the Session has not started; refusing to bind', { sessionId })
      }
      if (typeof session.requestHeader === 'function' && session.requestHeader() !== undefined) {
        fail(E.BIND_SESSION_STARTED, 'Session has already issued a model request', { sessionId })
      }

      if (typeof agent.model?.current !== 'function' || typeof agent.model?.select !== 'function') {
        fail(E.HOST_CAPABILITY_MISSING, 'Agent model selection API is unavailable', { capability: 'agent.model' })
      }

      if (lastApplied.boundSessions.has(sessionId)) {
        const current = normalizeRoot(agent.model.current())
        if (sameRoute(current, effectiveSelection)) {
          return {
            ok: true,
            bound: true,
            idempotent: true,
            sessionId,
            route: expected,
            selectedRoute: effectiveSelection,
            currentSelection: current,
            appliedAt: lastApplied.at,
          }
        }
        fail(E.BIND_ROUTE_MISMATCH, 'Session was bound before with a different current selection', {
          sessionId,
          expected: effectiveSelection,
          actual: current,
        })
      }

      try {
        agent.model.select({ ...effectiveSelection })
      } catch (error) {
        throw new SetupError(E.BIND_SELECT_FAILED, `agent.model.select() failed: ${error instanceof Error ? error.message : String(error)}`, {
          sessionId,
          route: effectiveSelection,
        }, { cause: error })
      }
      const current = normalizeRoot(agent.model.current())
      if (!sameRoute(current, effectiveSelection)) {
        fail(E.BIND_ROUTE_MISMATCH, 'agent.model.current() does not match the selected route', {
          sessionId,
          expected: effectiveSelection,
          actual: current,
        })
      }
      lastApplied.boundSessions.add(sessionId)
      return {
        ok: true,
        bound: true,
        idempotent: false,
        sessionId,
        route: expected,
        selectedRoute: effectiveSelection,
        currentSelection: current,
        appliedAt: lastApplied.at,
      }
    } finally {
      if (handle !== null && typeof handle.dispose === 'function') {
        try {
          await handle.dispose()
        } catch (error) {
          logger?.warn?.('setup: disposing resumed Agent failed', error)
        }
      }
    }
  }

  function diagnostics() {
    return {
      ok: true,
      service: 'dsh-multiagent-orchestrator/setup',
      version,
      planVersion: PLAN_VERSION,
      namespaces: { ...SETUP_NAMESPACES },
      capabilities: capabilities(),
      limits: {
        preflightTimeoutMs,
        planTtlMs,
        clockSkewMs,
      },
      lastApplied: lastApplied === null
        ? null
        : {
            at: lastApplied.at,
            planHash: lastApplied.planHash,
            clientRequestId: lastApplied.clientRequestId,
            coordinatorRoute: cloneJson(lastApplied.coordinatorRoute),
            workerRoutes: cloneJson(lastApplied.workerRoutes),
            routeLockEnabled: lastApplied.routeLockEnabled,
            defaultWorkerReasoningEffort: lastApplied.defaultWorkerReasoningEffort ?? null,
            boundSessions: [...lastApplied.boundSessions],
          },
    }
  }

  return Object.freeze({
    preview: previewSetup,
    previewSetup,
    apply: applySetup,
    applySetup,
    readback: readbackSetup,
    readbackSetup,
    bindCoordinator,
    bind: bindCoordinator,
    diagnostics,
    capabilities,
    planVersion: PLAN_VERSION,
    namespaces: SETUP_NAMESPACES,
    errorCodes: SETUP_ERROR_CODES,
  })
}
