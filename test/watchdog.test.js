import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installWatchdog } from '../src/watchdog.js'

function makeClock(start = 0) {
  let value = start
  return {
    now: () => value,
    advance(ms) {
      value += ms
    },
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeCtx() {
  const listeners = new Map()
  const logger = { warnings: [] }
  logger.warn = (...args) => {
    logger.warnings.push(args)
  }
  const agents = new Map()
  const intervals = new Set()
  const ctx = {
    logger,
    agents: { get: (id) => agents.get(id) },
    on(name, fn) {
      let set = listeners.get(name)
      if (!set) {
        set = new Set()
        listeners.set(name, set)
      }
      set.add(fn)
      return {
        dispose() {
          set.delete(fn)
        },
      }
    },
    interval(fn, ms) {
      const handle = setInterval(fn, ms)
      intervals.add(handle)
      return {
        dispose() {
          clearInterval(handle)
          intervals.delete(handle)
        },
      }
    },
    effect(fn) {
      const cleanup = fn()
      return {
        dispose() {
          if (typeof cleanup === 'function') cleanup()
        },
      }
    },
  }
  return {
    ctx,
    logger,
    agents,
    listeners,
    intervals,
    emit(name, ...args) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    },
    clearHostTimers() {
      for (const handle of intervals) clearInterval(handle)
      intervals.clear()
    },
  }
}

const runInfo = (overrides = {}) => ({
  runId: 'run-1',
  provider: 'spawn',
  parentSessionId: 'root',
  id: 'child-1',
  local: true,
  ...overrides,
})

test('start and end move the state table through running to ended; dispose detaches listeners', () => {
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, { interval: 1000, stall: 1000 })

  host.emit('subagent/start', runInfo())
  let diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.counts.starts, 1)
  assert.equal(diagnostics.counts.running, 1)
  assert.equal(diagnostics.states[0].state, 'running')
  assert.equal(diagnostics.states[0].seqKnown, false)

  host.emit('session/event', { id: 'child-1' }, { type: 'turn/start', seq: 1, time: 1, data: {} })
  diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.states[0].seqKnown, true)
  assert.equal(diagnostics.states[0].lastSeq, 1)

  host.emit('subagent/end', { ...runInfo(), stopReason: 'stop' })
  diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.counts.ends, 1)
  assert.equal(diagnostics.counts.running, 0)
  assert.equal(diagnostics.states[0].state, 'ended')
  assert.equal(diagnostics.states[0].stopReason, 'stop')

  watchdog.dispose()
  assert.equal(watchdog.diagnostics().disposed, true)
  host.emit('subagent/start', runInfo({ id: 'child-2', runId: 'run-2' }))
  assert.equal(watchdog.diagnostics().counts.starts, 1)
  watchdog.dispose()
  host.clearHostTimers()
})

test('agent/disposed is tracked and an end payload may be resolved by runId', () => {
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, { interval: 1000, stall: 1000 })

  host.emit('subagent/start', runInfo())
  host.emit('subagent/end', { runId: 'run-1' })
  let diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.states[0].state, 'ended')
  assert.equal(diagnostics.counts.malformed, 0)

  host.emit('agent/disposed', { agent: { id: 'child-1' } })
  diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.states[0].state, 'disposed')
  assert.equal(diagnostics.counts.disposed, 1)

  watchdog.dispose()
  host.clearHostTimers()
})

test('a running child with a known seq warns once after the stall threshold and recovers on progress', async () => {
  const clock = makeClock(1000)
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, {
    interval: 5,
    stall: 25,
    now: clock.now,
  })

  host.emit('subagent/start', runInfo())
  host.emit('session/event', { id: 'child-1' }, { type: 'turn/start', seq: 1, time: 1000, data: {} })
  clock.advance(40)
  await wait(20)

  let diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.counts.warnings, 1)
  assert.equal(diagnostics.states[0].stalled, true)
  assert.match(String(host.logger.warnings[0]?.[0]), /no progress/)

  clock.advance(20)
  await wait(20)
  assert.equal(watchdog.diagnostics().counts.warnings, 1)

  host.emit('session/event', { id: 'child-1' }, { type: 'step/start', seq: 2, time: 1060, data: {} })
  await wait(10)
  diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.states[0].stalled, false)
  assert.equal(diagnostics.states[0].lastSeq, 2)
  assert.ok(diagnostics.events.some((event) => event.type === 'stall/recovered'))

  clock.advance(40)
  await wait(20)
  assert.equal(watchdog.diagnostics().counts.warnings, 2)

  watchdog.dispose()
  host.clearHostTimers()
})

test('a running child without any observed seq is marked unknown, not stalled', async () => {
  const clock = makeClock(0)
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, {
    interval: 5,
    stall: 20,
    now: clock.now,
  })

  host.emit('subagent/start', runInfo({ id: 'child-unknown' }))
  clock.advance(200)
  await wait(20)

  const diagnostics = watchdog.diagnostics()
  assert.equal(diagnostics.counts.warnings, 0)
  assert.equal(diagnostics.states[0].seqKnown, false)
  assert.equal(diagnostics.states[0].stalled, false)
  assert.equal(diagnostics.states[0].unknown, true)

  watchdog.dispose()
  host.clearHostTimers()
})

