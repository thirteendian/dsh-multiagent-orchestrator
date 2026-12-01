/**
 * Pure scenario/wave usage snapshots built from existing DSH Session
 * projections.
 *
 * The snapshot reads the token-meter `tokenUsage` projection view
 * (`uncachedInputTokens`, `outputTokens`, `cacheReadTokens`,
 * `cacheWriteTokens`) and optionally the `subagentTiming`,
 * `modelSelection` and `subagentCatalog` projection views.
 *
 * Rules:
 * - Missing or malformed projections are reported as `not_run`; no value is
 *   estimated or silently treated as zero.
 * - Root and worker Sessions are aggregated separately, and `system` is their
 *   sum, so moving work to a worker cannot make root cost disappear.
 * - Per-delivery figures are arithmetic over counts the caller supplies. The
 *   module never assigns tokens to individual tasks or infers a delivery.
 */

/** Bucket names used by this module, in stable report order. */
export const TOKEN_BUCKET_KEYS = Object.freeze([
  'uncachedInput',
  'cacheRead',
  'cacheWrite',
  'output',
]);

/** Mapping from this module's bucket name to the tokenUsage wire field. */
export const TOKEN_SOURCE_FIELDS = Object.freeze({
  uncachedInput: 'uncachedInputTokens',
  cacheRead: 'cacheReadTokens',
  cacheWrite: 'cacheWriteTokens',
  output: 'outputTokens',
});

/** Snapshot status values. */
export const USAGE_STATUS = Object.freeze({
  OK: 'ok',
  NOT_RUN: 'not_run',
});

const OK = USAGE_STATUS.OK;
const NOT_RUN = USAGE_STATUS.NOT_RUN;

/** Containers a Session projection value may arrive in. */
const PROJECTION_CONTAINERS = Object.freeze([
  'projections',
  'projectionValues',
  'values',
]);

/**
 * @param {unknown} value
 * @returns {value is number} whether value is a non-negative safe integer.
 */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {value is number} whether value is a non-negative finite number.
 */
function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Add two non-negative counts, refusing to leave the safe-integer range.
 * @param {number} left
 * @param {number} right
 * @returns {number | null} exact sum, or null when it is not safely representable.
 */
function safeAdd(left, right) {
  const sum = left + right;
  return Number.isSafeInteger(sum) ? sum : null;
}

/**
 * @param {string} reason
 * @returns {{status: 'not_run', buckets: null, total: null, reason: string}}
 */
function notRun(reason) {
  return { status: NOT_RUN, buckets: null, total: null, reason };
}

/**
 * A zeroed four-bucket record.
 * @returns {{uncachedInput: number, cacheRead: number, cacheWrite: number, output: number}}
 */
export function emptyTokenBuckets() {
  return {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  };
}

/**
 * Validate one `tokenUsage` projection view and copy its four buckets.
 *
 * @param {unknown} projection the tokenUsage projection view, not raw provider usage.
 * @returns {{
 *   status: 'ok' | 'not_run',
 *   buckets: {uncachedInput: number, cacheRead: number, cacheWrite: number, output: number} | null,
 *   total: number | null,
 *   reason: string | null,
 * }}
 */
export function normalizeTokenUsage(projection) {
  if (projection === undefined || projection === null) {
    return notRun('tokenUsage projection unavailable');
  }
  if (typeof projection !== 'object' || Array.isArray(projection)) {
    return notRun('tokenUsage projection is not an object');
  }

  const buckets = emptyTokenBuckets();
  for (const key of TOKEN_BUCKET_KEYS) {
    const source = TOKEN_SOURCE_FIELDS[key];
    const value = projection[source];
    if (!isCount(value)) {
      return notRun(`tokenUsage.${source} is not a non-negative safe integer`);
    }
    buckets[key] = value;
  }

  let total = 0;
  for (const key of TOKEN_BUCKET_KEYS) {
    const next = safeAdd(total, buckets[key]);
    if (next === null) {
      return notRun('tokenUsage total exceeds Number.MAX_SAFE_INTEGER');
    }
    total = next;
  }

  return { status: OK, buckets, total, reason: null };
}

/**
 * Sum a list of `tokenUsage` projection views.
 *
 * An empty list is the exact zero total. Any missing, malformed or overflowing
 * member makes the whole aggregate `not_run` with null buckets and total; a
 * partial subtotal is never reported as if it were the total.
 *
 * @param {unknown[]} projections
 * @returns {{
 *   status: 'ok' | 'not_run',
 *   buckets: {uncachedInput: number, cacheRead: number, cacheWrite: number, output: number} | null,
 *   total: number | null,
 *   reason: string | null,
 * }}
 */
