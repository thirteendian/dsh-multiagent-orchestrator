import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import {
  DEFAULT_PLAN_TTL_MS,
  SETUP_ERROR_CODES as E,
  SETUP_NAMESPACES,
  createSetupService,
  parseRoute,
  parseSetupInput,
} from '../src/setup-service.js'

const ROOT = SETUP_NAMESPACES.ROOT
const SUB = SETUP_NAMESPACES.SUBAGENT
const WORKER = SETUP_NAMESPACES.WORKER

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

class FakeSettingsConflict extends Error {
  constructor(expected, actual) {
    super('settings changed since it was read')
    this.name = 'SettingsConflictError'
    this.code = 'SETTINGS_CONFLICT'
    this.expected = expected
    this.actual = actual
  }
}

/**
 * A small in-memory implementation of the real DSH settings semantics used by
 * the setup service: explicit user layer, inherited layer, effective value,
 * revisions and `mutate` unset falling back to an inherited scalar value.
 */
function createFakeHost(options = {}) {
  const base = {
    root: { provider: 'openai', model: 'gpt-4.1' },
    sub: { enabled: false, allowedModels: [] },
    worker: {},
    ...(options.base ?? {}),
  }
  const raw = {
    root: clone(options.rootUser ?? {}),
    sub: clone(options.subUser ?? {}),
    worker: clone(options.workerUser ?? {}),
  }
  const state = {
    clock: 1_000,
    revisions: { root: 0, sub: 0, worker: 0 },
    calls: [],
    edits: [],
    failOn: null,
    failEdit: false,
    beforeWrite: null,
    suppressWorkerWrite: false,
    resolveCalls: [],
    selectionMode: options.selectionMode ?? 'follow',
    initialSelection: clone(options.initialSelection ?? { provider: 'openai', model: 'gpt-4.1' }),
  }

  function keyOf(ns) {
    if (ns === ROOT) return 'root'
    if (ns === WORKER) return 'worker'
    return 'sub'
  }

  function effective(ns) {
    const key = keyOf(ns)
    if (key === 'root') return { ...base.root, ...raw.root }
    if (key === 'worker') {
      const merged = { ...base.worker, ...raw.worker }
      return merged.defaultWorkerReasoningEffort === undefined
        ? {}
        : { defaultWorkerReasoningEffort: merged.defaultWorkerReasoningEffort }
    }
    const merged = { ...base.sub, ...raw.sub }
    return {
      enabled: merged.enabled === true,
      allowedModels: Array.isArray(merged.allowedModels) ? clone(merged.allowedModels) : [],
    }
  }

  function descriptor(ns) {
    const key = keyOf(ns)
    return {
      ns,
      autoGenerate: false,
      schema: {},
      value: clone(effective(ns)),
      revision: state.revisions[key],
      base: clone(base[key]),
      user: clone(raw[key]),
      applies: 'live',
    }
  }

  function guard(ns, method, expected) {
    const key = keyOf(ns)
    if (expected !== undefined && expected !== state.revisions[key]) {
      throw new FakeSettingsConflict(expected, state.revisions[key])
    }
    if (state.failOn !== null && state.failOn.ns === ns && (!state.failOn.method || state.failOn.method === method)) {
      const failure = state.failOn
      state.failOn = null
      throw new Error(failure.message ?? `injected ${method} failure for ${ns}`)
    }
  }

  const settings = {
    describe() {
      const descriptors = [descriptor(ROOT), descriptor(SUB), descriptor(WORKER)]
      return options.omitWorker === true
        ? descriptors.filter((descriptor) => descriptor.ns !== WORKER)
        : descriptors
    },
    async update(ns, patch, expected) {
      const key = keyOf(ns)
      if (typeof state.beforeWrite === 'function') state.beforeWrite({ ns, method: 'update', expected })
      guard(ns, 'update', expected)
      if (!(ns === WORKER && state.suppressWorkerWrite)) raw[key] = { ...raw[key], ...clone(patch) }
      state.revisions[key] += 1
      state.calls.push({ method: 'update', ns, patch: clone(patch), expected })
    },
    async mutate(ns, ops, expected) {
      const key = keyOf(ns)
      if (typeof state.beforeWrite === 'function') state.beforeWrite({ ns, method: 'mutate', expected })
      guard(ns, 'mutate', expected)
      for (const op of ops) {
        const field = op.path[0]
        if (op.op === 'set') {
          raw[key][field] = clone(op.value)
          continue
        }
        const inherited = base[key][field]
        if (inherited !== undefined && !Array.isArray(inherited)) raw[key][field] = clone(inherited)
        else delete raw[key][field]
      }
      state.revisions[key] += 1
      state.calls.push({ method: 'mutate', ns, ops: clone(ops), expected })
    },
    async replace(ns, section, expected) {
      const key = keyOf(ns)
      guard(ns, 'replace', expected)
      raw[key] = clone(section)
      state.revisions[key] += 1
      state.calls.push({ method: 'replace', ns, section: clone(section), expected })
    },
    simulateExternalWrite(ns, patch) {
      const key = keyOf(ns)
      raw[key] = { ...raw[key], ...clone(patch) }
      state.revisions[key] += 1
    },
  }

  const configEditor = {
    entries() {
      return [
        { id: ROOT, options: { id: ROOT } },
        { id: SUB, options: { id: SUB } },
        { id: WORKER, options: { id: WORKER } },
      ]
    },
    async edit(entry, change) {
      const ns = entry?.options?.id ?? entry?.id
      const key = keyOf(ns)
      if (state.failEdit) throw new Error(`injected edit failure for ${ns}`)
      const inherited = clone(base[key])
      const next = change(clone(raw[key]), inherited)
      state.edits.push({ ns, next: clone(next), inherited })
      if (isDeepStrictEqual(next, inherited)) raw[key] = {}
      else raw[key] = clone(next)
      state.revisions[key] += 1
    },
  }

  const agentDefaultModel = {
    currentSelection() {
      if (state.selectionMode === 'stale') return clone(state.initialSelection)
      const value = effective(ROOT)
      return {
        provider: value.provider,
        model: value.model,
        ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
      }
    },
  }

  const knownModels = {
    openai: ['gpt-4.1', 'gpt-5'],
    anthropic: ['claude-sonnet-4'],
    slow: [],
  }
  const llm = {
    listProviders() {
      return [{ id: 'openai', name: 'OpenAI' }, { id: 'anthropic', name: 'Anthropic' }, { id: 'slow', name: 'Slow' }]
    },
    async listModels(provider) {
      if (provider === 'slow') throw new Error('catalog unavailable')
      const models = knownModels[provider]
      if (models === undefined) throw new Error(`unknown provider ${provider}`)
      return models.map((id) => ({ provider, id, name: id }))
    },
    async resolveCallConfig(route, signal) {
      state.resolveCalls.push(clone(route))
      if (route.provider === 'slow') {
        return await new Promise((resolve, reject) => {
          if (signal?.aborted) {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
            return
          }
          signal?.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      }
      const models = knownModels[route.provider]
      if (models === undefined) {
        const error = new Error(`unknown provider ${route.provider}`)
        error.code = 'NO_ADAPTER'
        throw error
      }
      if (!models.includes(route.model)) {
        const error = new Error(`unknown model ${route.provider}/${route.model}`)
        error.code = 'UNKNOWN_MODEL'
        throw error
      }
      if (route.reasoningEffort !== undefined && route.reasoningEffort !== 'high') {
        const error = new Error(`unsupported reasoningEffort ${route.reasoningEffort}`)
        error.code = 'UNSUPPORTED_REASONING_EFFORT'
        throw error
      }
      return { ...route }
    },
  }

  return {
    base,
    raw,
    state,
    settings,
    configEditor,
    agentDefaultModel,
    llm,
    agents: options.agents,
    sessions: options.sessions,
    now: () => state.clock,
    setNow(value) { state.clock = value },
    setSelectionMode(mode) { state.selectionMode = mode },
  }
}

function createService(host, overrides = {}) {
  return createSetupService({
    settings: host.settings,
    llm: host.llm,
    agentDefaultModel: host.agentDefaultModel,
    configEditor: host.configEditor,
    agents: host.agents,
    sessions: host.sessions,
    now: host.now,
    preflightTimeoutMs: 50,
    ...overrides,
  })
}

const SETUP_INPUT = Object.freeze({
  coordinatorRoute: 'anthropic/claude-sonnet-4',
  workerRoutes: ['openai/gpt-4.1'],
  routeLockEnabled: true,
})

function applyInput(preview, overrides = {}) {
  return {
    confirm: true,
    clientRequestId: 'req-1',
    planHash: preview.planHash,
    coordinatorRoute: preview.coordinatorRoute,
    workerRoutes: preview.workerRoutes,
    routeLockEnabled: preview.routeLockEnabled,
    ...(preview.defaultWorkerReasoningEffort === null
      ? {}
      : { defaultWorkerReasoningEffort: preview.defaultWorkerReasoningEffort }),
    ...overrides,
  }
}

function codeIs(code) {
  return (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`)
    return true
  }
}

test('parseRoute rejects malformed and duplicate routes', () => {
  assert.throws(() => parseRoute('only-provider'), codeIs(E.ROUTE_INVALID))
  assert.throws(() => parseRoute('a/b/c/d'), codeIs(E.ROUTE_INVALID))
  assert.throws(() => parseRoute('a/b/high', 'worker'), codeIs(E.ROUTE_INVALID))
  assert.deepEqual(parseRoute('openai/gpt-4.1/high'), {
    provider: 'openai',
    model: 'gpt-4.1',
    reasoningEffort: 'high',
  })
  assert.deepEqual(parseRoute({ provider: 'openai', model: 'gpt-4.1' }), {
    provider: 'openai',
    model: 'gpt-4.1',
  })
})

test('parseSetupInput requires workers when route lock is enabled', () => {
  assert.throws(
    () => parseSetupInput({ coordinatorRoute: 'openai/gpt-4.1' }),
    codeIs(E.WORKER_ROUTES_REQUIRED),
  )
  assert.throws(
    () => parseSetupInput({
      coordinatorRoute: 'openai/gpt-4.1',
      workerRoutes: ['openai/gpt-4.1', 'openai/gpt-4.1'],
    }),
    codeIs(E.ROUTE_DUPLICATE),
  )
  assert.deepEqual(
    parseSetupInput({ coordinatorRoute: 'openai/gpt-4.1', routeLockEnabled: false }),
    { coordinatorRoute: { provider: 'openai', model: 'gpt-4.1' }, workerRoutes: [], routeLockEnabled: false },
  )
})

test('preview is read-only and returns a hash with the before/after diff', async () => {
  const host = createFakeHost()
  const service = createService(host)

  const preview = await service.preview(SETUP_INPUT)

  assert.equal(preview.ok, true)
  assert.match(preview.planHash, /^[0-9a-f]{64}$/)
  assert.equal(preview.noOp, false)
  assert.equal(preview.requiresNewCoordinatorSession, true)
  assert.equal(preview.before.root.provider, 'openai')
  assert.equal(preview.after.root.provider, 'anthropic')
  assert.deepEqual(preview.after.sub.allowedModels, [{ provider: 'openai', model: 'gpt-4.1' }])
  assert.equal(host.state.calls.length, 0)
  assert.deepEqual(host.raw, { root: {}, sub: {}, worker: {} })
  assert.ok(preview.warnings.some((warning) => warning.includes('新的默认模型')))
})

test('apply writes allowedModels before enabled and then the coordinator route', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, true)
  assert.equal(result.status, 'applied')
  assert.equal(result.noOp, false)
  assert.equal(host.state.calls.length, 3)
  assert.deepEqual(host.state.calls.map((call) => [call.method, call.ns]), [
    ['update', SUB],
    ['update', SUB],
    ['mutate', ROOT],
  ])
  assert.deepEqual(host.state.calls[0].patch, {
    allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }],
  })
  assert.deepEqual(host.state.calls[1].patch, { enabled: true })
  assert.deepEqual(host.raw.root, { provider: 'anthropic', model: 'claude-sonnet-4' })
  assert.deepEqual(host.raw.sub, {
    allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }],
    enabled: true,
  })
  assert.equal(result.readback.settings.root.value.provider, 'anthropic')
  assert.deepEqual(result.readback.settings.subagent.value.allowedModels, [
    { provider: 'openai', model: 'gpt-4.1' },
  ])
  assert.equal(result.readback.agentDefaultModel.consistent, true)
})

test('an already-matching target is a no-op and creates no preference', async () => {
  const host = createFakeHost({
    base: {
      root: { provider: 'anthropic', model: 'claude-sonnet-4' },
      sub: { enabled: true, allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }] },
    },
  })
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  assert.equal(preview.noOp, true)
  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, true)
  assert.equal(result.status, 'no-op')
  assert.deepEqual(result.applied, [])
  assert.equal(host.state.calls.length, 0)
  assert.deepEqual(host.raw, { root: {}, sub: {}, worker: {} })
})

test('route preflight timeout writes nothing', async () => {
  const host = createFakeHost()
  const service = createService(host, { preflightTimeoutMs: 20 })

  await assert.rejects(
    service.preview({
      coordinatorRoute: 'slow/model',
      workerRoutes: [],
      routeLockEnabled: false,
    }),
    codeIs(E.ROUTE_PREFLIGHT_TIMEOUT),
  )
  assert.equal(host.state.calls.length, 0)
  assert.deepEqual(host.state.revisions, { root: 0, sub: 0, worker: 0 })
})

test('catalog rejects an unknown model before any write', async () => {
  const host = createFakeHost()
  const service = createService(host)

  await assert.rejects(
    service.preview({ coordinatorRoute: 'openai/does-not-exist', routeLockEnabled: false }),
    codeIs(E.ROUTE_UNKNOWN_MODEL),
  )
  assert.equal(host.state.calls.length, 0)
})

test('preview fails cleanly when a route cannot be resolved', async () => {
  const host = createFakeHost()
  const service = createService(host)

  await assert.rejects(
    service.preview({
      coordinatorRoute: 'openai/gpt-4.1/medium',
      workerRoutes: [],
      routeLockEnabled: false,
    }),
    codeIs(E.ROUTE_PREFLIGHT_FAILED),
  )
  assert.equal(host.state.calls.length, 0)
})

test('a concurrent settings write makes the old plan stale', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  host.settings.simulateExternalWrite(ROOT, { model: 'gpt-5' })

  await assert.rejects(service.apply(applyInput(preview)), codeIs(E.PLAN_STALE))
  assert.equal(host.state.calls.length, 0)
  assert.equal(host.raw.root.model, 'gpt-5')
})

test('a CAS conflict during the first write is reported without a partial success', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  let seen = null
  host.state.beforeWrite = (info) => {
    if (seen !== null || info.ns !== SUB) return
    seen = info
    host.settings.simulateExternalWrite(SUB, {
      allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }],
    })
  }

  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, E.SETTINGS_CONFLICT)
  assert.equal(result.error.details.expectedRevision, 0)
  assert.equal(result.error.details.actualRevision, 1)
  assert.deepEqual(result.applied, [])
  assert.equal(result.rollback.attempted, false)
  assert.equal(seen.expected, 0)
  assert.equal(host.state.calls.length, 0)
})

test('planHash must be known, match the request and be fresh', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  await assert.rejects(
    service.apply(applyInput(preview, { planHash: 'f'.repeat(64) })),
    codeIs(E.PLAN_UNKNOWN),
  )
  await assert.rejects(
    service.apply(applyInput(preview, { coordinatorRoute: 'openai/gpt-5' })),
    codeIs(E.PLAN_MISMATCH),
  )

  host.setNow(host.state.clock + DEFAULT_PLAN_TTL_MS + 1)
  await assert.rejects(service.apply(applyInput(preview)), codeIs(E.PLAN_EXPIRED))
  assert.equal(host.state.calls.length, 0)
})

test('apply refuses without explicit confirmation and identifiers', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  await assert.rejects(
    service.apply(applyInput(preview, { confirm: false })),
    codeIs(E.CONFIRM_REQUIRED),
  )
  await assert.rejects(
    service.apply(applyInput(preview, { clientRequestId: '' })),
    codeIs(E.CLIENT_REQUEST_ID_REQUIRED),
  )
  await assert.rejects(
    service.apply(applyInput(preview, { planHash: '' })),
    codeIs(E.PLAN_HASH_REQUIRED),
  )
})

test('clientRequestId is idempotent and conflict-safe', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)
  const input = applyInput(preview)

  const first = await service.apply(input)
  const writesAfterFirst = host.state.calls.length
  const second = await service.apply(input)

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.idempotent, true)
  assert.equal(host.state.calls.length, writesAfterFirst)
  await assert.rejects(
    service.apply({ ...input, planHash: 'e'.repeat(64) }),
    codeIs(E.IDEMPOTENCY_CONFLICT),
  )
})

test('a partial failure rolls back every already-applied namespace', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)
  host.state.failOn = { ns: ROOT, method: 'mutate', message: 'injected root failure' }

  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, false)
  assert.equal(result.status, 'rolled_back')
  assert.equal(result.error.code, E.INTERNAL_ERROR)
  assert.equal(result.rollback.attempted, true)
  assert.equal(result.rollback.gaps.length, 0)
  assert.deepEqual(result.rollback.restored.map((entry) => entry.ns), [SUB])
  assert.equal(result.readback.settings.subagent.value.enabled, false)
  assert.deepEqual(result.readback.settings.subagent.value.allowedModels, [])
  assert.deepEqual(host.raw.sub, {})
  assert.deepEqual(host.raw.root, {})
  assert.equal(host.state.edits.length, 1)
})

test('rollback reports gaps instead of claiming success', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)
  host.state.failOn = { ns: ROOT, method: 'mutate', message: 'injected root failure' }
  host.state.failEdit = true

  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, false)
  assert.equal(result.status, 'rolled_back_with_gaps')
  assert.equal(result.httpStatus, 500)
  assert.ok(result.rollback.gaps.length >= 1)
  assert.equal(result.error.message, 'injected root failure')
})

test('readback checks agentDefaultModel.currentSelection, not only settings', async () => {
  const host = createFakeHost({ selectionMode: 'stale' })
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, E.READBACK_MISMATCH)
  assert.equal(result.rollback.gaps.length, 0)
  assert.deepEqual(host.raw.root, {})
  assert.deepEqual(host.raw.sub, {})
})

function makeBindEnvironment(host, overrides = {}) {
  const boundary = overrides.boundary ?? {
    openTurnStartSeq: null,
    lastStepStartSeq: null,
    lastStepBoundary: null,
    lastTurn: 0,
  }
  let current = clone(overrides.current ?? host.agentDefaultModel.currentSelection())
  const selectCalls = []
  const agent = {
    status: overrides.status ?? 'idle',
    session: {
      header: { id: overrides.id ?? 'sess-1', createdAt: overrides.createdAt ?? host.state.clock },
      requestHeader: () => overrides.requestHeader,
    },
    model: {
      current: () => current,
      select(route) {
        current = clone(route)
        selectCalls.push(clone(route))
      },
    },
  }
  const agents = {
    get(sessionId) {
      return sessionId === (overrides.id ?? 'sess-1') ? agent : undefined
    },
    turnBoundaryOf: overrides.noTurnBoundary === true ? undefined : () => boundary,
    async resume() {
      return { agent, async dispose() {} }
    },
  }
  const sessions = {
    get() {
      return undefined
    },
  }
  return { agent, agents, sessions, selectCalls }
}

test('bindCoordinator requires a successful apply first', async () => {
  const host = createFakeHost()
  const env = makeBindEnvironment(host)
  const service = createService(host, { agents: env.agents, sessions: env.sessions })

  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.NO_APPLIED_ROUTE),
  )
})

test('bindCoordinator accepts only a fresh, unstarted Session and is idempotent', async () => {
  const host = createFakeHost()
  const env = makeBindEnvironment(host)
  const service = createService(host, { agents: env.agents, sessions: env.sessions })
  const preview = await service.preview({
    coordinatorRoute: 'anthropic/claude-sonnet-4',
    workerRoutes: [],
    routeLockEnabled: false,
  })
  const applied = await service.apply(applyInput(preview))
  assert.equal(applied.ok, true)

  const bound = await service.bindCoordinator({
    sessionId: 'sess-1',
    coordinatorRoute: preview.coordinatorRoute,
    clientRequestId: 'bind-1',
  })
  assert.equal(bound.ok, true)
  assert.equal(bound.bound, true)
  assert.equal(bound.idempotent, false)
  assert.deepEqual(env.selectCalls, [{ provider: 'anthropic', model: 'claude-sonnet-4' }])
  assert.deepEqual(bound.currentSelection, { provider: 'anthropic', model: 'claude-sonnet-4' })

  const again = await service.bindCoordinator({ sessionId: 'sess-1' })
  assert.equal(again.idempotent, true)
  assert.equal(env.selectCalls.length, 1)
})

test('bindCoordinator selects the effective inherited reasoningEffort when the applied route omits it', async () => {
  const host = createFakeHost({
    base: {
      root: { provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'high' },
      sub: { enabled: false, allowedModels: [] },
    },
  })
  const env = makeBindEnvironment(host)
  const service = createService(host, { agents: env.agents, sessions: env.sessions })
  const preview = await service.preview({
    coordinatorRoute: 'anthropic/claude-sonnet-4',
    workerRoutes: [],
    routeLockEnabled: false,
  })
  const applied = await service.apply(applyInput(preview))
  assert.equal(applied.ok, true)
  assert.deepEqual(host.agentDefaultModel.currentSelection(), {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  })
  assert.equal(Object.hasOwn(preview.coordinatorRoute, 'reasoningEffort'), false)

  const bound = await service.bindCoordinator({ sessionId: 'sess-1' })
  assert.equal(bound.ok, true)
  assert.deepEqual(env.selectCalls, [{
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  }])
  assert.deepEqual(bound.selectedRoute, {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  })
  assert.deepEqual(bound.currentSelection, {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  })

  const again = await service.bindCoordinator({ sessionId: 'sess-1' })
  assert.equal(again.idempotent, true)
  assert.deepEqual(again.currentSelection, bound.currentSelection)
  assert.equal(env.selectCalls.length, 1)
})

test('bindCoordinator fails closed for old, started, unverifiable and mismatched Sessions', async () => {
  const host = createFakeHost()
  let active = null
  const agents = {
    get(sessionId) {
      return active.agents.get(sessionId)
    },
    turnBoundaryOf(session) {
      return typeof active.agents.turnBoundaryOf === 'function'
        ? active.agents.turnBoundaryOf(session)
        : undefined
    },
    async resume() {
      return active.agents.resume()
    },
  }
  const sessions = { get() { return undefined } }
  const service = createService(host, { agents, sessions })
  const preview = await service.preview({
    coordinatorRoute: 'anthropic/claude-sonnet-4',
    workerRoutes: [],
    routeLockEnabled: false,
  })
  await service.apply(applyInput(preview))

  const oldEnv = makeBindEnvironment(host, { createdAt: host.state.clock - 10_000 })
  active = oldEnv
  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.BIND_SESSION_NOT_NEW),
  )

  const startedEnv = makeBindEnvironment(host, {
    boundary: { openTurnStartSeq: 1, lastStepStartSeq: 1, lastStepBoundary: { kind: 'start', seq: 1 }, lastTurn: 1 },
  })
  active = startedEnv
  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.BIND_SESSION_STARTED),
  )

  const unverifiableEnv = makeBindEnvironment(host, { noTurnBoundary: true })
  active = unverifiableEnv
  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.BIND_SESSION_UNVERIFIABLE),
  )

  const routeEnv = makeBindEnvironment(host)
  active = routeEnv
  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1', route: 'openai/gpt-4.1' }),
    codeIs(E.BIND_ROUTE_MISMATCH),
  )

  await assert.rejects(
    service.bindCoordinator({
      sessionId: 'sess-1',
      coordinatorRoute: 'openai/gpt-4.1',
      clientRequestId: 'bind-2',
    }),
    codeIs(E.BIND_ROUTE_MISMATCH),
  )

  const missingEnv = makeBindEnvironment(host, { id: 'sess-other' })
  active = missingEnv
  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.BIND_SESSION_INVALID),
  )
})

test('bindCoordinator verifies agent-default-model still matches apply', async () => {
  const host = createFakeHost()
  const env = makeBindEnvironment(host)
  const service = createService(host, { agents: env.agents, sessions: env.sessions })
  const preview = await service.preview({
    coordinatorRoute: 'anthropic/claude-sonnet-4',
    workerRoutes: [],
    routeLockEnabled: false,
  })
  await service.apply(applyInput(preview))
  host.setSelectionMode('stale')

  await assert.rejects(
    service.bindCoordinator({ sessionId: 'sess-1' }),
    codeIs(E.BIND_DEFAULT_MODEL_MISMATCH),
  )
})

test('parseSetupInput validates and trims defaultWorkerReasoningEffort', () => {
  const base = { coordinatorRoute: 'openai/gpt-4.1', routeLockEnabled: false }
  assert.equal(
    parseSetupInput({ ...base, defaultWorkerReasoningEffort: '  high  ' }).defaultWorkerReasoningEffort,
    'high',
  )
  assert.equal(
    parseSetupInput({ ...base, defaultWorkerReasoningEffort: '   ' }).defaultWorkerReasoningEffort,
    undefined,
  )
  assert.throws(
    () => parseSetupInput({ ...base, defaultWorkerReasoningEffort: 42 }),
    codeIs(E.INVALID_INPUT),
  )
  assert.throws(
    () => parseSetupInput({ ...base, defaultWorkerReasoningEffort: 'x'.repeat(65) }),
    codeIs(E.INVALID_INPUT),
  )
  assert.throws(
    () => parseSetupInput({ ...base, defaultWorkerReasoningEffort: 'high/low' }),
    codeIs(E.INVALID_INPUT),
  )
})

test('preview includes the worker effort in the diff and planHash without writing', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const withoutEffort = await service.preview(SETUP_INPUT)
  const withEffort = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })

  assert.notEqual(withoutEffort.planHash, withEffort.planHash)
  assert.equal(withEffort.after.worker.defaultWorkerReasoningEffort, 'high')
  assert.deepEqual(
    withEffort.changes.find((change) => change.ns === WORKER).changedFields,
    ['defaultWorkerReasoningEffort'],
  )
  assert.deepEqual(withEffort.workerRoutes, [{ provider: 'openai', model: 'gpt-4.1' }])
  assert.equal(host.state.calls.length, 0)
  assert.deepEqual(host.raw, { root: {}, sub: {}, worker: {} })
  assert.equal(
    host.state.resolveCalls.some((route) => route.provider === 'openai'
      && route.model === 'gpt-4.1'
      && route.reasoningEffort === 'high'),
    true,
  )
})

test('apply writes worker effort before the subagent and root namespaces', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })
  const result = await service.apply(applyInput(preview))

  assert.equal(result.ok, true)
  assert.equal(result.status, 'applied')
  assert.deepEqual(host.state.calls.map((call) => [call.method, call.ns]), [
    ['update', WORKER],
    ['update', SUB],
    ['update', SUB],
    ['mutate', ROOT],
  ])
  assert.deepEqual(host.raw.worker, { defaultWorkerReasoningEffort: 'high' })
  assert.equal(result.readback.settings.worker.available, true)
  assert.equal(result.readback.settings.worker.ns, WORKER)
  assert.equal(result.readback.settings.worker.value.defaultWorkerReasoningEffort, 'high')
})

test('a worker-only change does not claim a new coordinator Session is required', async () => {
  const host = createFakeHost({
    base: {
      root: { provider: 'anthropic', model: 'claude-sonnet-4' },
      sub: { enabled: true, allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }] },
    },
  })
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })

  assert.equal(preview.noOp, false)
  assert.equal(preview.requiresNewCoordinatorSession, false)
  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, true)
  assert.deepEqual(host.state.calls.map((call) => [call.method, call.ns]), [
    ['update', WORKER],
  ])
})

test('a missing worker settings namespace is an explicit error', async () => {
  const host = createFakeHost({ omitWorker: true })
  const service = createService(host)

  await assert.rejects(
    service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' }),
    (error) => {
      assert.equal(error.code, E.SETTINGS_NAMESPACE_MISSING)
      assert.deepEqual(error.details.missing, [WORKER])
      return true
    },
  )
  const readback = service.readback()
  assert.equal(readback.settings.worker.available, false)
  assert.equal(readback.settings.worker.ns, WORKER)
  assert.equal(host.state.calls.length, 0)
})

test('a worker settings change makes an old plan stale', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })
  host.settings.simulateExternalWrite(WORKER, { defaultWorkerReasoningEffort: 'low' })

  await assert.rejects(
    service.apply(applyInput(preview)),
    codeIs(E.PLAN_STALE),
  )
  assert.equal(host.state.calls.length, 0)
})

test('a CAS conflict on the worker write does not report a partial success', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })
  host.state.beforeWrite = ({ ns }) => {
    if (ns !== WORKER) return
    host.state.beforeWrite = null
    host.settings.simulateExternalWrite(WORKER, { defaultWorkerReasoningEffort: 'low' })
  }

  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, E.SETTINGS_CONFLICT)
  assert.deepEqual(result.applied, [])
  assert.equal(result.status, 'failed')
})

test('a later failure rolls the worker namespace back to its original layer', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })
  host.state.failOn = { ns: ROOT, method: 'mutate' }

  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, false)
  assert.equal(result.status, 'rolled_back')
  assert.deepEqual(host.raw, { root: {}, sub: {}, worker: {} })
  assert.equal(result.applied.some((step) => step.ns === WORKER), true)
  assert.equal(result.rollback.restored.some((step) => step.ns === WORKER), true)
})

test('a worker readback mismatch is reported and not claimed as applied', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })
  host.state.suppressWorkerWrite = true

  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, E.READBACK_MISMATCH)
  assert.equal(result.status, 'rolled_back_with_gaps')
  assert.equal(result.rollback.gaps.some((gap) => gap.ns === WORKER), true)
})

test('an already-matching worker effort is a three-namespace no-op', async () => {
  const host = createFakeHost({
    base: {
      root: { provider: 'anthropic', model: 'claude-sonnet-4' },
      sub: { enabled: true, allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }] },
      worker: { defaultWorkerReasoningEffort: 'high' },
    },
  })
  const service = createService(host)
  const preview = await service.preview({ ...SETUP_INPUT, defaultWorkerReasoningEffort: 'high' })

  assert.equal(preview.noOp, true)
  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, true)
  assert.equal(result.status, 'no-op')
  assert.equal(host.state.calls.length, 0)
  assert.deepEqual(host.raw, { root: {}, sub: {}, worker: {} })
})

test('an omitted worker effort clears only this plugin preference layer', async () => {
  const host = createFakeHost({
    base: {
      root: { provider: 'anthropic', model: 'claude-sonnet-4' },
      sub: { enabled: true, allowedModels: [{ provider: 'openai', model: 'gpt-4.1' }] },
    },
    workerUser: { defaultWorkerReasoningEffort: 'high' },
  })
  const service = createService(host)
  const preview = await service.preview(SETUP_INPUT)

  assert.equal(preview.noOp, false)
  assert.equal(preview.requiresNewCoordinatorSession, false)
  assert.deepEqual(preview.after.worker, {})
  const result = await service.apply(applyInput(preview))
  assert.equal(result.ok, true)
  assert.equal(result.status, 'applied')
  assert.deepEqual(host.state.calls.map((call) => [call.method, call.ns]), [
    ['mutate', WORKER],
  ])
  assert.deepEqual(host.state.calls[0].ops, [
    { op: 'unset', path: ['defaultWorkerReasoningEffort'] },
  ])
  assert.deepEqual(host.raw.worker, {})
})
