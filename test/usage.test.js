import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TOKEN_BUCKET_KEYS,
  TOKEN_SOURCE_FIELDS,
  USAGE_STATUS,
  buildUsageSnapshot,
  deriveDeliveryMetrics,
  emptyTokenBuckets,
  normalizeTokenUsage,
  snapshotSessionUsage,
  sumTokenUsages,
} from '../src/usage.js';

const MAX = Number.MAX_SAFE_INTEGER;

/** A valid tokenUsage projection view with distinct buckets. */
function usage({
  uncachedInputTokens = 10,
  cacheReadTokens = 20,
  cacheWriteTokens = 30,
  outputTokens = 40,
} = {}) {
  return { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
}

/** A Session shape as delivered through `summary.projectionValues`. */
function session(id, tokenUsage) {
  return { id, projectionValues: { tokenUsage } };
}

test('exports a stable bucket order and wire-field mapping', () => {
  assert.deepEqual(TOKEN_BUCKET_KEYS, ['uncachedInput', 'cacheRead', 'cacheWrite', 'output']);
  assert.deepEqual(TOKEN_SOURCE_FIELDS, {
    uncachedInput: 'uncachedInputTokens',
    cacheRead: 'cacheReadTokens',
    cacheWrite: 'cacheWriteTokens',
    output: 'outputTokens',
  });
  assert.ok(Object.isFrozen(TOKEN_BUCKET_KEYS));
  assert.ok(Object.isFrozen(TOKEN_SOURCE_FIELDS));
  assert.deepEqual(USAGE_STATUS, { OK: 'ok', NOT_RUN: 'not_run' });
});

test('emptyTokenBuckets returns a fresh exact zero record', () => {
  const first = emptyTokenBuckets();
  const second = emptyTokenBuckets();
  assert.deepEqual(first, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.notEqual(first, second, 'each call must return a new object');
  first.uncachedInput = 99;
  assert.equal(second.uncachedInput, 0);
});

test('normalizeTokenUsage keeps the four buckets separate and sums them', () => {
  const result = normalizeTokenUsage(usage());
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.buckets, {
    uncachedInput: 10,
    cacheRead: 20,
    cacheWrite: 30,
    output: 40,
  });
  assert.equal(result.total, 100);
  assert.equal(result.reason, null);
});

test('normalizeTokenUsage reports not_run for missing or malformed projections', () => {
  for (const missing of [undefined, null]) {
    const result = normalizeTokenUsage(missing);
    assert.equal(result.status, 'not_run');
    assert.equal(result.buckets, null);
    assert.equal(result.total, null);
    assert.match(result.reason, /unavailable/);
  }

  for (const malformed of [42, 'usage', [], true]) {
    const result = normalizeTokenUsage(malformed);
    assert.equal(result.status, 'not_run');
    assert.equal(result.buckets, null);
    assert.equal(result.total, null);
    assert.match(result.reason, /not an object/);
  }
});

test('normalizeTokenUsage rejects partial projections instead of defaulting to zero', () => {
  const partial = { uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3 };
  const result = normalizeTokenUsage(partial);
  assert.equal(result.status, 'not_run');
  assert.equal(result.buckets, null, 'must not fill the missing output bucket with 0');
  assert.equal(result.total, null);
  assert.match(result.reason, /outputTokens/);
});

test('normalizeTokenUsage rejects non-finite, negative, fractional and string values', () => {
  const invalid = [
    ['uncachedInputTokens', Number.NaN],
    ['uncachedInputTokens', Number.POSITIVE_INFINITY],
    ['cacheReadTokens', -1],
    ['cacheWriteTokens', 1.5],
    ['outputTokens', '40'],
    ['outputTokens', undefined],
    ['cacheReadTokens', null],
  ];

  for (const [field, value] of invalid) {
    const projection = usage();
    projection[field] = value;
    const result = normalizeTokenUsage(projection);
    assert.equal(result.status, 'not_run', `${field}=${String(value)} must be rejected`);
    assert.equal(result.buckets, null);
    assert.equal(result.total, null);
    assert.match(result.reason, new RegExp(field));
  }
});

test('normalizeTokenUsage accepts exact zeros and rejects total overflow', () => {
  const zero = normalizeTokenUsage(usage({
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  }));
  assert.equal(zero.status, 'ok');
  assert.equal(zero.total, 0);

  const overflow = normalizeTokenUsage({
    uncachedInputTokens: MAX,
    cacheReadTokens: 1,
    cacheWriteTokens: 0,
    outputTokens: 0,
  });
  assert.equal(overflow.status, 'not_run');
  assert.equal(overflow.buckets, null);
  assert.equal(overflow.total, null);
  assert.match(overflow.reason, /MAX_SAFE_INTEGER/);
});

test('sumTokenUsages treats an empty list as an exact zero total', () => {
  const result = sumTokenUsages([]);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.equal(result.total, 0);
  assert.equal(result.reason, null);
});

test('sumTokenUsages sums multiple projections bucket by bucket', () => {
  const result = sumTokenUsages([
    usage({ uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 }),
    usage({ uncachedInputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 7, outputTokens: 8 }),
  ]);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.buckets, {
    uncachedInput: 6,
    cacheRead: 8,
    cacheWrite: 10,
    output: 12,
  });
  assert.equal(result.total, 36);
});

