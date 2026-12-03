import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  createPresetCompactionOverlay,
  disableNestedPruner,
  installPresetCompactionOverlay,
  PRUNER_ID,
  PRUNER_NAME,
} from '../src/preset-compaction-overlay.js'

const OVERLAY_PATH = fileURLToPath(new URL('../src/preset-compaction-overlay.js', import.meta.url))
const HOST_BINARY = process.env.DSH_HOST_BINARY
  || '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const HOST_ASAR = process.env.DSH_HOST_ASAR
  || '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
const HOST_AVAILABLE = existsSync(HOST_BINARY) && existsSync(HOST_ASAR)

function fixture() {
  return {
    id: 'standard',
    order: 1,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'keep me' } },
      {
        id: 'compaction',
        group: true,
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { auto: true } },
          {
            id: PRUNER_ID,
            name: PRUNER_NAME,
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact', config: { aliases: ['compact'] } },
        ],
      },
      { id: 'watcher', name: '@deepseek-ai/dsh-watchdog', config: { interval: 30_000 } },
    ],
  }
}

function nestedPruner(config) {
  for (const row of config.plugins ?? []) {
    if (row?.id === PRUNER_ID) return row
    const nested = Array.isArray(row?.config) ? row.config : row?.config?.plugins
    const found = nested ? nestedPruner({ plugins: nested }) : null
    if (found) return found
  }
  return null
}

test('disableNestedPruner changes only the exact nested pruner and preserves order/fields', () => {
  const input = fixture()
  const before = structuredClone(input)
  const diagnostics = { disabledRows: 0, presets: [], lastError: null }

  const output = disableNestedPruner(input.plugins, diagnostics)

  assert.notEqual(output, input.plugins)
  assert.deepEqual(input, before, 'the caller-owned preset config must not be mutated')
  assert.deepEqual(output.map(row => row.id), ['persona', 'compaction', 'watcher'])
  assert.deepEqual(output[0], before.plugins[0])
  assert.deepEqual(output[2], before.plugins[2])
  assert.deepEqual(output[1].config.map(row => row.id), ['compaction-basic', PRUNER_ID, 'command-compact'])

  const pruner = output[1].config[1]
  assert.equal(pruner.disabled, true)
  assert.deepEqual(pruner.config, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
  assert.equal(output[1].config[0].disabled, undefined)
  assert.equal(output[1].config[2].disabled, undefined)
  assert.equal(diagnostics.disabledRows, 1)
})

test('disableNestedPruner is idempotent and does not match a different id/name', () => {
  const alreadyDisabled = fixture()
  alreadyDisabled.plugins[1].config[1].disabled = true
  const diagnostics = { disabledRows: 0, presets: [], lastError: null }
  assert.equal(disableNestedPruner(alreadyDisabled.plugins, diagnostics), alreadyDisabled.plugins)
  assert.equal(diagnostics.disabledRows, 0)

  const lookalike = fixture()
  lookalike.plugins[1].config[1].name = 'some-other-pruner'
  assert.equal(disableNestedPruner(lookalike.plugins, diagnostics), lookalike.plugins)
  assert.equal(diagnostics.disabledRows, 0)
})

test('the internal/config handler disables the pruner and reports bounded diagnostics', () => {
  const overlay = createPresetCompactionOverlay()
  const input = fixture()
  let observed = null
  const output = overlay.handler(undefined, () => {
    observed = input
    return input
  })

  assert.equal(observed, input)
  assert.equal(output.id, 'standard')
  assert.equal(nestedPruner(output).disabled, true)
  assert.deepEqual(overlay.diagnostics(), {
    overlays: 1,
    disabledRows: 1,
    presets: ['standard'],
    neutralized: 0,
    storeActive: 0,
    storePatched: 0,
    storePending: 0,
    storeAvailable: false,
    overlayReady: false,
    failures: 0,
    lastError: null,
    healthy: false,
    disposed: false,
  })
  assert.doesNotMatch(JSON.stringify(overlay.diagnostics()), /keep me|thresholdChars 8192/)
})

test('the handler leaves non-preset and failed configs intact', () => {
  const overlay = createPresetCompactionOverlay()
  const plain = { enabled: true }
  assert.equal(overlay.handler(undefined, () => plain), plain)

  const failed = new Error('resolve failed')
  assert.throws(
    () => overlay.handler(undefined, () => { throw failed }),
    /resolve failed/,
  )
  assert.equal(overlay.diagnostics().failures, 1)
  assert.equal(overlay.diagnostics().lastError, 'resolve failed')
  assert.equal(overlay.diagnostics().overlays, 0)
})

test('a live store pruner that cannot be neutralized is reported as unhealthy', () => {
  const overlay = createPresetCompactionOverlay()
  const store = {
    [Symbol('broken')]: { name: 'toolResultPruner', value: { pruneSession: null } },
  }
  assert.deepEqual(overlay.scanStore(store), { active: 1, patched: 0 })
  const diagnostics = overlay.diagnostics()
  assert.equal(diagnostics.failures, 1)
  assert.equal(diagnostics.storeActive, 1)
  assert.equal(diagnostics.storePending, 1)
  assert.equal(diagnostics.healthy, false)
  assert.match(diagnostics.lastError, /pruneSession is unavailable/)
  assert.equal(diagnostics.neutralized, 0)
})

test('installPresetCompactionOverlay registers one global internal/config hook and disposes it', () => {
  const calls = []
  const ctx = {
    fiber: {},
    reflect: { store: {} },
    on(event, handler, options) {
      calls.push({ event, handler, options })
      return () => calls.push({ disposed: true })
    },
  }
  const installed = installPresetCompactionOverlay(ctx)
  assert.equal(installed.installed, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].event, 'internal/config')
  assert.deepEqual(calls[0].options, { global: true })
  assert.equal(typeof calls[0].handler, 'function')
  assert.equal(calls[1].event, 'agent/created')

  installed.dispose()
  assert.equal(installed.diagnostics().disposed, true)
  assert.equal(calls.filter(entry => entry.disposed === true).length, 2)
  assert.equal(installPresetCompactionOverlay({}).installed, false)
  const missingFiber = installPresetCompactionOverlay({ on() {} })
  assert.equal(missingFiber.installed, false)
  assert.equal(missingFiber.diagnostics().overlayReady, false)
  assert.equal(missingFiber.diagnostics().failures, 1)
  assert.match(missingFiber.diagnostics().lastError, /ctx\.on or ctx\.fiber/)
})

