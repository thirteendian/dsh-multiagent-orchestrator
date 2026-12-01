import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  SETUP_ERROR_CODES as E,
  SETUP_NAMESPACES,
  createSetupService,
} from '../src/setup-service.js'
import { DEFAULT_SETUP_HTTP_PATH, SETUP_HTTP_ACTIONS, createSetupHttp } from '../src/setup-http.js'

const ROOT = SETUP_NAMESPACES.ROOT
const SUB = SETUP_NAMESPACES.SUBAGENT
const URL = 'http://127.0.0.1:53122/api/multiagent-orchestrator'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function createFakeHost(options = {}) {
  const base = {
    root: { provider: 'openai', model: 'gpt-4.1' },
    sub: { enabled: false, allowedModels: [] },
  }
  const raw = { root: clone(options.rootUser ?? {}), sub: clone(options.subUser ?? {}) }
  const state = { revisions: { root: 0, sub: 0 }, calls: [], clock: 1_000 }

  function keyOf(ns) {
    return ns === ROOT ? 'root' : 'sub'
  }

  function effective(ns) {
    const key = keyOf(ns)
    if (key === 'root') return { ...base.root, ...raw.root }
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
      value: clone(effective(ns)),
      revision: state.revisions[key],
      base: clone(base[key]),
      user: clone(raw[key]),
      applies: 'live',
    }
  }

  const settings = {
    describe() {
      return [descriptor(ROOT), descriptor(SUB)]
    },
    async update(ns, patch, expected) {
      const key = keyOf(ns)
      if (expected !== state.revisions[key]) {
        const error = new Error('settings changed since it was read')
        error.name = 'SettingsConflictError'
        error.code = 'SETTINGS_CONFLICT'
        error.expected = expected
        error.actual = state.revisions[key]
        throw error
      }
      raw[key] = { ...raw[key], ...clone(patch) }
      state.revisions[key] += 1
      state.calls.push({ method: 'update', ns, patch: clone(patch) })
    },
    async mutate(ns, ops, expected) {
      const key = keyOf(ns)
      if (expected !== state.revisions[key]) {
        const error = new Error('settings changed since it was read')
        error.name = 'SettingsConflictError'
        error.code = 'SETTINGS_CONFLICT'
        throw error
      }
      for (const op of ops) {
        const field = op.path[0]
        if (op.op === 'set') raw[key][field] = clone(op.value)
        else delete raw[key][field]
      }
      state.revisions[key] += 1
      state.calls.push({ method: 'mutate', ns, ops: clone(ops) })
    },
    simulateExternalWrite(ns, patch) {
      const key = keyOf(ns)
      raw[key] = { ...raw[key], ...clone(patch) }
      state.revisions[key] += 1
    },
  }

  const configEditor = {
    entries() {
      return [{ options: { id: ROOT } }, { options: { id: SUB } }]
    },
    async edit(entry, change) {
      const ns = entry.options.id
      const key = keyOf(ns)
      const next = change(clone(raw[key]), clone(base[key]))
      raw[key] = next
      state.revisions[key] += 1
    },
  }

  const agentDefaultModel = {
    currentSelection() {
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
  }
  const llm = {
    listProviders() {
      return [{ id: 'openai', name: 'OpenAI' }, { id: 'anthropic', name: 'Anthropic' }]
    },
    async listModels(provider) {
      return (knownModels[provider] ?? []).map((id) => ({ provider, id, name: id }))
    },
    async resolveCallConfig(route) {
      if (!(knownModels[route.provider] ?? []).includes(route.model)) {
        const error = new Error('unknown model')
        error.code = 'NO_ADAPTER'
        throw error
      }
      return { ...route }
    },
  }

  return { raw, state, settings, configEditor, agentDefaultModel, llm }
}

function createService(host) {
  return createSetupService({
    settings: host.settings,
    llm: host.llm,
    agentDefaultModel: host.agentDefaultModel,
    configEditor: host.configEditor,
    preflightTimeoutMs: 50,
  })
}

function jsonRequest(body, init = {}) {
  return new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  })
}

async function readJson(response) {
  return await response.json()
}

const SETUP_BODY = Object.freeze({
  coordinatorRoute: 'anthropic/claude-sonnet-4',
  workerRoutes: ['openai/gpt-4.1'],
  routeLockEnabled: true,
})

test('the public action list is closed and contains no settings write', () => {
  assert.deepEqual(SETUP_HTTP_ACTIONS, ['preview', 'apply', 'readback', 'bind', 'snapshot'])
  assert.equal(SETUP_HTTP_ACTIONS.includes('settings.update'), false)
})

test('GET returns diagnostics and readback', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const response = await http.handler(new Request(URL, { method: 'GET' }))
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.service, 'dsh-multiagent-orchestrator/setup')
  assert.equal(body.path, '/api/multiagent-orchestrator')
  assert.equal(body.readback.settings.root.ns, ROOT)
  assert.equal(body.readback.settings.subagent.ns, SUB)
})

