/**
 * Worker sandbox guard.
 *
 * Subagents inherit the parent's sandbox mode through the delegation policy
 * (`sandbox/mode` with `source: 'delegation'`). That inheritance is a start
 * value, not a security boundary: a parent running with `danger-full-access`
 * would hand every worker the same permission. This module installs a second,
 * independent control per worker:
 *
 *   1. persist `workspace-write` as the last `sandbox/mode` event, and
 *   2. register an agent-scoped fail-closed `tools.guard` that denies every
 *      tool call unless the agent's resolved mode is exactly
 *      `workspace-write` and the call does not ask for an escalation, and
 *   3. wrap `ctx.subagents.startActivation` once for the Host: every official
 *      delegation tool ends in that service call
 *      (`dsh-tool-subagent/src/index.ts:326-333`), and the service picks the
 *      backend by provider capability (`dsh-subagent/src/index.ts:267-291`:
 *      `getProvider(spec.provider)`, `prepareContinuable` present -> local,
 *      otherwise `start` -> external, with `spec.parent` required to be the
 *      exact live Agent). For a worker parent the wrapper refuses an unknown
 *      or throwing provider lookup and any provider without
 *      `prepareContinuable`, so an external CLI process is never started no
 *      matter which tool name or direct service call reaches it. Root parents
 *      and local providers pass through with the original `this`, arguments
 *      and return value.
 *
 * The two known external CLI tool names are also denied at the guard for
 * defense in depth, but the wrapper is authoritative and name-independent.
 * This still does not audit arbitrary bash commands.
 *
 * The guard reads live policy state on every call, so a mode that widens later
 * is refused even though the guard was installed while the mode was narrow.
 * Both clauses fail closed: a missing policy, a throwing resolver, a failed
 * append or a registration failure all deny tools instead of allowing them.
 *
 * The root agent is never touched. A guard denial is final in the tool
 * pipeline, so nothing later in the same agent can lift it.
 *
 * Lifetime: the guard exists only while this plugin and the agent scope live.
 * Plugin unload and agent disposal both remove it; what survives is the
 * persisted `workspace-write` event. That event is not enforcement — a later
 * caller with enough privilege could append a wider mode, so this module does
 * not claim to protect a worker after unload.
 */

/** Mode every subagent is pinned to. */
export const WORKER_SANDBOX_MODE = 'workspace-write'

/**
 * Arguments through which a caller can request a wider sandbox for one tool
 * call. `dsh-tool-bash`, `dsh-tool-pwsh` and the fs write tools all advertise
 * `sandbox_permissions` plus `justification`; the camelCase spelling is
 * covered defensively. Presence of the key alone is enough to deny: the
 * schema only materializes it when the caller asked for an escalation.
 */
const ESCALATION_KEYS = ['sandbox_permissions', 'sandboxPermissions']

/**
 * External CLI delegation tools registered by the current Host bundle. This is
 * defense in depth for the direct tool entry point; the authoritative boundary
 * is the `startActivation` wrapper below, which covers every provider name the
 * Host is configured with, including future and renamed ones. Only the exact
 * names the bundle ships are denied here, so in-process tools configured under
 * other `subagent*` names are not false-blocked.
 */
const EXTERNAL_CLI_DELEGATION_TOOLS = ['subagent_claude_code', 'subagent_codex']

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function asObject(value) {
  return value !== null && typeof value === 'object' ? value : undefined
}

/**
 * Extract the parsed tool arguments from whatever shape the pipeline hands to
 * a guard. Real executions carry `arguments`; a few in-repo mocks pass `args`.
 */