export function sumTokenUsages(projections) {
  if (!Array.isArray(projections)) {
    throw new TypeError('sumTokenUsages expects an array of tokenUsage projections');
  }

  const buckets = emptyTokenBuckets();
  let total = 0;

  for (let index = 0; index < projections.length; index += 1) {
    const usage = normalizeTokenUsage(projections[index]);
    if (usage.status !== OK) {
      return notRun(`projection[${index}]: ${usage.reason}`);
    }

    for (const key of TOKEN_BUCKET_KEYS) {
      const next = safeAdd(buckets[key], usage.buckets[key]);
      if (next === null) {
        return notRun(`projection[${index}]: ${key} sum exceeds Number.MAX_SAFE_INTEGER`);
      }
      buckets[key] = next;
    }

    const nextTotal = safeAdd(total, usage.total);
    if (nextTotal === null) {
      return notRun(`projection[${index}]: total sum exceeds Number.MAX_SAFE_INTEGER`);
    }
    total = nextTotal;
  }

  return { status: OK, buckets, total, reason: null };
}

/**
 * Read one projection value from the shapes already used by DSH:
 * `session.projections`, `summary.projectionValues`, `snapshot.values`, or a
 * flat `session[key]`.
 *
 * @param {unknown} session
 * @param {string} key
 * @returns {unknown}
 */
function readProjection(session, key) {
  if (session === null || typeof session !== 'object') {
    return undefined;
  }

  for (const container of PROJECTION_CONTAINERS) {
    const bag = session[container];
    if (bag !== null && typeof bag === 'object' && !Array.isArray(bag) && bag[key] !== undefined) {
      return bag[key];
    }
  }

  return session[key];
}

/**
 * @param {unknown} session
 * @returns {string | null}
 */
function readSessionId(session) {
  if (session === null || typeof session !== 'object') {
    return null;
  }
  if (typeof session.id === 'string' && session.id.length > 0) {
    return session.id;
  }
  if (typeof session.sessionId === 'string' && session.sessionId.length > 0) {
    return session.sessionId;
  }
  return null;
}

/**
 * Copy one model-selection entry, keeping only the fields DSH defines.
 * @param {unknown} selection
 * @returns {{provider: string, model: string, reasoningEffort?: string} | null}
 */
function copyModelSelection(selection) {
  if (selection === null || typeof selection !== 'object' || Array.isArray(selection)) {
    return null;
  }
  const { provider, model, reasoningEffort } = selection;
  if (typeof provider !== 'string' || provider.length === 0) {
    return null;
  }
  if (typeof model !== 'string' || model.length === 0) {
    return null;
  }
  return {
    provider,
    model,
    ...typeof reasoningEffort === 'string' && reasoningEffort.length > 0
      ? { reasoningEffort }
      : {},
  };
}

/**
 * @param {unknown} projection
 * @returns {{lastUsed: object | null, next: object | null} | null}
 */
function normalizeModelSelection(projection) {
  if (projection === null || typeof projection !== 'object' || Array.isArray(projection)) {
    return null;
  }
  const lastUsed = copyModelSelection(projection.lastUsed);
  const next = copyModelSelection(projection.next);
  if (lastUsed === null && next === null) {
    return null;
  }
  return { lastUsed, next };
}

/**
 * @param {unknown} projection
 * @returns {{
 *   settledMs: number | null,
 *   active: {since: number, through: number} | null,
 *   lastTurnCompleted: boolean | null,
 * } | null}
 */
function normalizeSubagentTiming(projection) {
  if (projection === null || typeof projection !== 'object' || Array.isArray(projection)) {
    return null;
  }

  const settledMs = isNonNegativeFinite(projection.settledMs) ? projection.settledMs : null;
  const active = projection.active !== null
    && typeof projection.active === 'object'
    && !Array.isArray(projection.active)
    && isNonNegativeFinite(projection.active.since)
    && isNonNegativeFinite(projection.active.through)
    ? { since: projection.active.since, through: projection.active.through }
    : null;
  const lastTurnCompleted = typeof projection.lastTurnCompleted === 'boolean'
    ? projection.lastTurnCompleted
    : null;

  if (settledMs === null && active === null && lastTurnCompleted === null) {
    return null;
  }
  return { settledMs, active, lastTurnCompleted };
}

