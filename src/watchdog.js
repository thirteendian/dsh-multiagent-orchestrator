/**
 * Host watchdog for subagent runs.
 *
 * It observes the Host's live coordination API only:
 * - `subagent/start` / `subagent/end` (`SubagentRunInfo`: runId, provider,
 *   parentSessionId, id, local; end adds stopReason)
 * - `agent/disposed` (`{ agent }`, agent.id is the session id)
 * - `session/event` (`(session, event)` where event.seq is monotonic)
 *
 * A running child that has a known `session.seq` but no seq advance for
 * `stallMs` produces a `logger.warn`. The default is log-only. With
 * `notify: true`, one throttled followup is delivered to the live root agent;
 * the watchdog never interrupts, never polls `agent/status`, and never makes a
 * model request. If no seq has ever been observed the state is marked
 * `seqKnown: false` and no stall is claimed.
 */

const DEFAULT_INTERVAL_MS = 1000
const DEFAULT_STALL_MS = 30_000
const DEFAULT_NOTIFY_THROTTLE_MS = 5 * 60_000
const MAX_TRACKED_SESSIONS = 512
const MAX_RECENT_EVENTS = 50

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function idOf(value) {
  const candidate = value?.id ?? value?.sessionId
  return typeof candidate === 'string' && candidate !== '' ? candidate : null
}

function toDispose(registration) {
  if (!registration) return null
  if (typeof registration === 'function') return registration
  if (typeof registration.dispose === 'function') return () => registration.dispose()
  return null
}