function readArguments(execution) {
  const exec = asObject(execution)
  if (exec === undefined) return undefined
  return asObject(exec.arguments) ?? asObject(exec.args)
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** True when a tool call asks for `sandbox_permissions` (or an alias). */
export function requestsSandboxEscalation(execution) {
  const args = readArguments(execution)
  if (args === undefined) return false
  for (const key of ESCALATION_KEYS) {
    if (hasOwn(args, key)) return true
  }
  return false
}

/**
 * Bind a `sandboxPolicy`-like service that this plugin resolved once, keeping
 * the service object's `this`.
 */
function resolvePolicy(policy, session) {
  return policy.resolve(session === undefined ? {} : { session })
}

/** The last persisted mode for a worker, or `undefined` when unreadable. */
function readOverride(policy, session) {
  if (policy === undefined || typeof policy.overrideOf !== 'function') return undefined
  return policy.overrideOf(session)
}

/**
 * Persist `workspace-write` unless it already is the effective mode. The
 * session projection returns the last logged event, so an already pinned
 * worker gets no duplicate entry.
 */
function pinMode(state, session) {
  const policy = state.policy
  const current = readOverride(policy, session)
  if (current === WORKER_SANDBOX_MODE) return
  session.append('sandbox/mode', { mode: WORKER_SANDBOX_MODE, source: 'delegation' })
}

/**
 * Best-effort pin for a worker that already exists when the plugin installs.
 * Its guard cannot be registered (creation cannot be aborted any more), so
 * the persisted mode is the last boundary available: pin it even though the
 * guard attempt failed.
 */
function bestEffortPin(policy, session) {
  if (session === undefined || typeof session.append !== 'function') return false
  const current = readOverride(policy, session)
  if (current === WORKER_SANDBOX_MODE) return false
  session.append('sandbox/mode', { mode: WORKER_SANDBOX_MODE, source: 'delegation' })
  return true
}

function cleanup(state) {
  if (state.cleaned === true) return
  state.cleaned = true
  const disposes = state.disposers.splice(0)
  for (const dispose of disposes.reverse()) {
    try {
      dispose()
    } catch (error) {
      state.disposeErrors.push(describeError(error))
    }
  }
  state.status = state.failed ? 'failed' : 'cleaned'
}

/**
 * Register the fail-closed guard for one worker.
 *
 * The guard is registered before the policy is read or written: if anything
 * below fails, the worker ends up with a guard that denies everything instead
 * of an unprotected session.
 */
function registerGuard(state, agent) {
  const ctx = asObject(asObject(agent)?.ctx)
  const tools = asObject(ctx?.tools)
  if (tools === undefined || typeof tools.guard !== 'function') {
    throw new TypeError('agent context has no tools.guard')
  }
  const disposeGuard = tools.guard(execution => guardTool(state, execution))
  state.guardInstalled = true
  if (typeof disposeGuard === 'function') state.disposers.push(disposeGuard)
}

function resolveMode(state) {
  const session = state.session
  const resolved = resolvePolicy(state.policy, session)
  const mode = asObject(resolved)?.mode
  if (typeof mode !== 'string' || mode === '') {
    throw new TypeError('sandboxPolicy.resolve returned no mode')
  }
  return { mode, workspaceRoot: asObject(resolved)?.workspaceRoot }
}

/**
 * Deny reason for one tool call, or `undefined` to let it through.
 *
 * Everything is decided from current state; nothing is cached from the
 * registration turn, so a session whose mode is broadened after the install
 * is still refused.
 */
function denyReason(state, execution) {
  if (state.disposed) return 'worker sandbox: plugin is unloaded'
  if (state.cleaned) return 'worker sandbox: agent disposed'
  const exec = asObject(execution)
  const name = exec === undefined ? undefined : exec.name
  if (typeof name === 'string' && EXTERNAL_CLI_DELEGATION_TOOLS.includes(name)) {
    return `worker sandbox: external CLI delegation (${name}) is not allowed for delegated workers`
  }
  if (state.appendFailed || state.failed) {
    return 'worker sandbox: sandbox mode is not enforced for this worker'
  }
  if (state.policy === undefined) return 'worker sandbox: sandbox policy is unavailable'
  let resolved
  try {
    resolved = resolveMode(state)
  } catch (error) {
    return `worker sandbox: sandbox policy failed (${describeError(error)})`
  }
  if (resolved.mode !== WORKER_SANDBOX_MODE) {
    return `worker sandbox: mode ${String(resolved.mode)} is not ${WORKER_SANDBOX_MODE}`
  }
  const root = state.workspaceRoot
  const resolvedRoot = resolved.workspaceRoot
  if (typeof root !== 'string' || root.length === 0) {
    return 'worker sandbox: workspace root is unavailable for this worker'
  }
  if (typeof resolvedRoot !== 'string' || resolvedRoot.length === 0) {
    return 'worker sandbox: sandbox policy returned no workspace root'
  }
  if (resolvedRoot !== root) {
    return 'worker sandbox: workspace root changed for this worker'
  }
  if (requestsSandboxEscalation(execution)) {
    return 'worker sandbox: sandbox_permissions escalation is not allowed for workers'
  }
  return undefined
}

function guardTool(state, execution) {
  const reason = denyReason(state, execution)
  if (reason === undefined) return undefined
  return { reason, info: { workerSandbox: state.id, status: state.status } }
}

function agentIdOf(agent) {
  const id = asObject(agent)?.id
  if (typeof id === 'string' && id !== '') return id
  const sessionId = asObject(asObject(agent)?.session)?.id
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown'
}

function isSubagent(agent) {
  const header = asObject(asObject(agent)?.session)?.header
  return asObject(header)?.origin === 'subagent'
}

function diagnosticsRecord(state) {
  const record = {
    id: state.id,
    status: state.status,
    guard: state.cleaned ? 'removed' : state.guardInstalled ? 'installed' : 'missing',
  }
  if (state.workspaceRoot !== undefined) record.workspaceRoot = state.workspaceRoot
  if (state.failures.length > 0) record.failures = state.failures.slice()
  if (state.disposeErrors.length > 0) record.disposeErrors = state.disposeErrors.slice()
  return record
}

/**
 * Wrap `subagents.startActivation` with the delegation boundary.
 *
 * The service is the one choke point every official delegation tool uses
 * (`dsh-tool-subagent/src/index.ts:326-333`), and it resolves the backend
 * itself (`dsh-subagent/src/index.ts:267-291`): `prepareContinuable` means a
 * local DSH child, everything else starts an external CLI process. Checking
 * `spec.parent` (the exact Agent the service itself validates) lets this
 * wrapper leave root activations completely untouched.
 *
 * Installation follows the probe/edit descriptor discipline used by the route
 * lock: the own descriptor is captured, the wrapper becomes an own writable
 * and configurable property, and disposal restores the exact prior descriptor
 * only while this wrapper is still installed. A frozen or non-configurable
 * method makes installation throw, which callers treat as fail-closed.
 *
 * @param {object} subagents - `ctx.subagents` service.
 * @returns {{wrapper: Function, dispose: () => {restored: boolean, reason?: string, error?: unknown}}}
 */
function installActivationBoundary(subagents) {
  const original = subagents.startActivation
  const originalDescriptor = Object.getOwnPropertyDescriptor(subagents, 'startActivation')
  const getProvider = typeof subagents.getProvider === 'function' ? subagents.getProvider.bind(subagents) : undefined

  const wrapper = async function workerActivationBoundary(spec) {
    const parent = asObject(spec)?.parent
    const origin = asObject(asObject(parent)?.session)?.header?.origin
    if (origin === 'subagent') {
      if (getProvider === undefined) {
        throw new Error('worker sandbox: delegation provider lookup is unavailable for delegated workers')
      }
      let provider
      try {
        provider = getProvider(asObject(spec)?.provider)
      } catch (error) {
        throw new Error(`worker sandbox: delegation provider lookup failed (${describeError(error)})`, { cause: error })
      }
      if (provider === undefined || provider === null) {
        throw new Error(
          `worker sandbox: delegation provider "${String(asObject(spec)?.provider)}" is unavailable for delegated workers`,
        )
      }
      if (typeof provider.prepareContinuable !== 'function') {
        throw new Error('worker sandbox: external CLI delegation is not allowed for delegated workers')
      }
    }
    return Reflect.apply(original, this, arguments)
  }

  try {
    Object.defineProperty(subagents, 'startActivation', {
      value: wrapper,
      writable: true,
      enumerable: originalDescriptor?.enumerable ?? false,
      configurable: true,
    })
  } catch (cause) {
    throw new Error('worker sandbox: cannot install the startActivation boundary', { cause })
  }

  let disposed = false
  return {
    wrapper,
    dispose() {
      if (disposed) return { restored: false, reason: 'disposed' }
      disposed = true
      if (subagents.startActivation !== wrapper) return { restored: false, reason: 'superseded' }
      try {
        if (originalDescriptor === undefined) {
          // The original lived on the prototype: removing the own property
          // exposes it again instead of leaving a bound copy behind.
          delete subagents.startActivation
        } else {
          Object.defineProperty(subagents, 'startActivation', originalDescriptor)
        }
      } catch (cause) {
        return { restored: false, reason: 'restore-failed', error: cause }
      }
      return { restored: true }
    },
  }
}

/**
 * Install the worker sandbox policy.
 *
 * @param {object} ctx Host plugin context. `session` is required;
 *   `sandboxPolicy` may be injected later and is also read from
 *   `ctx.get('sandboxPolicy')`.
 * @param {{enabled?: boolean}} [options]
 * @returns {{dispose: () => void, diagnostics: () => object}}
 */
export function installWorkerSandbox(ctx, options = {}) {
  const host = asObject(ctx) ?? {}
  const enabled = options?.enabled !== false
  const states = []
  const seenAgents = new WeakSet()
  const events = []
  let disposed = false

  const policy =
    typeof host.sandboxPolicy === 'object' && host.sandboxPolicy !== null
      ? host.sandboxPolicy
      : typeof host.get === 'function'
        ? host.get('sandboxPolicy')
        : undefined
  const pluginCounters = { attempted: 0, skippedRoot: 0 }

  function reportFailure(state, stage, error, action = 'warn') {
    const message = describeError(error)
    state.failures.push({ stage, message })
    if (typeof host.logger?.warn === 'function') {
      host.logger.warn(`[multiagent-orchestrator] worker sandbox ${stage} for ${state.id}: ${message}`)
    }
    if (action === 'throw') throw error
  }

  function cleanupState(state) {
    cleanup(state)
  }

  function onAgentCreated(payload) {
    if (disposed) return
    const agent = asObject(payload)?.agent ?? payload
    if (!isSubagent(agent)) {
      pluginCounters.skippedRoot += 1
      return
    }
    const id = agentIdOf(agent)
    if (seenAgents.has(agent)) return
    seenAgents.add(agent)
    pluginCounters.attempted += 1
    const session = asObject(agent)?.session
    const state = {
      id,
      session,
      policy,
      workspaceRoot: undefined,
      status: 'pending',
      failed: false,
      appendFailed: false,
      guardInstalled: false,
      cleaned: false,
      disposed: false,
      failures: [],
      disposeErrors: [],
      disposers: [],
    }
    states.push(state)
    try {
      registerGuard(state, agent)
    } catch (error) {
      state.failed = true
      state.status = 'failed'
      // Without a guard there is no fail-closed option left, so abort creation.
      reportFailure(state, 'guard-registration', error, 'throw')
    }
    try {
      state.workspaceRoot = resolveMode(state).workspaceRoot
    } catch (error) {
      reportFailure(state, 'policy-resolve', error)
    }
    if (typeof state.workspaceRoot !== 'string' || state.workspaceRoot.length === 0) {
      // A workspace-write boundary without a root cannot be enforced: deny
      // instead of leaving the boundary ambiguous.
      reportFailure(state, 'workspace-root', new Error('sandbox policy returned no workspace root'))
    }
    try {
      pinMode(state, session)
    } catch (error) {
      state.appendFailed = true
      reportFailure(state, 'mode-append', error)
    }
    if (state.appendFailed) {
      state.status = 'failed'
    } else if (state.failures.length > 0 || state.policy === undefined) {
      state.status = 'degraded'
    } else {
      state.status = 'enforced'
    }
    if (typeof agent?.ctx?.effect === 'function') {
      try {
        agent.ctx.effect(() => () => cleanupState(state), `multiagent-orchestrator:worker-sandbox:${id}`)
      } catch (error) {
        reportFailure(state, 'agent-effect', error)
        if (state.status !== 'failed') state.status = 'degraded'
      }
    }
  }

  let unsubscribe
  let installed = false
  let activationBoundary = null
  if (enabled) {
    const subagents = asObject(host.subagents)
    if (typeof subagents?.startActivation !== 'function') {
      const message = 'host context has no subagents.startActivation service'
      events.push({ type: 'service-unavailable', message })
      if (typeof host.logger?.warn === 'function') {
        host.logger.warn(`[multiagent-orchestrator] worker sandbox disabled: ${message}`)
      }
    } else if (typeof host.on !== 'function') {
      const message = 'host context has no event bus'
      events.push({ type: 'install-failed', message })
      if (typeof host.logger?.warn === 'function') {
        host.logger.warn(`[multiagent-orchestrator] worker sandbox disabled: ${message}`)
      }
    } else {
      try {
        activationBoundary = installActivationBoundary(subagents)
      } catch (error) {
        // A frozen or otherwise non-configurable method cannot be guarded, so
        // installation fails instead of pretending the Host is protected.
        events.push({ type: 'service-install-failed', message: describeError(error) })
        throw error
      }
      try {
        unsubscribe = host.on('agent/created', onAgentCreated)
        installed = true
      } catch (error) {
        events.push({ type: 'install-failed', message: describeError(error) })
        activationBoundary.dispose()
        activationBoundary = null
      }
      if (installed) {
        // Cordis lists already-created agents; a worker resumed while this
        // plugin was applying would otherwise miss both the pin and the guard.
        // Creation already happened, so a failure is recorded, not thrown.
        try {
          const existing = host.agents?.list?.()
          if (Array.isArray(existing)) {
            for (const agent of existing) {
              try {
                onAgentCreated({ agent })
              } catch (error) {
                // The agent was created before this plugin applied, so its
                // creation cannot be aborted. Fall back to the persisted pin
                // and record both failures when even that is impossible.
                const record = {
                  type: 'existing-agent-guard-failed',
                  id: agentIdOf(agent),
                  message: describeError(error),
                  pinned: false,
                }
                try {
                  record.pinned = bestEffortPin(policy, asObject(agent)?.session)
                } catch (pinError) {
                  record.pinError = describeError(pinError)
                  events.push({
                    type: 'existing-agent-pin-failed',
                    id: record.id,
                    message: record.pinError,
                  })
                }
                events.push(record)
              }
            }
          }
        } catch (error) {
          events.push({ type: 'existing-scan-failed', message: describeError(error) })
        }
      }
    }
  }

  /**
   * Removes the listener and every agent-scoped guard. What remains is the
   * persisted `workspace-write` event on each worker Session: a mode record,
   * not enforcement. A later privileged append could still widen it.
   */
  function dispose() {
    if (disposed) return
    disposed = true
    if (typeof unsubscribe === 'function') {
      const off = unsubscribe
      unsubscribe = undefined
      try {
        off()
      } catch (error) {
        events.push({ type: 'unsubscribe-failed', message: describeError(error) })
      }
    }
    for (const state of [...states].reverse()) {
      state.disposed = true
      cleanupState(state)
    }
    if (activationBoundary !== null) {
      const report = activationBoundary.dispose()
      activationBoundary = null
      if (report.restored === false && report.reason === 'superseded') {
        events.push({ type: 'service-restore-skipped', reason: report.reason })
      } else if (report.restored === false && report.reason === 'restore-failed') {
        events.push({
          type: 'service-restore-failed',
          reason: report.reason,
          message: report.error === undefined ? undefined : describeError(report.error),
        })
      }
    }
  }

  function diagnostics() {
    return {
      enabled,
      installed: installed && !disposed,
      mode: WORKER_SANDBOX_MODE,
      policy: policy === undefined ? 'missing' : 'present',
      attempted: pluginCounters.attempted,
      skippedRoot: pluginCounters.skippedRoot,
      enforced: states.filter(state => state.status === 'enforced').length,
      failed: states.filter(state => state.status === 'failed').length,
      activationBoundary: activationBoundary === null ? (enabled ? 'absent' : 'disabled') : 'installed',
      agents: states.map(diagnosticsRecord),
      events: events.slice(),
    }
  }

  return { dispose, diagnostics }
}