/**
 * @param {unknown} projection
 * @returns {{entryCount: number, childSessionIds: string[]} | null}
 */
function normalizeSubagentCatalog(projection) {
  if (!Array.isArray(projection)) {
    return null;
  }

  const childSessionIds = [];
  for (const entry of projection) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    if (typeof entry.id === 'string' && entry.id.length > 0 && !childSessionIds.includes(entry.id)) {
      childSessionIds.push(entry.id);
    }
  }

  return { entryCount: projection.length, childSessionIds };
}

/**
 * Snapshot one Session's token usage plus the adjacent read-only projections.
 *
 * `tokenUsage` decides `status`; the other projections are carried when
 * present and never used to invent token values.
 *
 * @param {unknown} session a Session summary, projection snapshot, or
 *   `{ projections: {...} }` record.
 * @param {'root' | 'worker'} [role]
 * @returns {{
 *   id: string | null,
 *   role: 'root' | 'worker',
 *   status: 'ok' | 'not_run',
 *   buckets: {uncachedInput: number, cacheRead: number, cacheWrite: number, output: number} | null,
 *   total: number | null,
 *   reason: string | null,
 *   timing: object | null,
 *   modelSelection: object | null,
 *   catalog: object | null,
 * }}
 */
export function snapshotSessionUsage(session, role = 'worker') {
  if (role !== 'root' && role !== 'worker') {
    throw new TypeError('role must be "root" or "worker"');
  }

  const usage = normalizeTokenUsage(readProjection(session, 'tokenUsage'));

  return {
    id: readSessionId(session),
    role,
    status: usage.status,
    buckets: usage.buckets,
    total: usage.total,
    reason: usage.reason,
    timing: normalizeSubagentTiming(readProjection(session, 'subagentTiming')),
    modelSelection: normalizeModelSelection(readProjection(session, 'modelSelection')),
    catalog: normalizeSubagentCatalog(readProjection(session, 'subagentCatalog')),
  };
}

/**
 * Aggregate already-snapshotted Sessions. Empty input is an exact zero total.
 *
 * @param {ReturnType<typeof snapshotSessionUsage>[]} sessions
 * @param {string} label
 * @returns {{
 *   status: 'ok' | 'not_run',
 *   buckets: object | null,
 *   total: number | null,
 *   agentCount: number,
 *   reason: string | null,
 * }}
 */
function aggregateSessionTotals(sessions, label) {
  if (sessions.length === 0) {
    return {
      status: OK,
      buckets: emptyTokenBuckets(),
      total: 0,
      agentCount: 0,
      reason: null,
    };
  }

  const buckets = emptyTokenBuckets();
  let total = 0;

  for (const session of sessions) {
    if (session.status !== OK) {
      const name = session.id ?? '(unnamed)';
      return {
        status: NOT_RUN,
        buckets: null,
        total: null,
        agentCount: sessions.length,
        reason: `${label} ${name}: ${session.reason}`,
      };
    }

    for (const key of TOKEN_BUCKET_KEYS) {
      const next = safeAdd(buckets[key], session.buckets[key]);
      if (next === null) {
        return {
          status: NOT_RUN,
          buckets: null,
          total: null,
          agentCount: sessions.length,
          reason: `${label} ${session.id ?? '(unnamed)'}: ${key} sum exceeds Number.MAX_SAFE_INTEGER`,
        };
      }
      buckets[key] = next;
    }

    const nextTotal = safeAdd(total, session.total);
    if (nextTotal === null) {
      return {
        status: NOT_RUN,
        buckets: null,
        total: null,
        agentCount: sessions.length,
        reason: `${label} ${session.id ?? '(unnamed)'}: total sum exceeds Number.MAX_SAFE_INTEGER`,
      };
    }
    total = nextTotal;
  }

  return {
    status: OK,
    buckets,
    total,
    agentCount: sessions.length,
    reason: null,
  };
}

/**
 * Combine root + worker totals. Any failed part makes the combined total
 * `not_run` instead of reporting a partial sum.
 *
 * @param {ReturnType<typeof aggregateSessionTotals>[]} parts
 * @returns {ReturnType<typeof aggregateSessionTotals>}
 */