test('sumTokenUsages refuses a partial sum when any member is not_run', () => {
  const result = sumTokenUsages([usage(), null, usage()]);
  assert.equal(result.status, 'not_run');
  assert.equal(result.buckets, null, 'must not return the sum of the healthy members');
  assert.equal(result.total, null);
  assert.match(result.reason, /projection\[1\]/);
});

test('sumTokenUsages refuses overflow across members', () => {
  const result = sumTokenUsages([
    usage({ uncachedInputTokens: MAX, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }),
    usage({ uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }),
  ]);
  assert.equal(result.status, 'not_run');
  assert.equal(result.buckets, null);
  assert.match(result.reason, /MAX_SAFE_INTEGER/);
});

test('sumTokenUsages rejects a non-array argument', () => {
  assert.throws(() => sumTokenUsages(usage()), TypeError);
});

test('snapshotSessionUsage reads projectionValues, values, projections and flat fields', () => {
  const viaProjectionValues = snapshotSessionUsage({ id: 'a', projectionValues: { tokenUsage: usage() } });
  const viaValues = snapshotSessionUsage({ id: 'b', values: { tokenUsage: usage() } });
  const viaProjections = snapshotSessionUsage({ id: 'c', projections: { tokenUsage: usage() } });
  const flat = snapshotSessionUsage({ id: 'd', tokenUsage: usage() });

  for (const snapshot of [viaProjectionValues, viaValues, viaProjections, flat]) {
    assert.equal(snapshot.status, 'ok');
    assert.deepEqual(snapshot.buckets, {
      uncachedInput: 10,
      cacheRead: 20,
      cacheWrite: 30,
      output: 40,
    });
    assert.equal(snapshot.total, 100);
  }
});

test('snapshotSessionUsage marks a missing tokenUsage projection not_run without estimating', () => {
  const snapshot = snapshotSessionUsage({ id: 'worker-1', projectionValues: {} });
  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.buckets, null);
  assert.equal(snapshot.total, null);
  assert.match(snapshot.reason, /unavailable/);
  assert.equal(snapshot.id, 'worker-1');
});

test('snapshotSessionUsage defaults to worker and validates the role', () => {
  assert.equal(snapshotSessionUsage({ id: 'w', tokenUsage: usage() }).role, 'worker');
  assert.equal(snapshotSessionUsage({ id: 'r', tokenUsage: usage() }, 'root').role, 'root');
  assert.throws(() => snapshotSessionUsage({}, 'orchestrator'), TypeError);
});

test('snapshotSessionUsage falls back to sessionId and otherwise reports null', () => {
  assert.equal(snapshotSessionUsage({ sessionId: 's-1', tokenUsage: usage() }).id, 's-1');
  assert.equal(snapshotSessionUsage({ tokenUsage: usage() }).id, null);
});