test('install reports overlayReady:false when internal/config registration fails', () => {
  const ctx = {
    fiber: {},
    reflect: { store: {} },
    on() {
      throw new Error('hook registration failed')
    },
  }

  const installed = installPresetCompactionOverlay(ctx)
  assert.equal(installed.installed, false)
  assert.equal(installed.diagnostics().overlayReady, false)
  assert.equal(installed.diagnostics().failures, 1)
  assert.equal(installed.diagnostics().lastError, 'hook registration failed')
})

test('install refuses startup when an active store pruner cannot be neutralized', () => {
  const events = []
  const ctx = {
    fiber: {},
    reflect: {
      store: {
        [Symbol('pruner')]: { name: 'toolResultPruner', value: { pruneSession: null } },
      },
    },
    on(event) {
      events.push(event)
      return () => events.push('disposed')
    },
  }

  assert.throws(
    () => installPresetCompactionOverlay(ctx),
    /could not be neutralized/,
  )
  assert.deepEqual(events, ['internal/config', 'agent/created', 'disposed', 'disposed'])
})

test('agent/created rescans the service store for a late-mounted isolate pruner', () => {
  const service = {
    pruneSession() {
      return { pruned: [1], charsRemoved: 1 }
    },
  }
  const store = {}
  let created
  const ctx = {
    fiber: {},
    reflect: { store },
    on(event, handler) {
      if (event === 'agent/created') created = handler
      return () => {}
    },
  }

  const installed = installPresetCompactionOverlay(ctx)
  assert.equal(installed.installed, true)
  assert.equal(installed.diagnostics().healthy, true)

  store[Symbol('late')] = { name: 'toolResultPruner', ctx: { fiber: {} }, value: service }
  created({ agent: { id: 'late-agent', ctx: { get: () => undefined } } })

  const diagnostics = installed.diagnostics()
  assert.equal(diagnostics.storeActive, 1)
  assert.equal(diagnostics.storePatched, 1)
  assert.equal(diagnostics.storePending, 0)
  assert.equal(diagnostics.healthy, true)
  assert.deepEqual(service.pruneSession({}), { pruned: [], charsRemoved: 0 })

  installed.dispose()
  assert.deepEqual(service.pruneSession({}), { pruned: [1], charsRemoved: 1 })
})