function combineTotals(parts) {
  const agentCount = parts.reduce((sum, part) => sum + part.agentCount, 0);
  const failed = parts.find((part) => part.status !== OK);
  if (failed !== undefined) {
    return {
      status: NOT_RUN,
      buckets: null,
      total: null,
      agentCount,
      reason: failed.reason,
    };
  }

  const buckets = emptyTokenBuckets();
  let total = 0;

  for (const part of parts) {
    for (const key of TOKEN_BUCKET_KEYS) {
      const next = safeAdd(buckets[key], part.buckets[key]);
      if (next === null) {
        return {
          status: NOT_RUN,
          buckets: null,
          total: null,
          agentCount,
          reason: `${key} sum exceeds Number.MAX_SAFE_INTEGER`,
        };
      }
      buckets[key] = next;
    }

    const nextTotal = safeAdd(total, part.total);
    if (nextTotal === null) {
      return {
        status: NOT_RUN,
        buckets: null,
        total: null,
        agentCount,
        reason: 'total sum exceeds Number.MAX_SAFE_INTEGER',
      };
    }
    total = nextTotal;
  }

  return { status: OK, buckets, total, agentCount, reason: null };
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function countOrNull(value) {
  return isCount(value) ? value : null;
}

/**
 * Derive the PLAN §7 delivery metrics from explicit counts.
 *
 * `status` covers the three required figures: root four-bucket tokens per
 * accepted delivery, root `uncachedInput + output` per accepted delivery, and
 * the redispatch rate. Optional per-delivery figures are filled only when the
 * caller supplies their counts; `notRun` names every unavailable figure.
 *
 * `acceptedDeliveries === 0` makes division undefined and therefore
 * `not_run` rather than an invented value.
 *
 * @param {{
 *   rootTokens?: {status: 'ok' | 'not_run', buckets: object | null, total: number | null} | null,
 *   acceptedDeliveries?: number,
 *   redispatches?: number,
 *   workerFailures?: number,
 *   rootRequests?: number,
 *   rootRawToolResultReads?: number,
 * }} [input]
 * @returns {{
 *   status: 'ok' | 'not_run',
 *   acceptedDeliveries: number | null,
 *   redispatches: number | null,
 *   workerFailures: number | null,
 *   rootRequests: number | null,
 *   rootRawToolResultReads: number | null,
 *   redispatchRate: number | null,
 *   rootTokensPerAcceptedDelivery: number | null,
 *   rootNonCachedTokensPerAcceptedDelivery: number | null,
 *   rootRequestsPerAcceptedDelivery: number | null,
 *   rootRawToolResultReadsPerAcceptedDelivery: number | null,
 *   notRun: string[],
 * }}
 */
export function deriveDeliveryMetrics(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('deriveDeliveryMetrics expects an object');
  }

  const acceptedDeliveries = countOrNull(input.acceptedDeliveries);
  const redispatches = countOrNull(input.redispatches);
  const workerFailures = countOrNull(input.workerFailures);
  const rootRequests = countOrNull(input.rootRequests);
  const rootRawToolResultReads = countOrNull(input.rootRawToolResultReads);
  const rootTokens = input.rootTokens !== null
    && typeof input.rootTokens === 'object'
    && input.rootTokens.status === OK
    && input.rootTokens.buckets !== null
    && typeof input.rootTokens.buckets === 'object'
    && isCount(input.rootTokens.total)
    && isCount(input.rootTokens.buckets.uncachedInput)
    && isCount(input.rootTokens.buckets.output)
    ? input.rootTokens
    : null;

  const canAverage = acceptedDeliveries !== null && acceptedDeliveries > 0;
  const perDelivery = (value) => (value !== null && canAverage ? value / acceptedDeliveries : null);

  const redispatchRate = perDelivery(redispatches);
  const rootTokensPerAcceptedDelivery = rootTokens === null ? null : perDelivery(rootTokens.total);
  const rootNonCachedTokensPerAcceptedDelivery = rootTokens === null
    ? null
    : perDelivery(rootTokens.buckets.uncachedInput + rootTokens.buckets.output);
  const rootRequestsPerAcceptedDelivery = perDelivery(rootRequests);
  const rootRawToolResultReadsPerAcceptedDelivery = perDelivery(rootRawToolResultReads);

  const notRun = [];
  if (redispatchRate === null) notRun.push('redispatchRate');
  if (rootTokensPerAcceptedDelivery === null) notRun.push('rootTokensPerAcceptedDelivery');
  if (rootNonCachedTokensPerAcceptedDelivery === null) notRun.push('rootNonCachedTokensPerAcceptedDelivery');
  if (rootRequestsPerAcceptedDelivery === null) notRun.push('rootRequestsPerAcceptedDelivery');
  if (rootRawToolResultReadsPerAcceptedDelivery === null) notRun.push('rootRawToolResultReadsPerAcceptedDelivery');

  const required = [
    'redispatchRate',
    'rootTokensPerAcceptedDelivery',
    'rootNonCachedTokensPerAcceptedDelivery',
  ];
  const status = required.every((name) => !notRun.includes(name)) ? OK : NOT_RUN;

  return {
    status,
    acceptedDeliveries,
    redispatches,
    workerFailures,
    rootRequests,
    rootRawToolResultReads,
    redispatchRate,
    rootTokensPerAcceptedDelivery,
    rootNonCachedTokensPerAcceptedDelivery,
    rootRequestsPerAcceptedDelivery,
    rootRawToolResultReadsPerAcceptedDelivery,
    notRun,
  };
}