test('default notify=false never calls followup even while a stall is logged', async () => {
  const clock = makeClock(0)
  const host = makeCtx()
  const rootAgent = { calls: [], followup(message) { this.calls.push(message) } }
  host.agents.set('root', rootAgent)

  const watchdog = installWatchdog(host.ctx, { interval: 5, stall: 20, now: clock.now })
  host.emit('subagent/start', runInfo())
  host.emit('session/event', { id: 'child-1' }, { type: 'step/start', seq: 1, time: 0, data: {} })
  clock.advance(60)
  await wait(20)

  assert.equal(watchdog.diagnostics().counts.warnings, 1)
  assert.equal(rootAgent.calls.length, 0)
  assert.equal(watchdog.diagnostics().counts.notifications, 0)

  watchdog.dispose()
  host.clearHostTimers()
})

test('notify=true follows up the live root agent once per stall and throttles a new stall', async () => {
  const clock = makeClock(0)
  const host = makeCtx()
  const rootAgent = { calls: [], followup(message) { this.calls.push(message) } }
  host.agents.set('root', rootAgent)

  const watchdog = installWatchdog(host.ctx, {
    interval: 5,
    stall: 25,
    notify: true,
    notifyThrottleMs: 100,
    now: clock.now,
    createUserMessage: ({ text }) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }),
  })

  // child-1 ends immediately but keeps the parent mapping; child-2 is a grandchild.
  host.emit('subagent/start', runInfo({ id: 'child-1', parentSessionId: 'root' }))
  host.emit('subagent/end', { ...runInfo({ id: 'child-1' }), stopReason: 'stop' })
  host.emit('subagent/start', runInfo({ id: 'child-2', parentSessionId: 'child-1', runId: 'run-2' }))
  host.emit('session/event', { id: 'child-2' }, { type: 'turn/start', seq: 1, time: 0, data: {} })

  clock.advance(40)
  await wait(20)
  assert.equal(rootAgent.calls.length, 1)
  assert.match(rootAgent.calls[0].content[0].text, /child-2/)
  assert.equal(watchdog.diagnostics().counts.notifications, 1)

  clock.advance(20)
  await wait(20)
  assert.equal(rootAgent.calls.length, 1)

  host.emit('session/event', { id: 'child-2' }, { type: 'step/start', seq: 2, time: 60, data: {} })
  clock.advance(40)
  await wait(20)
  assert.equal(rootAgent.calls.length, 1)

  clock.advance(60)
  await wait(20)
  assert.equal(rootAgent.calls.length, 2)

  watchdog.dispose()
  host.clearHostTimers()
})

test('dispose clears a fallback Node timer and later ticks stay inert', async () => {
  const clock = makeClock(0)
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let created = 0
  let cleared = 0
  globalThis.setInterval = (fn, ms) => {
    created += 1
    return originalSetInterval(fn, ms)
  }
  globalThis.clearInterval = (handle) => {
    cleared += 1
    return originalClearInterval(handle)
  }

  try {
    const logger = { warnings: [], warn(...args) { this.warnings.push(args) } }
    const ctx = { logger, on() { return { dispose() {} } } }
    const watchdog = installWatchdog(ctx, { interval: 5, stall: 10, now: clock.now })

    ctx.on = () => ({ dispose() {} })
    watchdog.dispose()
    assert.equal(created, 1)
    assert.equal(cleared, 1)
    assert.equal(watchdog.diagnostics().disposed, true)

    clock.advance(100)
    await wait(15)
    assert.equal(logger.warnings.length, 0)
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
  }
})

test('malformed payloads are counted without crashing listeners or the tick', async () => {
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, { interval: 5, stall: 10 })

  assert.doesNotThrow(() => host.emit('subagent/start', null))
  assert.doesNotThrow(() => host.emit('subagent/start', { id: '' }))
  assert.doesNotThrow(() => host.emit('subagent/end', { runId: 'unknown-run' }))
  assert.doesNotThrow(() => host.emit('agent/disposed', null))
  assert.doesNotThrow(() => host.emit('session/event', null, null))
  assert.doesNotThrow(() => host.emit('session/event', { id: 'child-1' }, { type: 'turn/start' }))
  await wait(20)

  const diagnostics = watchdog.diagnostics()
  assert.ok(diagnostics.counts.malformed >= 4, JSON.stringify(diagnostics.counts))
  assert.equal(diagnostics.disposed, false)

  watchdog.dispose()
  host.clearHostTimers()
})

test('enabled=false installs nothing but still exposes dispose and diagnostics', () => {
  const host = makeCtx()
  const watchdog = installWatchdog(host.ctx, { enabled: false })

  assert.equal(watchdog.diagnostics().enabled, false)
  host.emit('subagent/start', runInfo())
  assert.equal(watchdog.diagnostics().counts.starts, 0)

  watchdog.dispose()
  assert.equal(watchdog.diagnostics().disposed, true)
  host.clearHostTimers()
})