test('dispose restores the original own descriptor only when nobody overwrote it', () => {
  const original = function original() {
    return { pruned: [1], charsRemoved: 1 }
  }
  const service = { pruneSession: original }
  const store = { [Symbol('pruner')]: { name: 'toolResultPruner', value: service } }
  const overlay = createPresetCompactionOverlay()
  overlay.scanStore(store)
  assert.notEqual(service.pruneSession, original)

  overlay.dispose()
  assert.equal(service.pruneSession, original, 'restore the saved descriptor')

  const second = createPresetCompactionOverlay()
  second.scanStore(store)
  assert.notEqual(service.pruneSession, original)
  const replacement = () => ({ pruned: [2], charsRemoved: 2 })
  service.pruneSession = replacement
  second.dispose()
  assert.equal(service.pruneSession, replacement, 'do not overwrite a later owner')
})

test('real Cordis loads the shipped standard preset and the nested pruner resolves disabled', { skip: HOST_AVAILABLE ? false : 'DSH desktop Host is not installed' }, () => {
  const child = String.raw`
const { createRequire } = require('node:module')
const asar = process.env.DSH_ASAR
const req = createRequire(asar + '/dsh/package.json')
const fs = req('node:fs')
const yaml = req(asar + '/dsh/node_modules/js-yaml')

// The shipped preset contains !!js expressions; keep them as opaque strings so
// this test can load the real declaration without evaluating user code.
const JsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: data => data,
  construct: data => data,
})
const schema = yaml.DEFAULT_SCHEMA.extend([JsType])
const doc = yaml.load(
  fs.readFileSync(asar + '/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml', 'utf8'),
  { schema },
)
const insert = doc.flatMap(item => Array.isArray(item.insert) ? item.insert : [])
const row = insert.find(item => item.id === 'preset-standard')
if (!row) throw new Error('preset-standard not found in shipped standard.patch.yml')

function find(rows, id) {
  for (const row of rows ?? []) {
    if (row?.id === id) return row
    const nested = Array.isArray(row?.config) ? row.config : row?.config?.plugins
    const hit = find(nested, id)
    if (hit) return hit
  }
  return null
}

;(async () => {
  const { installPresetCompactionOverlay } = await import(process.env.OVERLAY_URL)
  const { Context } = req(asar + '/dsh/node_modules/@deepseek-ai/cordis')
  const app = new Context()
  const installed = installPresetCompactionOverlay(app)

  const resolved = await new Promise((resolve, reject) => {
    app.plugin({
      name: 'overlay-test-probe',
      apply(ctx) {
        try {
          resolve(ctx.fiber.resolveConfig(row.config))
        } catch (error) {
          reject(error)
        }
      },
    })
    setTimeout(() => reject(new Error('Cordis resolveConfig timed out')), 5000).unref?.()
  })

  const pruner = find(resolved.plugins, 'tool-result-pruner')
  const basic = find(resolved.plugins, 'compaction-basic')
  const command = find(resolved.plugins, 'command-compact')
  console.log(JSON.stringify({
    disabled: pruner?.disabled === true,
    threshold: pruner?.config?.thresholdChars ?? null,
    basicDisabled: basic?.disabled === true,
    commandDisabled: command?.disabled === true,
    rows: resolved.plugins.length,
    installed: installed.installed === true,
    overlays: installed.diagnostics().overlays,
    disabledRows: installed.diagnostics().disabledRows,
    presets: installed.diagnostics().presets,
  }))
})().catch(error => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
`

  const result = spawnSync(HOST_BINARY, ['--expose-internals', '-'], {
    input: child,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_ASAR: HOST_ASAR,
      OVERLAY_URL: pathToFileURL(OVERLAY_PATH).href,
    },
  })

  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, `real Cordis probe failed:\n${result.stderr}`)
  const lines = result.stdout.trim().split('\n').filter(Boolean)
  const probe = JSON.parse(lines.at(-1))
  assert.deepEqual(probe, {
    disabled: true,
    threshold: 8192,
    basicDisabled: false,
    commandDisabled: false,
    rows: 23,
    installed: true,
    overlays: 1,
    disabledRows: 1,
    presets: ['standard'],
  })
})