function optionalService(ctx, name) {
  try {
    const viaGet = ctx?.get?.(name)
    if (viaGet !== undefined) return viaGet
  } catch {
    // A Host without this inject can throw on the documented lookup.
  }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

export function installWatchdog(ctx, options = {}) {
  const enabled = options.enabled !== false
  const intervalMs = positiveNumber(options.intervalMs ?? options.interval, DEFAULT_INTERVAL_MS)
  const stallMs = positiveNumber(options.stallMs ?? options.stall, DEFAULT_STALL_MS)
  const notify = options.notify === true
  const notifyThrottleMs = positiveNumber(
    options.notifyThrottleMs,
    Math.max(DEFAULT_NOTIFY_THROTTLE_MS, stallMs),
  )
  const now = typeof options.now === 'function' ? options.now : Date.now

  let logger
  try {
    logger = options.logger ?? ctx?.logger
  } catch {
    logger = undefined
  }

  let stopped = false
  let timerStop = null
  let effectStop = null
  const listenerStops = []
  const sessions = new Map()
  const rootOf = new Map()
  const runs = new Map()
  const recent = []
  const counts = {
    starts: 0,
    ends: 0,
    disposed: 0,
    events: 0,
    ignoredEvents: 0,
    warnings: 0,
    notifications: 0,
    skippedNotifications: 0,
    malformed: 0,
    ticks: 0,
  }

  function record(type, data) {
    const entry = { type, at: now() }
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && key !== 'token' && key !== 'tokens') entry[key] = value
      }
    }
    recent.push(entry)
    if (recent.length > MAX_RECENT_EVENTS) recent.shift()
  }

  function warn(message, error) {
    try {
      if (typeof logger?.warn !== 'function') return
      if (error === undefined) logger.warn(`multiagent-orchestrator watchdog: ${message}`)
      else logger.warn(`multiagent-orchestrator watchdog: ${message}`, error)
    } catch {
      // Logging must never break the tick or a Host listener.
    }
  }

  function ensure(id) {
    let state = sessions.get(id)
    if (state) return state
    if (sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    state = {
      id,
      state: 'idle',
      runId: null,
      provider: null,
      parentSessionId: null,
      seqKnown: false,
      lastSeq: null,
      lastEventAt: null,
      lastEventType: null,
      lastProgressAt: now(),
      stalled: false,
      unknown: false,
      stalledSince: null,
      stopReason: null,
      lastNotifyAt: null,
      notifiedThisStall: false,
    }
    sessions.set(id, state)
    return state
  }

  function onStart(info) {
    const childId = idOf(info)
    if (!childId) {
      counts.malformed += 1
      return
    }
    const state = ensure(childId)
    state.state = 'running'
    if (typeof info?.runId === 'string' && info.runId !== '') state.runId = info.runId
    if (typeof info?.provider === 'string' && info.provider !== '') state.provider = info.provider
    state.parentSessionId = typeof info?.parentSessionId === 'string' && info.parentSessionId !== ''
      ? info.parentSessionId
      : null
    state.lastProgressAt = now()
    state.stalled = false
    state.unknown = false
    state.stalledSince = null
    state.stopReason = null
    state.notifiedThisStall = false
    if (state.runId) runs.set(state.runId, childId)
    if (state.parentSessionId) rootOf.set(childId, rootOf.get(state.parentSessionId) ?? state.parentSessionId)
    else if (!rootOf.has(childId)) rootOf.set(childId, childId)
    counts.starts += 1
    record('subagent/start', {
      sessionId: childId,
      parentSessionId: state.parentSessionId ?? undefined,
      runId: state.runId ?? undefined,
    })
  }

  function onEnd(info) {
    const runId = typeof info?.runId === 'string' ? info.runId : null
    const childId = idOf(info) ?? (runId ? runs.get(runId) ?? null : null)
    if (!childId) {
      counts.malformed += 1
      return
    }
    const state = ensure(childId)
    state.state = 'ended'
    state.stalled = false
    state.unknown = false
    state.stalledSince = null
    state.stopReason = typeof info?.stopReason === 'string' ? info.stopReason : null
    counts.ends += 1
    record('subagent/end', {
      sessionId: childId,
      runId: runId ?? undefined,
      stopReason: state.stopReason ?? undefined,
    })
  }

  function onDisposed(payload) {
    const id = idOf(payload?.agent) ?? idOf(payload)
    if (!id) {
      counts.malformed += 1
      return
    }
    const state = ensure(id)
    state.state = 'disposed'
    state.stalled = false
    state.unknown = false
    state.stalledSince = null
    counts.disposed += 1
    record('agent/disposed', { sessionId: id })
  }

  function onSessionEvent(session, event) {
    const id = idOf(session)
    if (!id || !event || typeof event !== 'object') {
      counts.malformed += 1
      return
    }
    const state = sessions.get(id)
    if (!state) {
      counts.ignoredEvents += 1
      return
    }
    state.lastEventAt = now()
    state.lastEventType = typeof event.type === 'string' ? event.type : 'unknown'
    if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
      if (state.lastSeq === null || event.seq > state.lastSeq) {
        state.lastSeq = event.seq
        state.seqKnown = true
        state.lastProgressAt = now()
        if (state.stalled) {
          const stalledFor = now() - (state.stalledSince ?? now())
          state.stalled = false
          state.stalledSince = null
          state.notifiedThisStall = false
          record('stall/recovered', { sessionId: id, seq: event.seq, stalledMs: stalledFor })
        }
      }
    }
    counts.events += 1
  }

  function deliverWithHostFactory(agent, text, state, rootId) {
    return import('@deepseek-ai/dsh-llm').then((module) => {
      const createUserMessage = module?.createUserMessage
      if (typeof createUserMessage !== 'function') {
        throw new Error('@deepseek-ai/dsh-llm does not export createUserMessage')
      }
      if (stopped) return
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      counts.notifications += 1
      record('notify', { sessionId: state.id, rootSessionId: rootId })
    }).catch((error) => {
      counts.skippedNotifications += 1
      warn(`followup for subagent ${state.id} failed; continuing log-only`, error)
    })
  }

  function notifyRoot(state, idleMs) {
    const rootId = rootOf.get(state.id) ?? state.parentSessionId ?? state.id
    let agent
    try {
      agent = optionalService(ctx, 'agents')?.get?.(rootId)
    } catch (error) {
      warn(`cannot resolve root agent ${rootId}`, error)
      return false
    }
    if (!agent || typeof agent.followup !== 'function' || stopped) return false
    const text = `[multiagent-orchestrator watchdog] Subagent ${state.id} is still running but has made no session progress for ${idleMs}ms (last seq ${state.lastSeq}, run ${state.runId ?? 'unknown'}). Inspect it with list_agents; the watchdog does not interrupt.`
    try {
      if (typeof options.createUserMessage === 'function') {
        const message = options.createUserMessage({ text, sessionId: state.id })
        if (stopped) return false
        agent.followup(message)
        counts.notifications += 1
        record('notify', { sessionId: state.id, rootSessionId: rootId })
        return true
      }
      void deliverWithHostFactory(agent, text, state, rootId)
      return true
    } catch (error) {
      warn(`followup for subagent ${state.id} failed; continuing log-only`, error)
      return false
    }
  }

  function tick() {
    if (stopped || !enabled) return
    counts.ticks += 1
    const at = now()
    for (const state of sessions.values()) {
      try {
        if (state.state !== 'running') continue
        const idleMs = Math.max(0, at - state.lastProgressAt)
        if (idleMs < stallMs) continue
        if (!state.seqKnown || state.lastSeq === null) {
          // No session seq evidence: mark unknown and never claim a stall.
          state.unknown = true
          continue
        }
        state.unknown = false
        if (!state.stalled) {
          state.stalled = true
          state.stalledSince = at
          state.notifiedThisStall = false
          counts.warnings += 1
          record('stall', { sessionId: state.id, idleMs, lastSeq: state.lastSeq })
          warn(`subagent ${state.id} running with no progress for ${idleMs}ms (last seq ${state.lastSeq}); not interrupted`)
        }
        if (!notify || state.notifiedThisStall) continue
        if (state.lastNotifyAt !== null && at - state.lastNotifyAt < notifyThrottleMs) continue
        state.notifiedThisStall = true
        state.lastNotifyAt = at
        if (!notifyRoot(state, idleMs)) counts.skippedNotifications += 1
      } catch (error) {
        counts.malformed += 1
        warn('watchdog check failed', error)
      }
    }
  }

  function startTimer() {
    const fire = () => {
      try {
        tick()
      } catch (error) {
        warn('watchdog tick failed', error)
      }
    }
    try {
      if (typeof ctx?.interval === 'function') {
        const handle = ctx.interval(fire, intervalMs)
        return () => {
          try {
            handle?.dispose?.()
          } catch {
            // Already disposed by the owning fiber.
          }
        }
      }
      if (typeof ctx?.setInterval === 'function') {
        const handle = ctx.setInterval(fire, intervalMs)
        return () => {
          try {
            handle?.dispose?.()
          } catch {
            // Already disposed by the owning fiber.
          }
        }
      }
    } catch (error) {
      warn('ctx timer unavailable; falling back to a cleared Node timer', error)
    }
    const handle = setInterval(fire, intervalMs)
    if (typeof handle?.unref === 'function') handle.unref()
    return () => clearInterval(handle)
  }

  function stopTimer() {
    const stop = timerStop
    timerStop = null
    if (typeof stop === 'function') {
      try {
        stop()
      } catch {
        // Cleanup is best-effort and idempotent.
      }
    }
  }

  function listen(event, handler) {
    try {
      if (typeof ctx?.on !== 'function') return
      const registration = ctx.on(event, (...args) => {
        if (stopped) return
        try {
          handler(...args)
        } catch (error) {
          counts.malformed += 1
          warn(`${event} listener failed`, error)
        }
      })
      const stop = toDispose(registration)
      if (stop) listenerStops.push(stop)
    } catch (error) {
      counts.malformed += 1
      warn(`${event} subscription failed`, error)
    }
  }

  function dispose() {
    if (stopped) return
    stopped = true
    stopTimer()
    for (const stop of listenerStops.splice(0)) {
      try {
        stop()
      } catch {
        // Listener cleanup is best-effort.
      }
    }
    const stopEffect = effectStop
    effectStop = null
    if (typeof stopEffect === 'function') {
      try {
        stopEffect()
      } catch {
        // The owning fiber may already have disposed it.
      }
    }
    record('dispose', {})
  }

  function diagnostics() {
    const at = now()
    const states = []
    for (const state of sessions.values()) {
      states.push({
        sessionId: state.id,
        state: state.state,
        parentSessionId: state.parentSessionId ?? undefined,
        runId: state.runId ?? undefined,
        provider: state.provider ?? undefined,
        seqKnown: state.seqKnown,
        lastSeq: state.lastSeq,
        lastEventAt: state.lastEventAt ?? undefined,
        lastEventType: state.lastEventType ?? undefined,
        idleMs: Math.max(0, at - state.lastProgressAt),
        stalled: state.stalled,
        unknown: state.unknown,
        stopReason: state.stopReason ?? undefined,
      })
    }
    const running = states.filter((state) => state.state === 'running').length
    const stalled = states.filter((state) => state.stalled).length
    const ended = states.filter((state) => state.state === 'ended').length
    return {
      enabled,
      installed: true,
      disposed: stopped,
      intervalMs,
      stallMs,
      notify,
      counts: {
        ...counts,
        running,
        stalled,
        ended,
        tracked: states.length,
      },
      states: states.slice(0, 100),
      events: recent.slice(),
    }
  }

  if (enabled) {
    listen('subagent/start', onStart)
    listen('subagent/end', onEnd)
    listen('agent/disposed', onDisposed)
    listen('session/event', onSessionEvent)
    try {
      timerStop = startTimer()
    } catch (error) {
      warn('watchdog timer could not be installed', error)
    }
    if (typeof ctx?.effect === 'function') {
      try {
        const registration = ctx.effect(() => () => stopTimer(), 'multiagent-orchestrator:watchdog')
        effectStop = toDispose(registration)
      } catch (error) {
        warn('ctx.effect registration failed; dispose() still clears the timer', error)
      }
    }
  }

  return { dispose, diagnostics }
}

export default installWatchdog
