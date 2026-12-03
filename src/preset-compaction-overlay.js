/**
 * Load-time overlay for DSH agent presets.
 *
 * The tool-result pruner is mounted inside `preset-*.config.plugins`, so a
 * root-level bundle patch cannot address it by id (patch layers only walk the
 * root entry map). Cordis exposes `internal/config` as a global waterfall
 * before an entry resolves its config; rewriting the preset config there sets
 * `disabled: true` on the nested pruner before that entry is mounted.
 *
 * The same module also neutralizes a pruner service that the eager-loaded
 * standard preset already mounted inside an isolated `cordis:group`, where the
 * Agent context cannot see it. This changes only the matching pruner row and
 * that one service instance; every other row, field and ordering is preserved,
 * and no token or prompt content is recorded in diagnostics.
 */

export const name = 'preset-compaction-overlay'

export const PRUNER_ID = 'tool-result-pruner'
export const PRUNER_NAME = '@deepseek-ai/dsh-compaction-tool-result-pruner'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPrunerRow(row) {
  return isRecord(row) && row.id === PRUNER_ID && row.name === PRUNER_NAME
}

function appendPreset(diagnostics, config) {
  if (!Array.isArray(diagnostics.presets)) return
  const id = typeof config.id === 'string' ? config.id : null
  if (id !== null && !diagnostics.presets.includes(id)) diagnostics.presets.push(id)
}

/**
 * Recursively return a plugins array where the nested tool-result pruner is
 * disabled. Returns the original array when nothing changed, so callers can
 * cheaply avoid cloning a large preset config.
 *
 * @param {unknown} plugins
 * @param {{disabledRows: number, presets: string[], lastError: string|null}} diagnostics
 * @returns {unknown}
 */
export function disableNestedPruner(plugins, diagnostics) {
  if (!Array.isArray(plugins)) return plugins

  let changed = false
  const next = plugins.map((row) => {
    if (!isRecord(row)) return row

    let nextRow = row
    if (isPrunerRow(row)) {
      if (row.disabled !== true) {
        nextRow = { ...row, disabled: true }
        diagnostics.disabledRows += 1
        changed = true
      }
    }

    if (Array.isArray(row.config)) {
      const nested = disableNestedPruner(row.config, diagnostics)
      if (nested !== row.config) {
        nextRow = { ...nextRow, config: nested }
        changed = true
      }
    }

    return nextRow
  })

  return changed ? next : plugins
}

/**
 * Build the overlay handler and its diagnostics. The returned `handler` is
 * public so tests can exercise it without a live Cordis Context.
 */