test('snapshotSessionUsage carries timing without letting it change token status', () => {
  const snapshot = snapshotSessionUsage({
    id: 'w',
    projectionValues: {
      tokenUsage: usage(),
      subagentTiming: { settledMs: 1200, active: { since: 10, through: 20 }, lastTurnCompleted: true },
    },
  });

  assert.equal(snapshot.status, 'ok');
  assert.deepEqual(snapshot.timing, {
    settledMs: 1200,
    active: { since: 10, through: 20 },
    lastTurnCompleted: true,
  });
});

test('snapshotSessionUsage normalizes malformed timing and model-selection fields', () => {
  const session = {
    id: 'w',
    tokenUsage: usage(),
    subagentTiming: { settledMs: Number.NaN, active: { since: 1 }, lastTurnCompleted: 'yes' },
    modelSelection: {
      lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      next: { provider: 'p', model: 'm', reasoningEffort: 42 },
    },
  };

  const snapshot = snapshotSessionUsage(session);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.timing, null, 'no usable timing field should yield null');
  assert.deepEqual(snapshot.modelSelection, {
    lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    next: { provider: 'p', model: 'm' },
  });
});

test('snapshotSessionUsage summarizes a subagent catalog without inventing entries', () => {
  const snapshot = snapshotSessionUsage({
    id: 'root',
    tokenUsage: usage(),
    values: {
      subagentCatalog: [
        { id: 'a', mode: 'one-shot' },
        { id: 'b', mode: 'continuable' },
        { id: 'a', mode: 'continuable' },
        { id: 'c', mode: 'unknown' },
        null,
        {},
      ],
    },
  });

  assert.equal(snapshot.status, 'ok');
  assert.deepEqual(snapshot.catalog, {
    entryCount: 6,
    childSessionIds: ['a', 'b', 'c'],
  });
});

test('buildUsageSnapshot with no input reports not_run and never invents a root', () => {
  const snapshot = buildUsageSnapshot();

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.root, null);
  assert.deepEqual(snapshot.workers, []);
  assert.equal(snapshot.totals.root.status, 'not_run');
  assert.equal(snapshot.totals.root.buckets, null);
  assert.equal(snapshot.totals.workers.status, 'ok');
  assert.deepEqual(snapshot.totals.workers.buckets, {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  });
  assert.equal(snapshot.totals.workers.agentCount, 0);
  assert.equal(snapshot.totals.system.status, 'not_run');
  assert.equal(snapshot.totals.system.buckets, null);
  assert.equal(snapshot.metrics.status, 'not_run');
  assert.equal(snapshot.metrics.acceptedDeliveries, null);
  assert.equal(snapshot.metrics.redispatchRate, null);
  assert.equal(snapshot.scenario, null);
  assert.equal(snapshot.wave, null);
  assert.equal(snapshot.capturedAt, null);
});

test('buildUsageSnapshot aggregates root plus multiple workers and totals the system', () => {
  const snapshot = buildUsageSnapshot({
    scenario: 'A',
    wave: 2,
    capturedAt: '2026-12-01T00:00:00.000Z',
    root: session('root', usage()),
    workers: [
      session('w1', usage({ uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 })),
      session('w2', usage({ uncachedInputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 7, outputTokens: 8 })),
    ],
    acceptedDeliveries: 4,
    redispatches: 1,
  });

  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.root.id, 'root');
  assert.equal(snapshot.root.role, 'root');
  assert.equal(snapshot.workers.length, 2);
  assert.deepEqual(snapshot.workers.map((worker) => worker.id), ['w1', 'w2']);

  assert.deepEqual(snapshot.totals.root.buckets, {
    uncachedInput: 10,
    cacheRead: 20,
    cacheWrite: 30,
    output: 40,
  });
  assert.equal(snapshot.totals.root.total, 100);
  assert.equal(snapshot.totals.root.agentCount, 1);

  assert.deepEqual(snapshot.totals.workers.buckets, {
    uncachedInput: 6,
    cacheRead: 8,
    cacheWrite: 10,
    output: 12,
  });
  assert.equal(snapshot.totals.workers.total, 36);
  assert.equal(snapshot.totals.workers.agentCount, 2);

  assert.deepEqual(snapshot.totals.system.buckets, {
    uncachedInput: 16,
    cacheRead: 28,
    cacheWrite: 40,
    output: 52,
  });
  assert.equal(snapshot.totals.system.total, 136);
  assert.equal(snapshot.totals.system.agentCount, 3);

  assert.equal(snapshot.scenario, 'A');
  assert.equal(snapshot.wave, 2);
  assert.equal(snapshot.capturedAt, '2026-12-01T00:00:00.000Z');
});