test('the route path is validated on the shared /api channel and handlers reject other paths', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  assert.equal(DEFAULT_SETUP_HTTP_PATH, '/api/multiagent-orchestrator')
  assert.equal(http.path, DEFAULT_SETUP_HTTP_PATH)

  const wrongPath = await http.handler(new Request('http://127.0.0.1:53122/multiagent-orchestrator', {
    method: 'GET',
  }))
  const wrongBody = await readJson(wrongPath)
  assert.equal(wrongPath.status, 404)
  assert.equal(wrongBody.error.code, E.NOT_FOUND)

  for (const invalid of ['/multiagent-orchestrator', 'api/multiagent-orchestrator', '/api/', '/api/../x', '/api/x/']) {
    assert.throws(
      () => createSetupHttp({ setupService: service, path: invalid }),
      error => error.code === E.INVALID_INPUT,
      `expected ${invalid} to be rejected`,
    )
  }
})

test('POST preview returns a plan without writing', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const response = await http.handler(jsonRequest({ action: 'preview', ...SETUP_BODY }))
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.phase, 'preview')
  assert.match(body.planHash, /^[0-9a-f]{64}$/)
  assert.equal(host.state.calls.length, 0)
})

test('POST apply runs after a preview and returns the apply result', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const previewResponse = await http.handler(jsonRequest({ action: 'preview', ...SETUP_BODY }))
  const preview = await readJson(previewResponse)
  const response = await http.handler(jsonRequest({
    action: 'apply',
    confirm: true,
    clientRequestId: 'http-1',
    planHash: preview.planHash,
    coordinatorRoute: preview.coordinatorRoute,
    workerRoutes: preview.workerRoutes,
    routeLockEnabled: preview.routeLockEnabled,
  }))
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.status, 'applied')
  assert.equal(host.raw.root.provider, 'anthropic')
  assert.equal(host.raw.sub.enabled, true)
})

test('POST bind forwards the client bind contract unchanged', async () => {
  const calls = []
  const service = {
    diagnostics: () => ({ ok: true }),
    readback: () => ({ ok: true }),
    async bindCoordinator(input) {
      calls.push(input)
      return { ok: true, bound: true, sessionId: input.sessionId }
    },
  }
  const http = createSetupHttp({ setupService: service })
  const payload = {
    action: 'bind',
    sessionId: 'sess-1',
    coordinatorRoute: { provider: 'anthropic', model: 'claude-sonnet-4' },
    clientRequestId: 'bind-http-1',
  }

  const response = await http.handler(jsonRequest(payload))
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(body.bound, true)
  assert.deepEqual(calls, [payload])
})

test('unknown actions and non-JSON requests are rejected', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const unknown = await http.handler(jsonRequest({ action: 'settings.update', patch: {} }))
  assert.equal(unknown.status, 400)
  assert.equal((await readJson(unknown)).error.code, E.UNKNOWN_ACTION)

  const text = await http.handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  }))
  assert.equal(text.status, 415)
  assert.equal((await readJson(text)).error.code, E.UNSUPPORTED_MEDIA_TYPE)

  const invalid = await http.handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  }))
  assert.equal(invalid.status, 400)
  assert.equal((await readJson(invalid)).error.code, E.INVALID_JSON)

  const nonObject = await http.handler(jsonRequest(['not', 'an', 'object']))
  assert.equal(nonObject.status, 400)
  assert.equal((await readJson(nonObject)).error.code, E.INVALID_INPUT)

  assert.equal(host.state.calls.length, 0)
})

test('the handler enforces its own body cap', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service, maxBodyBytes: 32 })

  const response = await http.handler(jsonRequest({
    action: 'preview',
    ...SETUP_BODY,
    padding: 'x'.repeat(200),
  }))
  const body = await readJson(response)

  assert.equal(response.status, 413)
  assert.equal(body.error.code, E.PAYLOAD_TOO_LARGE)
})

test('only GET and POST are routed', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const response = await http.handler(new Request(URL, { method: 'PUT', body: '{}' }))
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'GET, POST')
})

test('snapshot is delegated only when a usage handler is injected', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const without = createSetupHttp({ setupService: service })

  const missing = await without.handler(jsonRequest({ action: 'snapshot' }))
  assert.equal(missing.status, 501)
  assert.equal((await readJson(missing)).error.code, E.SNAPSHOT_UNAVAILABLE)

  const withHandler = createSetupHttp({
    setupService: service,
    usageHandler: async (body) => ({ echo: body.marker }),
  })
  const response = await withHandler.handler(jsonRequest({ action: 'snapshot', marker: 'hello' }))
  const body = await readJson(response)
  assert.equal(response.status, 200)
  assert.equal(body.action, 'snapshot')
  assert.deepEqual(body.snapshot, { echo: 'hello' })
})

