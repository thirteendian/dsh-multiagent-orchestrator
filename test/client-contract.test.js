import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLIENT_ID,
  ENDPOINT,
  SLOT_KEY,
  SLOT_NAME,
  TOKEN_BUCKET_LABELS,
} from '../src/client/constants.js'
import { createClient } from '../src/client/client.js'
import { createSetupPage } from '../src/client/setup-page.js'
import { createRouteEditor } from '../src/client/route-editor.js'
import { createUi } from '../src/client/ui.js'
import { installStyles, STYLE_TEXT } from '../src/client/styles.js'
import { HostHttpError, createClientRequestId } from '../src/client/api.js'
import * as api from '../src/client/api.js'
import * as model from '../src/client/model.js'
import { collectSessionUsage, MAX_PARENT_DEPTH } from '../src/client/session-usage.js'
import { TOKEN_BUCKET_KEYS } from '../src/usage.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientDir = path.join(rootDir, 'src', 'client')

function readSource(name) {
  return readFileSync(path.join(clientDir, name), 'utf8')
}

function allClientSources() {
  return readdirSync(clientDir)
    .filter((name) => name.endsWith('.js'))
    .map((name) => ({ name, source: readSource(name) }))
}

function fakeRequire() {
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }

    setState() {}
  }
  const React = { createElement: (...args) => args, Component }
  return { React, require: (id) => (id === 'react' ? React : undefined) }
}

function fakeDocument() {
  const elements = new Map()
  const appended = []
  const doc = {
    getElementById(id) {
      return elements.get(id) ?? null
    },
    createElement(tagName) {
      return { tagName, id: '', textContent: '', parentNode: null }
    },
    head: {
      appendChild(element) {
        appended.push(element)
        element.parentNode = doc.head
        if (element.id) elements.set(element.id, element)
      },
      removeChild(element) {
        const index = appended.indexOf(element)
        if (index >= 0) appended.splice(index, 1)
        elements.delete(element.id)
        element.parentNode = null
      },
    },
  }
  return { doc, appended, elements }
}

function flatten(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (Array.isArray(node)) return node.flatMap((item) => flatten(item))
  if (typeof node !== 'object') return []
  const children = node.children === undefined ? [] : flatten(node.children)
  return [node, ...children]
}

function findByText(node, text) {
  return flatten(node).find((item) => {
    const children = item ? item.children : undefined
    if (children === text) return true
    return Array.isArray(children) && children.includes(text)
  })
}