test('buildUsageSnapshot keeps four buckets distinct through aggregation', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage({
      uncachedInputTokens: 1,
      cacheReadTokens: 10,
      cacheWriteTokens: 100,
      outputTokens: 1000,
    })),
    workers: [session('w', usage({
      uncachedInputTokens: 2,
      cacheReadTokens: 20,
      cacheWriteTokens: 200,
      outputTokens: 2000,
    }))],
  });

  assert.deepEqual(snapshot.totals.workers.buckets, {
    uncachedInput: 2,
    cacheRead: 20,
    cacheWrite: 200,
    output: 2000,
  });
  assert.deepEqual(snapshot.totals.system.buckets, {
    uncachedInput: 3,
    cacheRead: 30,
    cacheWrite: 300,
    output: 3000,
  });
  assert.equal(snapshot.totals.system.total, 3333);
});

test('buildUsageSnapshot makes the system total not_run when one worker lacks a projection', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage()),
    workers: [
      session('w1', usage()),
      { id: 'w2', projectionValues: {} },
    ],
  });

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.totals.root.status, 'ok');
  assert.equal(snapshot.totals.workers.status, 'not_run');
  assert.equal(snapshot.totals.workers.buckets, null, 'must not report only the healthy workers');
  assert.equal(snapshot.totals.system.status, 'not_run');
  assert.equal(snapshot.totals.system.buckets, null);
  assert.match(snapshot.totals.workers.reason, /w2/);
});

test('buildUsageSnapshot keeps root figures when only a worker fails, and root metrics stay usable', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage()),
    workers: [{ id: 'w', projectionValues: {} }],
    acceptedDeliveries: 2,
    redispatches: 0,
  });

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.totals.root.status, 'ok');
  assert.equal(snapshot.totals.root.total, 100);
  assert.equal(snapshot.metrics.status, 'ok');
  assert.equal(snapshot.metrics.rootTokensPerAcceptedDelivery, 50);
});

test('buildUsageSnapshot reports root not_run when the root projection is missing', () => {
  const snapshot = buildUsageSnapshot({
    root: { id: 'root', projectionValues: {} },
    workers: [session('w', usage())],
    acceptedDeliveries: 1,
  });

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.totals.root.status, 'not_run');
  assert.equal(snapshot.totals.workers.status, 'ok');
  assert.equal(snapshot.totals.system.status, 'not_run');
  assert.equal(snapshot.metrics.status, 'not_run');
  assert.equal(snapshot.metrics.rootTokensPerAcceptedDelivery, null);
  assert.equal(snapshot.metrics.rootNonCachedTokensPerAcceptedDelivery, null);
});

test('buildUsageSnapshot surfaces overflow as not_run instead of an approximate total', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage({
      uncachedInputTokens: MAX,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    })),
    workers: [session('w', usage({
      uncachedInputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    }))],
  });

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.totals.system.status, 'not_run');
  assert.equal(snapshot.totals.system.total, null);
  assert.match(snapshot.totals.system.reason, /MAX_SAFE_INTEGER/);
});