test('apply failures use their setup status instead of a blanket 500', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })
  const previewResponse = await http.handler(jsonRequest({ action: 'preview', ...SETUP_BODY }))
  const preview = await readJson(previewResponse)

  host.settings.simulateExternalWrite(ROOT, { model: 'gpt-5' })
  const response = await http.handler(jsonRequest({
    action: 'apply',
    confirm: true,
    clientRequestId: 'http-stale',
    planHash: preview.planHash,
    coordinatorRoute: preview.coordinatorRoute,
    workerRoutes: preview.workerRoutes,
    routeLockEnabled: preview.routeLockEnabled,
  }))
  const body = await readJson(response)

  assert.equal(response.status, 409)
  assert.equal(body.error.code, E.PLAN_STALE)
})

test('registration uses owner-only buffered GET/POST and dispose releases it', async () => {
  const host = createFakeHost()
  const service = createService(host)
  let captured = null
  let disposed = false
  const http = createSetupHttp({
    setupService: service,
    register(route) {
      captured = route
      return async () => {
        disposed = true
      }
    },
  })

  assert.equal(http.registered, true)
  assert.equal(captured.path, '/api/multiagent-orchestrator')
  assert.deepEqual(captured.methods, ['GET', 'POST'])
  assert.equal(captured.requestBody, 'buffered')
  assert.equal(typeof captured.fetch, 'function')

  await http.dispose()
  assert.equal(disposed, true)
  assert.equal(http.registered, false)
})

test('registration resolves a late connection service instead of freezing an early miss', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const ctx = {}
  let captured = null
  let disposed = false
  const http = createSetupHttp({ ctx, setupService: service, autoRegister: false })

  assert.throws(() => http.register(), (error) => {
    assert.equal(error.code, E.TRANSPORT_UNAVAILABLE)
    return true
  })
  assert.equal(http.registered, false)

  ctx.connection = {
    fetch: {
      register(route) {
        captured = route
        return () => {
          disposed = true
        }
      },
    },
  }
  http.register()
  assert.equal(http.registered, true)
  assert.equal(captured.path, DEFAULT_SETUP_HTTP_PATH)
  assert.deepEqual(captured.methods, ['GET', 'POST'])
  assert.equal(captured.requestBody, 'buffered')

  await http.dispose()
  assert.equal(disposed, true)
})

test('readback is available through POST as well as GET', async () => {
  const host = createFakeHost()
  const service = createService(host)
  const http = createSetupHttp({ setupService: service })

  const response = await http.handler(jsonRequest({ action: 'readback' }))
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.settings.root.value.provider, 'openai')
})

test('GET merges a diagnostics handler over the service diagnostics', async () => {
  const service = {
    diagnostics: () => ({
      ok: true,
      service: 'fake/setup',
      shared: 'service',
      nested: { keep: true },
    }),
    readback: () => ({ ok: true, marker: 'readback' }),
  }
  let capturedRequest = null
  let capturedReadback = null
  const http = createSetupHttp({
    setupService: service,
    async diagnosticsHandler(request, readback) {
      capturedRequest = request
      capturedReadback = readback
      return {
        shared: 'handler',
        extra: { deep: true },
        capabilities: { extra: true },
      }
    },
  })

  const request = new Request(URL, { method: 'GET' })
  const response = await http.handler(request)
  const body = await readJson(response)

  assert.equal(response.status, 200)
  assert.equal(capturedRequest, request)
  assert.deepEqual(capturedReadback, { ok: true, marker: 'readback' })
  assert.equal(body.shared, 'handler')
  assert.deepEqual(body.nested, { keep: true })
  assert.deepEqual(body.extra, { deep: true })
  assert.deepEqual(body.capabilities, { extra: true })
  assert.equal(body.path, '/api/multiagent-orchestrator')
  assert.deepEqual(body.readback, { ok: true, marker: 'readback' })
})

test('snapshot responses expose the handler status and recorded flag', async () => {
  const service = {
    diagnostics: () => ({ ok: true }),
    readback: () => ({ ok: true }),
  }
  const seen = []
  const http = createSetupHttp({
    setupService: service,
    async usageHandler(body, request) {
      seen.push({ body, method: request?.method })
      if (body.mode === 'missing') return { echo: body.mode }
      return { status: body.mode, total: 7 }
    },
  })

  for (const [mode, status, recorded] of [
    ['ok', 'ok', true],
    ['not_run', 'not_run', false],
    ['missing', 'not_run', false],
  ]) {
    const response = await http.handler(jsonRequest({ action: 'snapshot', mode }))
    const body = await readJson(response)

    assert.equal(response.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.action, 'snapshot')
    assert.equal(body.status, status)
    assert.equal(body.recorded, recorded)
    assert.deepEqual(body.snapshot, mode === 'missing'
      ? { echo: 'missing' }
      : { status: mode, total: 7 })
  }

  assert.deepEqual(seen.map((entry) => entry.method), ['POST', 'POST', 'POST'])
})