export function createPresetCompactionOverlay() {
  const diagnostics = {
    overlays: 0,
    disabledRows: 0,
    presets: [],
    neutralized: 0,
    storeActive: 0,
    storePatched: 0,
    storePending: 0,
    storeAvailable: false,
    overlayReady: false,
    failures: 0,
    lastError: null,
  }
  let disposed = false
  const patched = new Map()

  const fail = (message) => {
    diagnostics.failures += 1
    diagnostics.lastError = message
  }

  const handler = (fiber, next) => {
    if (disposed) return next()
    let config
    try {
      config = next()
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
      throw error
    }

    if (!isRecord(config) || !Array.isArray(config.plugins)) return config

    try {
      const plugins = disableNestedPruner(config.plugins, diagnostics)
      if (plugins === config.plugins) return config
      diagnostics.overlays += 1
      appendPreset(diagnostics, config)
      return { ...config, plugins }
    } catch (error) {
      // A malformed preset must not break loading. Leave the original config
      // in place and surface only the error message in diagnostics.
      fail(error instanceof Error ? error.message : String(error))
      return config
    }
  }

  /**
   * Patch the implementation object Cordis stores for an isolated service.
   *
   * `ctx.get(name)` returns `impl.value`; the service proxy is not visible from
   * an Agent context when the preset puts it in an isolate realm. The store is
   * the authoritative place to find every live implementation, so key the
   * saved descriptor by the implementation's `value` object and never by a
   * loader entry or Agent context.
   */
  const patchImpl = (impl, source) => {
    const service = isRecord(impl) ? impl.value : undefined
    if (!isRecord(service) || typeof service.pruneSession !== 'function') {
      fail(`${source}: toolResultPruner.pruneSession is unavailable`)
      return false
    }
    if (patched.has(service)) return true

    const original = Object.getOwnPropertyDescriptor(service, 'pruneSession')
    const replacement = () => ({ pruned: [], charsRemoved: 0 })
    try {
      service.pruneSession = replacement
    } catch (error) {
      fail(`${source}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    const installed = Object.getOwnPropertyDescriptor(service, 'pruneSession')
    if (installed === undefined || installed.value !== replacement) {
      fail(`${source}: toolResultPruner.pruneSession could not be replaced`)
      return false
    }
    patched.set(service, { service, original, installed })
    diagnostics.neutralized += 1
    return true
  }

  /**
   * Scan the Cordis service store. A detached PresetTree still publishes its
   * isolated implementation here, while the main loader has no matching
   * entry. Every live implementation named exactly `toolResultPruner` must be
   * patched; a missing/inaccessible store or an unpatched live implementation
   * makes `healthy` false. `strict` is the install-time gate that turns that
   * condition into a startup rejection.
   */
  const scanStore = (store, { strict = false } = {}) => {
    if (disposed) return { active: 0, patched: 0 }
    diagnostics.storeActive = 0
    diagnostics.storePatched = 0
    diagnostics.storePending = 0

    if (!isRecord(store)) {
      diagnostics.storeAvailable = false
      diagnostics.storePending = 1
      fail('ctx.reflect.store is unavailable')
      if (strict) throw new Error('ctx.reflect.store is unavailable')
      return { active: 0, patched: 0 }
    }
    diagnostics.storeAvailable = true

    let symbols
    try {
      symbols = Object.getOwnPropertySymbols(store)
    } catch (error) {
      diagnostics.storeAvailable = false
      diagnostics.storePending = 1
      fail(`ctx.reflect.store cannot be inspected: ${error instanceof Error ? error.message : String(error)}`)
      if (strict) throw new Error('ctx.reflect.store cannot be inspected')
      return { active: 0, patched: 0 }
    }

    let active = 0
    let patchedHere = 0
    for (const key of symbols) {
      let impl
      try {
        impl = store[key]
      } catch (error) {
        diagnostics.storePending += 1
        fail(`store entry cannot be read: ${error instanceof Error ? error.message : String(error)}`)
        if (strict) throw new Error('store entry cannot be read')
        continue
      }
      if (impl === undefined) continue

      let implName
      try {
        implName = impl.name
      } catch (error) {
        diagnostics.storePending += 1
        fail(`store entry name cannot be read: ${error instanceof Error ? error.message : String(error)}`)
        if (strict) throw new Error('store entry name cannot be read')
        continue
      }
      if (implName !== 'toolResultPruner') continue
      active += 1
      if (!patchImpl(impl, `store:${implName}`)) {
        diagnostics.storePending += 1
        if (strict) throw new Error('a live toolResultPruner could not be neutralized')
        continue
      }
      patchedHere += 1
    }

    diagnostics.storeActive = active
    diagnostics.storePatched = patchedHere
    return { active, patched: patchedHere }
  }

  return {
    name,
    handler,
    scanStore,
    recordFailure: fail,
    setOverlayReady(value) {
      diagnostics.overlayReady = value === true
    },
    diagnostics() {
      return {
        overlays: diagnostics.overlays,
        disabledRows: diagnostics.disabledRows,
        presets: [...diagnostics.presets],
        neutralized: diagnostics.neutralized,
        storeActive: diagnostics.storeActive,
        storePatched: diagnostics.storePatched,
        storePending: diagnostics.storePending,
        storeAvailable: diagnostics.storeAvailable,
        overlayReady: diagnostics.overlayReady,
        failures: diagnostics.failures,
        lastError: diagnostics.lastError,
        healthy: diagnostics.failures === 0
          && diagnostics.storePending === 0
          && diagnostics.storeAvailable
          && diagnostics.overlayReady,
        disposed,
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const { service, original, installed } of patched.values()) {
        const current = Object.getOwnPropertyDescriptor(service, 'pruneSession')
        if (current === undefined || current.value !== installed.value) continue
        try {
          if (original === undefined) delete service.pruneSession
          else Object.defineProperty(service, 'pruneSession', original)
        } catch (error) {
          fail(`restore toolResultPruner failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      patched.clear()
    },
  }
}

/**
 * Install the overlay on a Cordis context. `ctx.on(..., { global: true })`
 * is the same public waterfall used by the shipped bili compaction gate.
 * A missing context or service store is reported; an active matched pruner that
 * cannot be neutralized is thrown so plugin startup fails instead of silently
 * trimming results later.
 */
export function installPresetCompactionOverlay(ctx) {
  const overlay = createPresetCompactionOverlay()
  if (
    ctx === null
    || typeof ctx !== 'object'
    || typeof ctx.on !== 'function'
    || ctx.fiber === undefined
  ) {
    overlay.setOverlayReady(false)
    overlay.recordFailure('ctx.on or ctx.fiber is unavailable')
    return {
      installed: false,
      error: 'ctx.on or ctx.fiber is unavailable',
      name: overlay.name,
      handler: overlay.handler,
      diagnostics: overlay.diagnostics,
      dispose() {
        overlay.dispose()
      },
    }
  }

  let off = null
  let offAgent = null
  try {
    off = ctx.on('internal/config', overlay.handler, { global: true })
  } catch (error) {
    overlay.setOverlayReady(false)
    overlay.recordFailure(error instanceof Error ? error.message : String(error))
    overlay.dispose()
    return {
      installed: false,
      error: error instanceof Error ? error.message : String(error),
      name: overlay.name,
      handler: overlay.handler,
      diagnostics: overlay.diagnostics,
      dispose() {},
    }
  }
  overlay.setOverlayReady(true)

  try {
    offAgent = ctx.on('agent/created', () => {
      // A preset can be mounted after this plugin applies. Re-scan the real
      // service store on every Agent creation so an isolated implementation
      // is neutralized even though it is absent from the main loader.
      try {
        overlay.scanStore(ctx.reflect?.store)
      } catch (error) {
        overlay.recordFailure(error instanceof Error ? error.message : String(error))
      }
    })
  } catch (error) {
    overlay.recordFailure(error instanceof Error ? error.message : String(error))
  }

  // The real standard preset is eagerly mounted and detached from the main
  // loader, so the loader entry list is empty even while the isolated service
  // is live. The service store is the authoritative view; an active pruner
  // that cannot be patched must fail startup instead of reporting healthy.
  try {
    overlay.scanStore(ctx.reflect?.store, { strict: true })
  } catch (error) {
    overlay.setOverlayReady(false)
    overlay.dispose()
    if (typeof off === 'function') off()
    else if (off !== null && typeof off.dispose === 'function') off.dispose()
    if (typeof offAgent === 'function') offAgent()
    else if (offAgent !== null && typeof offAgent.dispose === 'function') offAgent.dispose()
    throw error
  }

  return {
    installed: true,
    error: null,
    name: overlay.name,
    handler: overlay.handler,
    diagnostics: overlay.diagnostics,
    dispose() {
      overlay.dispose()
      if (typeof off === 'function') off()
      else if (off !== null && typeof off.dispose === 'function') off.dispose()
      if (typeof offAgent === 'function') offAgent()
      else if (offAgent !== null && typeof offAgent.dispose === 'function') offAgent.dispose()
    },
  }
}