test('buildUsageSnapshot derives the PLAN §7 delivery figures from explicit counts', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage({
      uncachedInputTokens: 10,
      cacheReadTokens: 20,
      cacheWriteTokens: 30,
      outputTokens: 40,
    })),
    acceptedDeliveries: 4,
    redispatches: 1,
    workerFailures: 2,
    rootRequests: 8,
    rootRawToolResultReads: 2,
  });

  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.metrics.status, 'ok');
  assert.equal(snapshot.metrics.acceptedDeliveries, 4);
  assert.equal(snapshot.metrics.redispatches, 1);
  assert.equal(snapshot.metrics.workerFailures, 2);
  assert.equal(snapshot.metrics.rootRequests, 8);
  assert.equal(snapshot.metrics.rootRawToolResultReads, 2);
  assert.equal(snapshot.metrics.redispatchRate, 0.25);
  assert.equal(snapshot.metrics.rootTokensPerAcceptedDelivery, 25);
  assert.equal(snapshot.metrics.rootNonCachedTokensPerAcceptedDelivery, 12.5);
  assert.equal(snapshot.metrics.rootRequestsPerAcceptedDelivery, 2);
  assert.equal(snapshot.metrics.rootRawToolResultReadsPerAcceptedDelivery, 0.5);
  assert.deepEqual(snapshot.metrics.notRun, []);
});

test('buildUsageSnapshot does not invent an accepted-delivery count', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage()),
    redispatches: 3,
  });

  assert.equal(snapshot.status, 'not_run');
  assert.equal(snapshot.metrics.acceptedDeliveries, null);
  assert.equal(snapshot.metrics.redispatchRate, null);
  assert.equal(snapshot.metrics.rootTokensPerAcceptedDelivery, null);
  assert.equal(snapshot.metrics.rootNonCachedTokensPerAcceptedDelivery, null);
  assert.deepEqual(snapshot.metrics.notRun, [
    'redispatchRate',
    'rootTokensPerAcceptedDelivery',
    'rootNonCachedTokensPerAcceptedDelivery',
    'rootRequestsPerAcceptedDelivery',
    'rootRawToolResultReadsPerAcceptedDelivery',
  ]);
});

test('buildUsageSnapshot never divides by zero accepted deliveries', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage()),
    acceptedDeliveries: 0,
    redispatches: 1,
  });

  assert.equal(snapshot.metrics.status, 'not_run');
  assert.equal(snapshot.metrics.redispatchRate, null);
  assert.equal(snapshot.metrics.rootTokensPerAcceptedDelivery, null);
  assert.ok(!Number.isFinite(snapshot.metrics.rootTokensPerAcceptedDelivery));
  assert.equal(snapshot.metrics.acceptedDeliveries, 0);
});

test('buildUsageSnapshot passes labels through and never generates them', () => {
  const labelled = buildUsageSnapshot({
    root: session('root', usage()),
    scenario: 'B',
    wave: 'wave-1',
    capturedAt: 't0',
  });
  assert.equal(labelled.scenario, 'B');
  assert.equal(labelled.wave, 'wave-1');
  assert.equal(labelled.capturedAt, 't0');

  const unlabelled = buildUsageSnapshot({ root: session('root', usage()) });
  assert.equal(unlabelled.scenario, null);
  assert.equal(unlabelled.wave, null);
  assert.equal(unlabelled.capturedAt, null);
});

test('buildUsageSnapshot is pure and does not mutate its input', () => {
  const rootUsage = usage();
  const input = {
    root: { id: 'root', tokenUsage: rootUsage },
    workers: [{ id: 'w', tokenUsage: usage() }],
    acceptedDeliveries: 1,
  };
  const before = structuredClone(input);

  const first = buildUsageSnapshot(input);
  const second = buildUsageSnapshot(input);

  assert.deepEqual(input, before);
  assert.deepEqual(first, second);
});

test('buildUsageSnapshot has no per-task or tasks field (no automatic attribution)', () => {
  const snapshot = buildUsageSnapshot({
    root: session('root', usage()),
    workers: [session('w', usage())],
    acceptedDeliveries: 1,
  });

  assert.equal(Object.hasOwn(snapshot, 'tasks'), false);
  assert.equal(Object.hasOwn(snapshot.metrics, 'perTask'), false);
  assert.equal(Object.hasOwn(snapshot.metrics, 'perTaskTokens'), false);
});