/**
 * Build one scenario/wave usage snapshot.
 *
 * `status` is `ok` only when the token totals are exact and the three required
 * delivery metrics are computable. A snapshot can still expose usable partial
 * figures (for example root totals when one worker failed), but it is never
 * labelled `ok` while a required figure is `not_run`.
 *
 * `scenario`, `wave` and `capturedAt` are caller-supplied labels; this module
 * does not derive them and never attributes tokens to a task. The snapshot is
 * pure: it performs no I/O and reads no clock.
 *
 * @param {{
 *   scenario?: string,
 *   wave?: string | number,
 *   capturedAt?: string,
 *   root?: unknown,
 *   workers?: unknown[],
 *   acceptedDeliveries?: number,
 *   redispatches?: number,
 *   workerFailures?: number,
 *   rootRequests?: number,
 *   rootRawToolResultReads?: number,
 * }} [input]
 * @returns {{
 *   status: 'ok' | 'not_run',
 *   scenario: string | null,
 *   wave: string | number | null,
 *   capturedAt: string | null,
 *   root: ReturnType<typeof snapshotSessionUsage> | null,
 *   workers: ReturnType<typeof snapshotSessionUsage>[],
 *   totals: {
 *     root: ReturnType<typeof aggregateSessionTotals>,
 *     workers: ReturnType<typeof aggregateSessionTotals>,
 *     system: ReturnType<typeof aggregateSessionTotals>,
 *   },
 *   counts: {
 *     acceptedDeliveries: number | null,
 *     redispatches: number | null,
 *     workerFailures: number | null,
 *     rootRequests: number | null,
 *     rootRawToolResultReads: number | null,
 *   },
 *   metrics: ReturnType<typeof deriveDeliveryMetrics>,
 * }}
 */
export function buildUsageSnapshot(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('buildUsageSnapshot expects an object');
  }

  const workerSources = input.workers === undefined ? [] : input.workers;
  if (!Array.isArray(workerSources)) {
    throw new TypeError('workers must be an array');
  }

  const root = input.root === undefined || input.root === null
    ? null
    : snapshotSessionUsage(input.root, 'root');
  const workers = workerSources.map((source) => snapshotSessionUsage(source, 'worker'));

  const rootTotals = root === null
    ? {
      status: NOT_RUN,
      buckets: null,
      total: null,
      agentCount: 0,
      reason: 'root Session missing',
    }
    : aggregateSessionTotals([root], 'root');
  const workerTotals = aggregateSessionTotals(workers, 'worker');
  const systemTotals = combineTotals([rootTotals, workerTotals]);

  const counts = {
    acceptedDeliveries: countOrNull(input.acceptedDeliveries),
    redispatches: countOrNull(input.redispatches),
    workerFailures: countOrNull(input.workerFailures),
    rootRequests: countOrNull(input.rootRequests),
    rootRawToolResultReads: countOrNull(input.rootRawToolResultReads),
  };

  const metrics = deriveDeliveryMetrics({
    rootTokens: rootTotals,
    ...counts,
  });

  const scenario = typeof input.scenario === 'string' && input.scenario.length > 0
    ? input.scenario
    : null;
  const wave = (typeof input.wave === 'string' && input.wave.length > 0)
    || (typeof input.wave === 'number' && Number.isFinite(input.wave))
    ? input.wave
    : null;
  const capturedAt = typeof input.capturedAt === 'string' && input.capturedAt.length > 0
    ? input.capturedAt
    : null;

  return {
    status: systemTotals.status === OK && metrics.status === OK ? OK : NOT_RUN,
    scenario,
    wave,
    capturedAt,
    root,
    workers,
    totals: {
      root: rootTotals,
      workers: workerTotals,
      system: systemTotals,
    },
    counts,
    metrics,
  };
}
