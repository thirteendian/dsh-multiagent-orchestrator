/**
 * Usage evidence contract tests:
 * - the collector follows active view -> root -> subagentCatalog -> workers,
 *   fails explicitly instead of guessing, and never returns a partial result;
 * - snapshot payloads carry explicit labels and counts, and refuse to invent
 *   `acceptedDeliveries`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildSnapshotPayload,
  extractSnapshots,
  parseCountInput,
  validateSnapshotInput,
} from '../src/client/model.js'
import { collectSessionUsage, createSessionUsageCollector, MAX_PARENT_DEPTH } from '../src/client/session-usage.js'

function makeSessions({ byId, projectionsBySession = {}, phase = 'ready', refreshError, projectionErrors = {} } = {}) {
  const state = { byId, projectionsBySession, phase }
  const projectionCalls = []
  let refreshCalls = 0
  return {
    projectionCalls,
    get refreshCalls() {
      return refreshCalls
    },
    async refresh() {
      refreshCalls += 1
      if (refreshError) throw new Error(refreshError)
    },
    async refreshProjections(id) {
      projectionCalls.push(id)
      if (projectionErrors[id]) throw new Error(projectionErrors[id])
    },
    list: {
      getSnapshot() {
        return {
          ids: Object.keys(state.byId),
          byId: state.byId,
          phase: state.phase,
          projectionsBySession: state.projectionsBySession,
        }
      },
    },
  }
}

function readyRoot(catalog) {
  return { state: 'ready', values: { subagentCatalog: catalog } }
}

test('collector resolves the single active view up to root and keeps non-ready workers as not_run', async () => {
  const sessions = makeSessions({
    byId: {
      root: { id: 'root', retainedBy: { mainView: 0 } },
      active: { id: 'active', parentId: 'root', origin: 'subagent', retainedBy: { mainView: 1 } },
    },
    projectionsBySession: {
      root: readyRoot([
        { id: 'w1', mode: 'one-shot' },
        { id: 'external', mode: 'external' },
        { id: 'w2', mode: 'continuable' },
      ]),
      w1: {
        state: 'ready',
        values: {
          tokenUsage: {
            uncachedInputTokens: 1,
            cacheReadTokens: 2,
            cacheWriteTokens: 3,
            outputTokens: 4,
          },
        },
      },
      w2: { state: 'idle', values: {} },
    },
  })

  const result = await collectSessionUsage(sessions)
  assert.equal(sessions.refreshCalls, 1)
  assert.deepEqual(sessions.projectionCalls, ['root', 'w1', 'w2'])
  assert.equal(result.root.id, 'root')
  assert.deepEqual(result.workers.map((worker) => worker.id), ['w1', 'w2'])
  assert.equal(result.workers[0].projections.tokenUsage.outputTokens, 4)
  assert.deepEqual(result.workers[1], { id: 'w2' })
})

test('collector refuses zero or multiple active root rows', async () => {
  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 0 } } },
          projectionsBySession: { a: readyRoot([]) },
        }),
      ),
    /没有找到活动根 Session.*0 行/,
  )

  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: {
            a: { id: 'a', retainedBy: { mainView: 1 } },
            b: { id: 'b', retainedBy: { mainView: 2 } },
          },
          projectionsBySession: { a: readyRoot([]) },
        }),
      ),
    /活动根 Session 不唯一.*a, b/,
  )
})

test('collector requires a ready catalog phase and a ready root projection', async () => {
  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: { a: readyRoot([]) },
          phase: 'pending',
        }),
      ),
    /phase=pending/,
  )

  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: { a: { state: 'migration-required', values: {} } },
        }),
      ),
    /状态为 migration-required/,
  )

  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: {},
        }),
      ),
    /没有 projection 快照/,
  )
})

test('collector treats a missing subagentCatalog key as an error, never as zero children', async () => {
  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: { a: { state: 'ready', values: {} } },
        }),
      ),
    /缺少 subagentCatalog 键/,
  )
})

test('collector rejects cycles and refuses to refresh a failing worker silently', async () => {
  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: {
            a: { id: 'a', parentId: 'b', origin: 'subagent', retainedBy: { mainView: 1 } },
            b: { id: 'b', parentId: 'a', origin: 'subagent' },
          },
          projectionsBySession: { a: readyRoot([]) },
        }),
      ),
    /存在环/,
  )

  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: { a: readyRoot([{ id: 'w1', mode: 'one-shot' }]) },
          projectionErrors: { w1: 'network down' },
        }),
      ),
    /Worker Session w1 的 projections 读取失败：network down/,
  )
})

test('collector bounds the parent walk and propagates refresh failures', async () => {
  const byId = {}
  for (let index = 0; index <= MAX_PARENT_DEPTH + 1; index += 1) {
    byId[`s${index}`] = {
      id: `s${index}`,
      ...(index > 0 ? { parentId: `s${index - 1}`, origin: 'subagent' } : {}),
      retainedBy: index === MAX_PARENT_DEPTH + 1 ? { mainView: 1 } : {},
    }
  }
  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId,
          projectionsBySession: { s0: readyRoot([]) },
        }),
      ),
    /超过 64 层/,
  )

  await assert.rejects(
    () =>
      collectSessionUsage(
        makeSessions({
          byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
          projectionsBySession: { a: readyRoot([]) },
          refreshError: 'offline',
        }),
      ),
    /Session 列表刷新失败：offline/,
  )
})

test('collector factory exposes only collect and validates the service shape', async () => {
  await assert.rejects(() => createSessionUsageCollector(undefined).collect(), /sessions 服务不可用/)
  const sessions = makeSessions({
    byId: { a: { id: 'a', retainedBy: { mainView: 1 } } },
    projectionsBySession: { a: readyRoot([]) },
  })
  const collector = createSessionUsageCollector(sessions)
  assert.deepEqual(Object.keys(collector), ['collect'])
  assert.deepEqual(await collector.collect(), { root: { id: 'a', projections: { subagentCatalog: [] } }, workers: [] })
})

test('snapshot payload carries labels, explicit counts, root and workers', () => {
  const payload = buildSnapshotPayload({
    phase: 'end',
    arm: 'A2',
    fixture: 'fx-1',
    scenario: 'S1',
    replicate: '2',
    wave: 'w3',
    acceptedDeliveries: '4',
    redispatches: '1',
    workerFailures: '0',
    rootRequests: '9',
    rootRawToolResultReads: '2',
    root: { id: 'root', projections: { subagentCatalog: [] } },
    workers: [{ id: 'w1' }],
    clientRequestId: 'cid',
  })

  assert.deepEqual(payload, {
    action: 'snapshot',
    phase: 'end',
    clientRequestId: 'cid',
    arm: 'A2',
    fixture: 'fx-1',
    scenario: 'S1',
    wave: 'w3',
    replicate: 2,
    counts: {
      acceptedDeliveries: 4,
      redispatches: 1,
      workerFailures: 0,
      rootRequests: 9,
      rootRawToolResultReads: 2,
    },
    acceptedDeliveries: 4,
    root: { id: 'root', projections: { subagentCatalog: [] } },
    workers: [{ id: 'w1' }],
  })
})

test('missing acceptedDeliveries blocks validation and is never invented', () => {
  const validation = validateSnapshotInput({ acceptedDeliveries: '' })
  assert.equal(validation.errors.length, 1)
  assert.match(validation.errors[0], /必须填写 acceptedDeliveries/)
  assert.deepEqual(validation.counts, {})

  const payload = buildSnapshotPayload({ phase: 'start', clientRequestId: 'cid' })
  assert.equal(payload.acceptedDeliveries, undefined)
  assert.deepEqual(payload.counts, {})
  assert.equal(payload.replicate, null)
})

test('counts are explicit non-negative safe integers and blanks stay unprovided', () => {
  assert.deepEqual(parseCountInput(''), { provided: false, value: null, error: null })
  assert.deepEqual(parseCountInput('0'), { provided: true, value: 0, error: null })
  assert.equal(parseCountInput('-1').error, '必须是非负整数')
  assert.equal(parseCountInput('1.5').error, '必须是非负整数')
  assert.equal(parseCountInput('abc').error, '必须是非负整数')

  const zero = buildSnapshotPayload({ phase: 'start', acceptedDeliveries: 0, clientRequestId: 'cid' })
  assert.equal(zero.acceptedDeliveries, 0)
  assert.deepEqual(zero.counts, { acceptedDeliveries: 0 })

  const validation = validateSnapshotInput({
    acceptedDeliveries: '2',
    redispatches: '',
    workerFailures: 'x',
    rootRequests: '3',
  })
  assert.deepEqual(validation.counts, { acceptedDeliveries: 2, rootRequests: 3 })
  assert.match(validation.errors[0], /workerFailures 必须是非负整数/)
})

test('snapshot rows expose arm, fixture, replicate, acceptedDeliveries and root four-bucket totals', () => {
  const rows = extractSnapshots({
    snapshots: [
      {
      id: 's1',
      arm: 'B',
      fixture: 'fx-9',
      replicate: 3,
      scenario: 'S2',
      wave: 'w1',
      counts: { acceptedDeliveries: 2 },
      totals: {
        root: {
          tokenUsage: {
            uncachedInputTokens: 10,
            cacheReadTokens: 20,
            cacheWriteTokens: 30,
            outputTokens: 40,
          },
        },
      },
      },
    ],
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0].arm, 'B')
  assert.equal(rows[0].fixture, 'fx-9')
  assert.equal(rows[0].replicate, 3)
  assert.equal(rows[0].acceptedDeliveries, 2)
  assert.equal(rows[0].total, 100)
})