test('deriveDeliveryMetrics composes the required figures and names unavailable ones', () => {
  const metrics = deriveDeliveryMetrics({
    rootTokens: {
      status: 'ok',
      buckets: { uncachedInput: 30, cacheRead: 60, cacheWrite: 90, output: 20 },
      total: 200,
    },
    acceptedDeliveries: 2,
    redispatches: 1,
    workerFailures: 0,
    rootRequests: 4,
    rootRawToolResultReads: 6,
  });

  assert.equal(metrics.status, 'ok');
  assert.equal(metrics.redispatchRate, 0.5);
  assert.equal(metrics.rootTokensPerAcceptedDelivery, 100);
  assert.equal(metrics.rootNonCachedTokensPerAcceptedDelivery, 25);
  assert.equal(metrics.rootRequestsPerAcceptedDelivery, 2);
  assert.equal(metrics.rootRawToolResultReadsPerAcceptedDelivery, 3);
  assert.deepEqual(metrics.notRun, []);
});

test('deriveDeliveryMetrics defaults absent counts to null rather than zero or one', () => {
  const metrics = deriveDeliveryMetrics({});
  assert.equal(metrics.status, 'not_run');
  assert.equal(metrics.acceptedDeliveries, null);
  assert.equal(metrics.redispatches, null);
  assert.equal(metrics.workerFailures, null);
  assert.equal(metrics.rootRequests, null);
  assert.equal(metrics.rootRawToolResultReads, null);
  assert.equal(metrics.redispatchRate, null);
  assert.equal(metrics.rootTokensPerAcceptedDelivery, null);
  assert.equal(metrics.rootNonCachedTokensPerAcceptedDelivery, null);
});

test('deriveDeliveryMetrics rejects invalid counts', () => {
  const metrics = deriveDeliveryMetrics({
    rootTokens: { status: 'ok', buckets: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, total: 0 },
    acceptedDeliveries: -2,
    redispatches: Number.NaN,
    rootRequests: 1.5,
  });

  assert.equal(metrics.status, 'not_run');
  assert.equal(metrics.acceptedDeliveries, null);
  assert.equal(metrics.redispatches, null);
  assert.equal(metrics.rootRequests, null);
});

test('deriveDeliveryMetrics rejects a not_run root token aggregate', () => {
  const metrics = deriveDeliveryMetrics({
    rootTokens: { status: 'not_run', buckets: null, total: null },
    acceptedDeliveries: 3,
    redispatches: 1,
  });

  assert.equal(metrics.status, 'not_run');
  assert.equal(metrics.redispatchRate, 1 / 3);
  assert.equal(metrics.rootTokensPerAcceptedDelivery, null);
  assert.equal(metrics.rootNonCachedTokensPerAcceptedDelivery, null);
  assert.deepEqual(metrics.notRun, [
    'rootTokensPerAcceptedDelivery',
    'rootNonCachedTokensPerAcceptedDelivery',
    'rootRequestsPerAcceptedDelivery',
    'rootRawToolResultReadsPerAcceptedDelivery',
  ]);
});

test('deriveDeliveryMetrics rejects an ok-marked root aggregate with no usable buckets', () => {
  const metrics = deriveDeliveryMetrics({
    rootTokens: { status: 'ok', buckets: null, total: 100 },
    acceptedDeliveries: 2,
    redispatches: 0,
  });

  assert.equal(metrics.status, 'not_run');
  assert.equal(metrics.rootTokensPerAcceptedDelivery, null);
  assert.equal(metrics.rootNonCachedTokensPerAcceptedDelivery, null);
});

test('deriveDeliveryMetrics requires an object input', () => {
  assert.throws(() => deriveDeliveryMetrics(null), TypeError);
  assert.throws(() => deriveDeliveryMetrics([]), TypeError);
});