test('real Cordis: a pruner mounted before apply is neutralized for an existing agent and restored', { skip: HOST_AVAILABLE ? false : 'DSH desktop Host is not installed' }, () => {
  const child = String.raw`
const { createRequire } = require('node:module')
const asar = process.env.DSH_ASAR
const req = createRequire(asar + '/dsh/package.json')
const { Context } = req(asar + '/dsh/node_modules/@deepseek-ai/cordis')
const { ToolResultPruner } = req(asar + '/dsh/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner')

function session() {
  const appended = []
  let seq = 1
  const event = {
    type: 'tool/result',
    data: { message: { source: { callId: 'call-1' } } },
  }
  return {
    appended,
    surface: { nodes: [1] },
    eventAt(value) { return value === 1 ? event : undefined },
    deriveEventMessage() {
      return {
        content: [{ type: 'text', text: 'x'.repeat(500) }],
        source: { callId: 'call-1' },
      }
    },
    append(type, data, options) {
      appended.push({ type, data, options })
      return { seq: ++seq }
    },
  }
}

;(async () => {
  const { installPresetCompactionOverlay } = await import(process.env.OVERLAY_URL)
  const app = new Context()
  app.provide('tokenMeter', { estimateMessage: () => 1 })
  new ToolResultPruner(app, { thresholdChars: 100, headChars: 10, tailChars: 5 })
  const agentCtx = app.extend()
  const agent = { id: 'worker-pre', ctx: agentCtx }

  // The preset wins the race: service exists before the plugin applies.
  const before = agentCtx.get('toolResultPruner')
  const beforeSession = session()
  const beforeResult = before.pruneSession(beforeSession)

  const installed = installPresetCompactionOverlay(app)
  app.emit('agent/created', { agent })
  const after = agentCtx.get('toolResultPruner')
  const afterSession = session()
  const afterResult = after.pruneSession(afterSession)
  const diagnostics = installed.diagnostics()

  installed.dispose()
  const restoredSession = session()
  const restoredResult = agentCtx.get('toolResultPruner').pruneSession(restoredSession)

  console.log(JSON.stringify({
    beforePruned: beforeResult.pruned.length,
    beforeAppended: beforeSession.appended.length,
    afterPruned: afterResult.pruned.length,
    afterAppended: afterSession.appended.length,
    restoredPruned: restoredResult.pruned.length,
    restoredAppended: restoredSession.appended.length,
    neutralized: diagnostics.neutralized,
    storeActive: diagnostics.storeActive,
    storePatched: diagnostics.storePatched,
    storePending: diagnostics.storePending,
    storeAvailable: diagnostics.storeAvailable,
    overlayReady: diagnostics.overlayReady,
    healthy: diagnostics.healthy,
    failures: diagnostics.failures,
  }))
})().catch(error => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
`

  const result = spawnSync(HOST_BINARY, ['--expose-internals', '-'], {
    input: child,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_ASAR: HOST_ASAR,
      OVERLAY_URL: pathToFileURL(OVERLAY_PATH).href,
    },
  })

  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, `real Cordis order probe failed:\n${result.stderr}`)
  const lines = result.stdout.trim().split('\n').filter(Boolean)
  assert.deepEqual(JSON.parse(lines.at(-1)), {
    beforePruned: 1,
    beforeAppended: 2,
    afterPruned: 0,
    afterAppended: 0,
    restoredPruned: 1,
    restoredAppended: 2,
    neutralized: 1,
    storeActive: 1,
    storePatched: 1,
    storePending: 0,
    storeAvailable: true,
    overlayReady: true,
    healthy: true,
    failures: 0,
  })
})