test('client entry is a loader factory with no loader call and no React import', () => {
  const source = readSource('index.js')
  assert.match(source, /export default function/)
  assert.doesNotMatch(source, /__ModuleLoader__/)
  assert.doesNotMatch(source, /from\s+['"]react['"]/)
  assert.doesNotMatch(source, /react-dom/)
  assert.doesNotMatch(source, /@deepseek-ai\//)
  for (const { name, source: fileSource } of allClientSources()) {
    assert.doesNotMatch(fileSource, /from\s+['"]react['"]/, `${name} must not import React statically`)
    assert.doesNotMatch(fileSource, /@deepseek-ai\//, `${name} must not import Harness client packages`)
    assert.doesNotMatch(fileSource, /__ModuleLoader__/, `${name} must let the build wrapper register`)
  }
})

test('client registers one keyed section into the plugin-manager bundle config slot', () => {
  const { React, require } = fakeRequire()
  const registrations = []
  const injected = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push(name)
        callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }

  const client = createClient(require)
  assert.deepEqual(client.inject, ['slots', 'sessions', 'remote', 'remote.session', 'uiWorkspace'])
  client.apply(ctx)

  assert.deepEqual(injected, [SLOT_NAME])
  assert.equal(registrations.length, 1)
  assert.deepEqual(registrations[0].options, { name: SLOT_NAME, key: SLOT_KEY })
  assert.equal(typeof registrations[0].component, 'function')

  assert.equal(SLOT_NAME, 'plugins.bundle.config')
  assert.equal(ENDPOINT, '/api/multiagent-orchestrator')
  assert.equal(CLIENT_ID, '@local/dsh-multiagent-orchestrator')
  assert.equal(SLOT_KEY, CLIENT_ID)
  assert.deepEqual(React, require('react'))
})

test('remote.session is explicitly injected for Cordis nested namespace guards', () => {
  const client = createClient(fakeRequire().require)
  assert.ok(client.inject.includes('remote'), 'the Remote root is required for its transport API')
  assert.ok(
    client.inject.includes('remote.session'),
    'ctx.get("remote").session separately requires remote.session in inject',
  )
})

test('every referenced Remote namespace has its own factory injection', () => {
  const client = createClient(fakeRequire().require)
  const namespaces = new Set()
  for (const { source } of allClientSources()) {
    for (const match of source.matchAll(/\bremote\.([A-Za-z][A-Za-z0-9]*)/g)) namespaces.add(match[1])
  }
  assert.ok(namespaces.has('session'))
  for (const namespace of namespaces) {
    assert.ok(client.inject.includes(`remote.${namespace}`), `missing inject: remote.${namespace}`)
  }
})

test('package metadata keeps the client id, platform and inject wiring', () => {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, CLIENT_ID)
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.ok(Array.isArray(pkg.dsh.client.inject))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'))
  assert.equal(pkg.exports['./client'], './client.js')
})

test('route editor always offers manual text and only adds catalog options when present', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const { RouteEditor } = createRouteEditor(h, createUi(h))
  const form = {
    coordinatorRoute: { provider: 'p', model: 'm', reasoningEffort: '' },
    workerRoutes: [{ provider: 'p', model: 'm', reasoningEffort: '' }],
    defaultWorkerReasoningEffort: '',
    routeLockEnabled: true,
  }
  const catalog = {
    routableProviders: ['p'],
    groups: [{
      id: 'p',
      name: 'P',
      models: [{
        id: 'm',
        name: 'M',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      }],
    }],
  }

  const tree = RouteEditor({ form, catalog, disabled: false, onPatch: () => {} })
  const inputs = flatten(tree).filter((node) => node && node.type === 'input')
  const provider = inputs.find((node) => node.props.id === 'dma-coordinator-provider')
  const modelInput = inputs.find((node) => node.props.id === 'dma-coordinator-model')
  assert.equal(provider.props.type, 'text')
  assert.equal(provider.props.list, 'dma-provider-options')
  assert.equal(modelInput.props.list, 'dma-model-options-p')
  assert.equal(provider.props.disabled, false)

  const withoutCatalog = RouteEditor({ form, catalog: null, disabled: false, onPatch: () => {} })
  const plain = flatten(withoutCatalog).filter((node) => node && node.type === 'input')
  assert.equal(plain.find((node) => node.props.id === 'dma-coordinator-provider').props.list, undefined)
  assert.equal(plain.find((node) => node.props.id === 'dma-coordinator-model').props.list, undefined)

  const patches = []
  const addTree = RouteEditor({ form, catalog: null, disabled: false, onPatch: (patch) => patches.push(patch) })
  findByText(addTree, '添加 worker 路由').props.onClick()
  assert.equal(patches[0].workerRoutes.length, 2)
  assert.equal(inputs.some((node) => node.props.id === 'dma-worker-0-effort'), false)
  const workerEffort = inputs.find((node) => node.props.id === 'dma-worker-effort')
  assert.ok(workerEffort, 'worker default effort input is present')
  assert.equal(workerEffort.props.list, 'dma-worker-effort-options')
  const datalist = flatten(tree).find((node) => node && node.type === 'datalist' && node.props.id === 'dma-worker-effort-options')
  assert.deepEqual(
    flatten(datalist).filter((node) => node && node.type === 'option').map((option) => option.props.value),
    ['low', 'high'],
  )
  const effortPatches = []
  const effortTree = RouteEditor({
    form,
    catalog: null,
    disabled: false,
    onPatch: (patch) => effortPatches.push(patch),
  })
  flatten(effortTree).find((node) => node && node.props && node.props.id === 'dma-worker-effort').props.onChange({ target: { value: 'low' } })
  assert.deepEqual(effortPatches[0], { defaultWorkerReasoningEffort: 'low' })
  assert.ok(findByText(tree, '默认'))
  const blankFirst = RouteEditor({
    form: { ...form, workerRoutes: [{ provider: ' ', model: '' }, form.workerRoutes[0]] },
    catalog: null,
    disabled: false,
    onPatch: () => {},
  })
  assert.equal(findByText(blankFirst, '默认'), undefined)
})

test('preview / apply payloads carry the Host confirmation fields', () => {
  const route = { provider: ' p ', model: ' m ', reasoningEffort: ' high ' }
  const preview = model.buildPreviewPayload({
    coordinatorRoute: route,
    workerRoutes: [
      { provider: '', model: '', reasoningEffort: '' },
      { provider: 'w', model: 'x', reasoningEffort: 'high' },
      { provider: '   ', model: '', reasoningEffort: '' },
    ],
    defaultWorkerReasoningEffort: ' low ',
    routeLockEnabled: true,
  })
  assert.deepEqual(preview, {
    action: 'preview',
    coordinatorRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    workerRoutes: [{ provider: 'w', model: 'x' }],
    defaultWorkerReasoningEffort: 'low',
    routeLockEnabled: true,
  })

  const apply = model.buildApplyPayload({
    ...preview,
    planHash: 'hash-1',
    clientRequestId: 'req-1',
  })
  assert.equal(apply.action, 'apply')
  assert.equal(apply.confirm, true)
  assert.equal(apply.planHash, 'hash-1')
  assert.equal(apply.clientRequestId, 'req-1')
  assert.equal(apply.coordinatorRoute.provider, 'p')
  assert.equal(apply.defaultWorkerReasoningEffort, 'low')

  const bind = model.buildBindPayload({ sessionId: 's-1', coordinatorRoute: route, clientRequestId: 'req-2' })
  assert.deepEqual(bind, {
    action: 'bind',
    sessionId: 's-1',
    coordinatorRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    clientRequestId: 'req-2',
  })

  const snapshot = model.buildSnapshotPayload({ phase: 'start', scenario: 'A', wave: 'w1', clientRequestId: 'req-3' })
  assert.deepEqual(snapshot, {
    action: 'snapshot',
    phase: 'start',
    clientRequestId: 'req-3',
    scenario: 'A',
    wave: 'w1',
    replicate: null,
    counts: {},
  })
  assert.match(createClientRequestId(), /\S+/)
})

test('preview normalization requires a plan hash and no blockers', () => {
  const ready = model.normalizePreview({
    planHash: 'h',
    changes: [{ key: 'model', label: '模型', before: 'a', after: 'b' }],
    warnings: ['user preference may shadow'],
  })
  assert.equal(ready.status, 'ready')
  assert.equal(ready.canApply, true)
  assert.equal(ready.rows[0].before, 'a')

  const blocked = model.normalizePreview({ planHash: 'h', blockers: ['unsupported'] })
  assert.equal(blocked.canApply, false)

  const noHash = model.normalizePreview({ changes: [] })
  assert.equal(noHash.canApply, false)

  const noOp = model.normalizePreview({ planHash: 'h', noOp: true, changes: [{ key: 'model', noOp: true }] })
  assert.equal(noOp.changed, false)
})

test('apply is confirmed only for explicit success statuses and keeps rollback gaps', () => {
  const applied = model.normalizeApply({ status: 'applied', readback: { matched: true } })
  assert.equal(applied.confirmed, true)
  assert.equal(applied.readback.matched, true)

  const failed = model.normalizeApply({
    status: 'error',
    error: 'write failed',
    rollback: { status: 'restored', gaps: ['cacheRead setting'] },
  })
  assert.equal(failed.confirmed, false)
  assert.equal(failed.error, 'write failed')
  assert.deepEqual(failed.rollback.gaps, ['cacheRead setting'])
})

test('bind is bound only on explicit bound markers', () => {
  assert.equal(model.normalizeBind({ status: 'bound', sessionId: 's' }).bound, true)
  assert.equal(model.normalizeBind({ bound: true }).bound, true)
  assert.equal(model.normalizeBind({ status: 'created', sessionId: 's' }).bound, false)
  assert.equal(model.normalizeBind({ sessionId: 's' }).bound, false)
  assert.equal(model.normalizeBind({ ok: true }).bound, true)
})

test('token buckets are not_run instead of estimated when fields are missing', () => {
  assert.equal(model.readBuckets({}).status, 'not_run')
  assert.equal(model.readBuckets({ status: 'not_run', reason: 'no projection' }).reason, 'no projection')

  const usage = model.normalizeUsage({
    root: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 7 },
    workers: { status: 'not_run', reason: 'workers not measured' },
    counts: { rootRequests: 2, acceptedDeliveries: 2 },
  })
  assert.equal(usage.root.status, 'ok')
  assert.equal(usage.root.total, 40)
  assert.equal(usage.workers.status, 'not_run')
  assert.equal(usage.counts.acceptedDeliveries, 2)
})

test('diagnostics extraction keeps settings, actual routes and snapshot rows apart', () => {
  const diagnostics = model.extractDiagnostics({
    settings: {
      coordinatorRoute: { provider: 'p', model: 'm' },
      workerRoutes: [{ provider: 'w', model: 'x' }],
      routeLockEnabled: true,
      revision: 4,
    },
    actualRoutes: {
      root: { provider: 'p2', model: 'm2' },
      workers: [{ provider: 'w2', model: 'x2' }],
      routeLock: 'enabled',
    },
    capabilities: { modelCatalog: { ok: true, detail: 'ok' } },
    usage: {
      root: { uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 },
    },
    snapshots: [{ id: 's1', scenario: 'A', wave: 'w1', phase: 'start', status: 'ok' }],
  })
  assert.equal(diagnostics.coordinatorRoute.provider, 'p')
  assert.equal(diagnostics.actualCoordinator.provider, 'p2')
  assert.equal(diagnostics.actualWorkers[0].provider, 'w2')
  assert.equal(diagnostics.settingsRevision, 4)
  assert.equal(diagnostics.checks.length, 1)
  assert.equal(diagnostics.usage.root.total, 10)
  assert.equal(diagnostics.snapshots[0].id, 's1')

  const form = model.formFromDiagnostics(diagnostics)
  assert.equal(form.coordinatorRoute.provider, 'p')
  assert.equal(form.workerRoutes.length, 1)
  assert.equal(form.routeLockEnabled, true)
})

test('readback accepts Host namespace envelopes and keeps flat shapes compatible', () => {
  const nested = model.normalizeReadback({
    ok: true,
    settings: {
      root: { ns: 'agent-default-model', revision: 7, value: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
      subagent: { ns: 'subagent-routing', revision: 4, value: { enabled: true, allowedModels: [{ provider: 'w', model: 'x' }] } },
      worker: { ns: 'subagent-routing', revision: 4, value: { reasoningEffort: 'low' } },
    },
    agentDefaultModel: { available: true, currentSelection: { provider: 'p', model: 'm' }, consistent: false },
  })
  assert.equal(nested.present, true)
  assert.deepEqual(nested.coordinatorRoute, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(nested.workerRoutes, [{ provider: 'w', model: 'x', reasoningEffort: '' }])
  assert.equal(nested.defaultWorkerReasoningEffort, 'low')
  assert.equal(nested.routeLockEnabled, true)
  assert.equal(nested.revision, 7)
  assert.equal(nested.currentSelection.provider, 'p')
  assert.equal(nested.matched, null, 'consistent is not a matched assertion')

  const flat = model.normalizeReadback({
    settings: {
      coordinatorRoute: { provider: 'p', model: 'm' },
      workerRoutes: [{ provider: 'w', model: 'x' }],
      routeLockEnabled: false,
      revision: 2,
    },
    matched: true,
  })
  assert.equal(flat.coordinatorRoute.provider, 'p')
  assert.equal(flat.routeLockEnabled, false)
  assert.equal(flat.revision, 2)
  assert.equal(flat.matched, true)
  assert.equal(model.normalizeReadback(null).present, false)

  const diagnostics = model.extractDiagnostics({
    readback: {
      settings: {
        root: { revision: 9, value: { provider: 'p2', model: 'm2' } },
        subagent: { value: { enabled: true, allowedModels: [{ provider: 'w2', model: 'x2' }] } },
        worker: { value: { reasoningEffort: 'medium' } },
      },
    },
  })
  assert.equal(diagnostics.coordinatorRoute.provider, 'p2')
  assert.equal(diagnostics.workerRoutes[0].provider, 'w2')
  assert.equal(diagnostics.defaultWorkerReasoningEffort, 'medium')
  assert.equal(diagnostics.settingsRevision, 9)
  assert.equal(model.formFromDiagnostics(diagnostics).defaultWorkerReasoningEffort, 'medium')
})

test('Host readback with matched=null is present but never reported as matched', () => {
  const host = model.normalizeReadback({
    ok: true,
    settings: {
      worker: {
        ns: 'subagent-routing',
        revision: 3,
        value: { defaultWorkerReasoningEffort: 'low' },
        user: {},
        base: {},
        available: true,
      },
      root: {
        ns: 'agent-default-model',
        revision: 8,
        value: { provider: 'p', model: 'm' },
        user: {},
        base: {},
      },
      subagent: {
        ns: 'subagent-routing',
        revision: 3,
        value: { enabled: true, allowedModels: [{ provider: 'w', model: 'x' }] },
        user: {},
        base: {},
      },
    },
    agentDefaultModel: {
      available: true,
      currentSelection: { provider: 'p', model: 'm' },
      consistent: true,
      error: null,
    },
  })
  assert.equal(host.present, true)
  assert.equal(host.matched, null, 'Host has no root-level matched field')
  assert.equal(host.defaultWorkerReasoningEffort, 'low')
  assert.deepEqual(host.coordinatorRoute, { provider: 'p', model: 'm', reasoningEffort: '' })
})

test('session impact notice follows Host requiresNewCoordinatorSession', () => {
  const workerOnly = model.normalizePreview({
    planHash: 'h',
    requiresNewCoordinatorSession: false,
    changes: [{ key: 'worker.defaultWorkerReasoningEffort', before: '', after: 'low' }],
  })
  assert.equal(workerOnly.raw.requiresNewCoordinatorSession, false)
  assert.match(model.sessionImpactNotice(workerOnly), /新 worker/)
  assert.match(
    model.sessionImpactNotice(model.normalizePreview({ planHash: 'h2', requiresNewCoordinatorSession: true })),
    /需新开协调者 Session/,
  )
  assert.match(model.sessionImpactNotice(model.normalizePreview({ planHash: 'h3' })), /新对话默认生效/)
  assert.match(
    model.sessionImpactNotice(model.normalizePreview({
      planHash: 'h4',
      notices: ['defaultWorkerReasoningEffort 只影响之后新开的 worker Session，不需要新建协调者 Session。'],
    })),
    /不需要新建协调者/,
  )
  assert.equal(model.sessionImpactNotice({ sessionNotice: 'Host notice' }), 'Host notice')
})

test('form validation ignores blank workers but rejects partial routes', () => {
  assert.deepEqual(model.validateForm({ coordinatorRoute: { provider: '', model: '' }, workerRoutes: [], routeLockEnabled: true }), [
    '协调者路由需要填写 provider 与 model。',
    '至少需要一个 worker 路由。',
  ])
  assert.deepEqual(
    model.validateForm({
      coordinatorRoute: { provider: 'p', model: 'm' },
      workerRoutes: [{ provider: ' ', model: '', reasoningEffort: '' }],
      routeLockEnabled: true,
    }),
    ['至少需要一个 worker 路由。'],
  )
  assert.deepEqual(
    model.validateForm({
      coordinatorRoute: { provider: 'p', model: 'm' },
      workerRoutes: [{ provider: '', model: '' }, { provider: 'w', model: '' }],
      routeLockEnabled: true,
    }),
    ['Worker 路由 2 需要填写 provider 与 model。'],
  )
  assert.deepEqual(
    model.validateForm({ coordinatorRoute: { provider: 'p', model: 'm' }, workerRoutes: [], routeLockEnabled: false }),
    [],
  )
  assert.deepEqual(
    model.validateForm({
      coordinatorRoute: { provider: 'p', model: 'm' },
      workerRoutes: [{ provider: '', model: '' }, { provider: 'p', model: 'm' }],
      routeLockEnabled: true,
    }),
    [],
  )
})

test('HTTP contract uses the single endpoint, actions, same-origin credentials and JSON', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ ok: true, value: { accepted: calls.length } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    assert.deepEqual(await api.fetchDiagnostics(), { accepted: 1 })
    assert.equal(calls[0].url, ENDPOINT)
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.body, undefined)
    assert.equal(calls[0].init.credentials, 'same-origin')

    await api.preview({ coordinatorRoute: { provider: 'p', model: 'm' }, workerRoutes: [], routeLockEnabled: true })
    assert.equal(calls[1].init.method, 'POST')
    assert.equal(JSON.parse(calls[1].init.body).action, 'preview')

    await api.apply(model.buildApplyPayload({ planHash: 'h', clientRequestId: 'r' }))
    const applyBody = JSON.parse(calls[2].init.body)
    assert.equal(applyBody.action, 'apply')
    assert.equal(applyBody.confirm, true)

    await api.bind({ sessionId: 's', clientRequestId: 'r2' })
    assert.equal(JSON.parse(calls[3].init.body).action, 'bind')

    await api.snapshot({ phase: 'start', clientRequestId: 'r3' })
    assert.equal(JSON.parse(calls[4].init.body).action, 'snapshot')

    await api.readback()
    assert.equal(JSON.parse(calls[5].init.body).action, 'readback')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('HTTP failures are explicit and never produce a fake success', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: { code: 'E_ROUTE', message: 'route rejected' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    await assert.rejects(() => api.apply({ planHash: 'h' }), (error) => {
      assert.ok(error instanceof HostHttpError)
      assert.match(error.message, /route rejected/)
      assert.equal(error.code, 'E_ROUTE')
      return true
    })

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 })
    await assert.rejects(() => api.readback(), (error) => {
      assert.equal(error.status, 500)
      assert.match(error.message, /HTTP 500/)
      return true
    })

    globalThis.fetch = async () => new Response('not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
    await assert.rejects(() => api.fetchDiagnostics(), (error) => {
      assert.ok(error instanceof HostHttpError)
      assert.equal(error.status, 404)
      assert.match(error.message, /HTTP 404/)
      assert.match(error.message, /not found/)
      return true
    })

    globalThis.fetch = async () => new Response('<!doctype html><title>fallback</title>', { status: 200 })
    await assert.rejects(() => api.fetchDiagnostics(), (error) => {
      assert.equal(error.status, 200)
      assert.match(error.message, /HTTP 200/)
      assert.match(error.message, /doctype html/)
      return true
    })

    globalThis.fetch = async () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    await assert.rejects(() => api.fetchDiagnostics(), (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('styles inject once, reuse the element and use theme tokens only', () => {
  const { doc, appended, elements } = fakeDocument()
  const disposeFirst = installStyles(doc)
  assert.equal(appended.length, 1)
  const element = appended[0]
  assert.equal(element.id, 'dma-setup-diagnostics-styles')
  assert.equal(element.textContent, STYLE_TEXT)

  const disposeSecond = installStyles(doc)
  assert.equal(appended.length, 1)
  assert.equal(elements.get(element.id), element)

  disposeSecond()
  assert.equal(appended.length, 1, 'reused instances must not remove the shared element')
  disposeFirst()
  assert.equal(appended.length, 0)
  assert.equal(elements.get(element.id), undefined)
})

test('CSS is scoped and contains no literal colors', () => {
  const css = readFileSync(path.join(clientDir, 'styles.css'), 'utf8')
  assert.ok(css.includes('.dma-setup'))
  assert.ok(css.includes('@media'))
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(css, /\b(?:rgb|rgba|hsl|hsla)\s*\(/)
  assert.doesNotMatch(css, /\b!important\b/)
  const colorDeclarations = [...css.matchAll(/(?:^|[;{])((?:color|background|background-color)\s*:[^;}]+)/g)].map(
    (match) => match[1].trim(),
  )
  assert.ok(colorDeclarations.length > 0)
  for (const declaration of colorDeclarations) {
    assert.ok(
      declaration.includes('var(--dsw-alias-') || declaration.endsWith('none') || declaration.endsWith('inherit'),
      `literal color declaration: ${declaration}`,
    )
  }
  assert.doesNotMatch(css, /\b(?:white|black|red|blue|green|gra?y|transparent)\b(?![-\w])/)
})

test('setup page keeps the confirmation, failure and accessibility contract', () => {
  const source = readSource('setup-page.js')
  for (const marker of [
    'aria-live',
    "role: 'status'",
    'getDerivedStateFromError',
    'installStyles',
    'previewKey',
    'planHash',
    'pendingApply',
    'advancedOpen',
    '确认写入并验证',
    'dma-advanced',
    'apiReadback',
    'apiBind',
    'createClientRequestId',
    'mountedRef',
    'focusTarget',
    'createSessionUsageCollector',
    'validateSnapshotInput',
    'acceptedDeliveries',
  ]) {
    assert.ok(source.includes(marker), `missing marker ${marker}`)
  }
  assert.doesNotMatch(source, /setInterval/)
  assert.doesNotMatch(source, /\balert\s*\(/)
  assert.doesNotMatch(source, /window\.(?:alert|confirm|prompt)\s*\(/)
  assert.doesNotMatch(source, /\bdocument\.body\b/)
  assert.doesNotMatch(source, /\bfetch\s*\(/)
})

test('new coordinator Session follows create -> HTTP bind -> enter', () => {
  const source = readSource('setup-page.js')
  const createIndex = source.indexOf('sessionApi.create')
  const bindIndex = source.indexOf('await apiBind(')
  assert.ok(createIndex >= 0, 'session.create must be called')
  assert.ok(bindIndex > createIndex, 'HTTP bind must follow session.create')
  assert.ok(source.indexOf('bindResult.bound') > bindIndex, 'enter is gated on a successful bind')
  assert.ok(source.includes('不要进入该 Session'))
  assert.match(source, /Session 已创建，正在 HTTP bind 协调者路由/)
})

test('setup page factory returns an error boundary and the page component', () => {
  const { React } = fakeRequire()
  const created = createSetupPage(React, {})
  assert.equal(typeof created.SetupPage, 'function')
  assert.equal(typeof created.ErrorBoundary, 'function')
  assert.equal(typeof created.ErrorBoundary.getDerivedStateFromError, 'function')
})

test('setup page uses one preview click and one explicit apply click', () => {
  const source = readSource('setup-page.js')
  assert.match(source, /pendingApply/)
  assert.match(source, /PLAN_STALE/)
  assert.match(source, /PLAN_MISMATCH/)
  assert.match(source, /await runPreview\(\)/)
  assert.match(source, /applyResult\.readback\.present/)
  assert.match(source, /Host 已完成回读校验/)
  assert.match(source, /matched === false/)
  assert.match(source, /sessionImpactNotice\(preview\)/)
  assert.doesNotMatch(source, /Host 未确认回读匹配/, 'Host already enforces readback matching')
  assert.doesNotMatch(source, /dma-confirm-apply/, 'the old confirm checkbox must be gone')
  assert.doesNotMatch(source, /if \(!current\.confirm\)/, 'apply no longer reads a checkbox')
  const applyIndex = source.indexOf("await apiApply(")
  const successIndex = source.indexOf('applyResult: result', applyIndex)
  assert.ok(applyIndex >= 0 && successIndex > applyIndex, 'apply stores the Host apply result')
  assert.ok(source.indexOf('readback.present') > applyIndex, 'apply uses the Host-internal readback')
})

test('token bucket labels cover exactly the Host bucket keys', () => {
  assert.deepEqual(Object.keys(TOKEN_BUCKET_LABELS), [...TOKEN_BUCKET_KEYS])
})

test('no client module polls or opens browser dialogs', () => {
  for (const { name, source } of allClientSources()) {
    assert.doesNotMatch(source, /setInterval/, `${name} must not poll`)
    assert.doesNotMatch(source, /window\.(?:alert|confirm|prompt)\s*\(/, `${name} must not open dialogs`)
  }
})

function usageSessions({ byId, projectionsBySession, phase = 'ready', projectionErrors = {}, refreshError } = {}) {
  const calls = []
  return {
    refreshCalls: 0,
    projectionCalls: calls,
    async refresh() {
      this.refreshCalls += 1
      if (refreshError) throw new Error(refreshError)
    },
    async refreshProjections(id) {
      calls.push(id)
      if (projectionErrors[id]) throw new Error(projectionErrors[id])
    },
    list: {
      getSnapshot: () => ({ byId, phase, projectionsBySession }),
    },
  }
}

function ready(values) {
  return { state: 'ready', values }
}

test('usage collector recurses through ready child catalogs to grandchildren', async () => {
  const sessions = usageSessions({
    byId: {
      root: { id: 'root' },
      active: { id: 'active', parentId: 'root', origin: 'subagent', retainedBy: { mainView: 1 } },
    },
    projectionsBySession: {
      root: ready({
        subagentCatalog: [
          { id: 'c1', mode: 'one-shot' },
          { id: 'external', mode: 'external' },
          { id: 'c2', mode: 'continuable' },
        ],
      }),
      c1: ready({ subagentCatalog: [{ id: 'g1', mode: 'one-shot' }, { id: 'external', mode: 'external' }] }),
      g1: ready({ tokenUsage: { uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 } }),
      c2: ready({ tokenUsage: { uncachedInputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 6 } }),
    },
  })
  const result = await collectSessionUsage(sessions)
  assert.equal(result.root.id, 'root')
  assert.deepEqual(result.workers.map((worker) => worker.id), ['c1', 'g1', 'c2'])
  assert.deepEqual(sessions.projectionCalls, ['root', 'c1', 'g1', 'c2'])
  assert.equal(result.workers[1].projections.tokenUsage.outputTokens, 4)
  assert.equal(result.workers[2].projections.tokenUsage.uncachedInputTokens, 5)
})

test('usage collector visits cyclic or duplicated subagent ids once', async () => {
  const sessions = usageSessions({
    byId: { root: { id: 'root', retainedBy: { mainView: 1 } } },
    projectionsBySession: {
      root: ready({ subagentCatalog: [{ id: 'c1', mode: 'one-shot' }, { id: 'c2', mode: 'one-shot' }] }),
      c1: ready({ subagentCatalog: [{ id: 'c1', mode: 'one-shot' }, { id: 'g1', mode: 'one-shot' }] }),
      g1: ready({ subagentCatalog: [{ id: 'root' }, { id: 'c1' }] }),
      c2: ready({ subagentCatalog: [{ id: 'g1' }] }),
    },
  })
  const result = await collectSessionUsage(sessions)
  assert.deepEqual(result.workers.map((worker) => worker.id), ['c1', 'g1', 'c2'])
  assert.deepEqual(sessions.projectionCalls, ['root', 'c1', 'g1', 'c2'])
})

test('usage collector keeps a normal fork as root instead of promoting its source', async () => {
  const sessions = usageSessions({
    byId: {
      source: { id: 'source', parentId: 'older' },
      fork: { id: 'fork', parentId: 'source', retainedBy: { mainView: 1 } },
    },
    projectionsBySession: {
      source: ready({ subagentCatalog: [{ id: 'oldWorker' }] }),
      fork: ready({ subagentCatalog: [{ id: 'newWorker' }] }),
      newWorker: ready({ tokenUsage: { uncachedInputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 8 } }),
    },
  })
  const result = await collectSessionUsage(sessions)
  assert.equal(result.root.id, 'fork')
  assert.deepEqual(sessions.projectionCalls, ['fork', 'newWorker'])
  assert.deepEqual(result.workers.map((worker) => worker.id), ['newWorker'])
})

test('usage collector still ascends a subagent active view to its root', async () => {
  const sessions = usageSessions({
    byId: {
      root: { id: 'root' },
      mid: { id: 'mid', parentId: 'root', origin: 'subagent' },
      active: { id: 'active', parentId: 'mid', origin: 'subagent', retainedBy: { mainView: 1 } },
    },
    projectionsBySession: {
      root: ready({ subagentCatalog: [{ id: 'w1' }] }),
      w1: ready({ tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }),
    },
  })
  const result = await collectSessionUsage(sessions)
  assert.equal(result.root.id, 'root')
  assert.deepEqual(sessions.projectionCalls, ['root', 'w1'])
})

test('usage collector distinguishes missing root catalog from a ready leaf child', async () => {
  await assert.rejects(
    () =>
      collectSessionUsage(
        usageSessions({
          byId: { root: { id: 'root', retainedBy: { mainView: 1 } } },
          projectionsBySession: { root: ready({ tokenUsage: { outputTokens: 1 } }) },
        }),
      ),
    /缺少 subagentCatalog 键/,
  )

  const sessions = usageSessions({
    byId: { root: { id: 'root', retainedBy: { mainView: 1 } } },
    projectionsBySession: {
      root: ready({ subagentCatalog: [{ id: 'leaf' }] }),
      leaf: ready({ tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 9 } }),
    },
  })
  const result = await collectSessionUsage(sessions)
  assert.deepEqual(result.workers[0], {
    id: 'leaf',
    projections: { tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 9 } },
  })
})

test('usage collector bounds recursive subagent depth and rejects non-array child catalogs', async () => {
  const byId = { root: { id: 'root', retainedBy: { mainView: 1 } } }
  const projectionsBySession = {}
  const catalog = []
  projectionsBySession.root = ready({ subagentCatalog: catalog })
  let entries = catalog
  for (let index = 0; index <= MAX_PARENT_DEPTH; index += 1) {
    const id = `s${index}`
    byId[id] = { id }
    const next = []
    entries.push({ id, mode: 'one-shot' })
    projectionsBySession[id] = ready({ subagentCatalog: next })
    entries = next
  }
  await assert.rejects(() => collectSessionUsage(usageSessions({ byId, projectionsBySession })), /超过 64 层/)

  await assert.rejects(
    () =>
      collectSessionUsage(
        usageSessions({
          byId: { root: { id: 'root', retainedBy: { mainView: 1 } } },
          projectionsBySession: {
            root: ready({ subagentCatalog: [{ id: 'bad' }] }),
            bad: ready({ subagentCatalog: 'nope' }),
          },
        }),
      ),
    /不是数组/,
  )
})