test('real Cordis: a detached store service is invisible to the main loader but neutralized by the store scan', { skip: HOST_AVAILABLE ? false : 'DSH desktop Host is not installed' }, () => {
  const child = String.raw`
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const asar = process.env.DSH_ASAR
const req = createRequire(asar + '/dsh/package.json')
const { Context } = req(asar + '/dsh/node_modules/@deepseek-ai/cordis')
const { Loader } = req(asar + '/dsh/node_modules/@deepseek-ai/cordis-plugin-loader')
const { ToolResultPruner } = req(asar + '/dsh/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner')

function session() {
  const appended = []
  let seq = 1
  const event = {
    type: 'tool/result',
    data: { message: { source: { callId: 'call-1' } } },
  }
  return {
    appended,
    surface: { nodes: [1] },
    eventAt(value) { return value === 1 ? event : undefined },
    deriveEventMessage() {
      return {
        content: [{ type: 'text', text: 'x'.repeat(500) }],
        source: { callId: 'call-1' },
      }
    },
    append(type, data, options) {
      appended.push({ type, data, options })
      return { seq: ++seq }
    },
  }
}

;(async () => {
  const app = new Context()
  app.provide('tokenMeter', { estimateMessage: () => 1 })
  const loading = app.plugin(Loader, { baseUrl: pathToFileURL(asar + '/dsh/').href })
  await loading.await?.()
  new ToolResultPruner(app, { thresholdChars: 100, headChars: 10, tailChars: 5 })

  // The real service exists in the store, but no loader row owns it: this is
  // the detached-preset shape that made the loader-only scan a false health.
  const impl = Object.getOwnPropertySymbols(app.reflect.store)
    .map(key => app.reflect.store[key])
    .find(value => value?.name === 'toolResultPruner')
  if (!impl) throw new Error('toolResultPruner store impl not registered')
  const mainLoaderIds = [...app.loader.entries()].map(entry => entry.options?.id)

  const beforeResult = impl.value.pruneSession(session())

  // The old loader-only route cannot see this service; it would leave the
  // service pruning untouched. Prove that before installing the store scan.
  const loaderScanHit = [...app.loader.entries()]
    .some(entry => entry.options?.name === '@deepseek-ai/dsh-compaction-tool-result-pruner')
  const loaderAfterSession = session()
  const loaderAfterResult = impl.value.pruneSession(loaderAfterSession)
  if (loaderScanHit) throw new Error('main loader unexpectedly owns the detached pruner')
  if (loaderAfterResult.pruned.length === 0) throw new Error('old loader route unexpectedly neutralized the pruner')

  const { installPresetCompactionOverlay } = await import(process.env.OVERLAY_URL)
  const installed = installPresetCompactionOverlay(app)
  const diagnostics = installed.diagnostics()
  const afterSession = session()
  const afterResult = impl.value.pruneSession(afterSession)

  installed.dispose()
  const restoredResult = impl.value.pruneSession(session())

  console.log(JSON.stringify({
    mainLoaderIds,
    storeHasPruner: true,
    beforePruned: beforeResult.pruned.length,
    loaderAfterPruned: loaderAfterResult.pruned.length,
    afterPruned: afterResult.pruned.length,
    afterAppended: afterSession.appended.length,
    restoredPruned: restoredResult.pruned.length,
    storeActive: diagnostics.storeActive,
    storePatched: diagnostics.storePatched,
    storePending: diagnostics.storePending,
    storeAvailable: diagnostics.storeAvailable,
    overlayReady: diagnostics.overlayReady,
    healthy: diagnostics.healthy,
    failures: diagnostics.failures,
  }))
})().catch(error => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
`

  const result = spawnSync(HOST_BINARY, ['--expose-internals', '-'], {
    input: child,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_ASAR: HOST_ASAR,
      OVERLAY_URL: pathToFileURL(OVERLAY_PATH).href,
    },
  })

  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, `real Cordis detached-store probe failed:\n${result.stderr}`)
  const lines = result.stdout.trim().split('\n').filter(Boolean)
  assert.deepEqual(JSON.parse(lines.at(-1)), {
    mainLoaderIds: [],
    storeHasPruner: true,
    beforePruned: 1,
    loaderAfterPruned: 1,
    afterPruned: 0,
    afterAppended: 0,
    restoredPruned: 1,
    storeActive: 1,
    storePatched: 1,
    storePending: 0,
    storeAvailable: true,
    overlayReady: true,
    healthy: true,
    failures: 0,
  })
})
