import test from 'node:test'
import assert from 'node:assert/strict'
import { installWorkerSandbox, requestsSandboxEscalation } from '../src/worker-sandbox.js'

const ROOT = '/workspace/repo'

/**
 * A Session double whose `sandbox/mode` projection is the last appended event,
 * matching `dsh-sandbox-policy/src/session-mode.ts` (last event wins).
 */
function createSession({ id = 'session-1', origin = 'subagent', cwd = ROOT, mode = 'workspace-write' } = {}) {
  const events = []
  let persistedMode = mode
  const session = {
    id,
    header: { origin, cwd },
    events,
    get mode() {
      return persistedMode
    },
    append(type, payload) {
      if (session.appendError !== null) throw session.appendError
      events.push({ type, payload })
      if (type === 'sandbox/mode') persistedMode = payload.mode
    },
    appendError: null,
    /** Simulates the delegation policy seeding a child before agent/created. */
    seed(mode) {
      this.append('sandbox/mode', { mode, source: 'delegation' })
    },
  }
  return session
}

/** Service double faithful to `dsh-sandbox-policy`'s public surface. */
function createPolicy({ workspaceRoot = ROOT, resolveError = null } = {}) {
  return {
    calls: [],
    resolveError,
    overrideOf(session) {
      this.calls.push({ type: 'overrideOf', sessionId: session?.id })
      return session?.mode
    },
    resolve(request) {
      this.calls.push({ type: 'resolve', sessionId: request?.session?.id })
      if (this.resolveError !== null) throw this.resolveError
      return { mode: request?.session?.mode, workspaceRoot }
    },
  }
}

function createTools({ guardError = null } = {}) {
  const guards = []
  return {
    guards,
    guardError,
    guard(fn) {
      if (this.guardError !== null) throw this.guardError
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
    /** Run the registered guards like `dsh-tools/src/pipeline.ts:214-223`. */
    check(execution) {
      for (const guard of guards) {
        const result = guard(execution)
        if (result !== undefined) return result
      }
      return undefined
    },
  }
}

function createAgent({ id = 'worker-1', session, tools }) {
  const agentEffects = []
  const agent = {
    id,
    session,
    ctx: {
      tools,
      get(name) {
        return name === 'tools' ? tools : undefined
      },
      effect(callback, label) {
        const disposer = callback()
        agentEffects.push({ label, disposer })
        return { dispose: () => disposer?.() }
      },
    },
  }
  return { agent, agentEffects }
}

/** Local provider: `prepareContinuable` marks an in-process DSH backend. */
function createLocalProvider() {
  return {
    capabilities: { agentOptions: true },
    prepareContinuable() {
      return { kind: 'local' }
    },
  }
}

/** External provider: no `prepareContinuable`, so the service would `start`. */
function createExternalProvider() {
  return {
    capabilities: { agentOptions: true },
    start() {
      return { kind: 'external' }
    },
  }
}

/**
 * Minimal Subagents service (`dsh-tool-subagent/src/index.ts:326-333` calls
 * `startActivation`; `dsh-subagent/src/index.ts:267-291` resolves the backend
 * through `getProvider` and `prepareContinuable`).
 */
function createSubagents({
  providers = { spawn: createLocalProvider(), fork: createLocalProvider(), 'claude-code': createExternalProvider() },
  getProviderError = null,
} = {}) {
  const calls = { providers: [], activations: [] }
  const service = {
    calls,
    getProvider(name) {
      calls.providers.push(name)
      if (getProviderError !== null) throw getProviderError
      return providers[name]
    },
    async startActivation(spec) {
      calls.activations.push({ spec, receiver: this })
      return { kind: 'activation', spec, receiver: this }
    },
  }
  return service
}

function createPluginCtx({ sandboxPolicy, warn = [], agents, subagents = createSubagents() } = {}) {
  const listeners = []
  return {
    sandboxPolicy,
    agents,
    subagents,
    warn,
    logger: {
      warn(message) {
        warn.push(message)
      },
    },
    listeners,
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {
        const index = listeners.findIndex(entry => entry.listener === listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    emit(event, payload) {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.listener(payload)
      }
    },
  }
}

function setup({ policy = createPolicy(), tools = createTools(), session = createSession(), subagents = createSubagents() } = {}) {
  const ctx = createPluginCtx({ sandboxPolicy: policy, subagents })
  const worker = createAgent({ session, tools })
  const sandbox = installWorkerSandbox(ctx)
  return { ctx, policy, tools, worker, sandbox, subagents }
}

test('a root agent is never appended to, guarded, or counted as a worker', () => {
  const session = createSession({ origin: 'root', mode: 'danger-full-access' })
  const tools = createTools()
  const policy = createPolicy()
  policy.overrideOf = () => 'danger-full-access'
  policy.resolve = () => ({ mode: 'danger-full-access', workspaceRoot: ROOT })
  const ctx = createPluginCtx({ sandboxPolicy: policy })
  const root = createAgent({ id: 'root', session, tools })
  const sandbox = installWorkerSandbox(ctx)

  ctx.emit('agent/created', { agent: root.agent })

  assert.deepEqual(session.events, [])
  assert.equal(tools.guards.length, 0)
  assert.deepEqual(root.agentEffects, [])
  const diagnostics = sandbox.diagnostics()
  assert.equal(diagnostics.attempted, 0)
  assert.equal(diagnostics.skippedRoot, 1)
  assert.deepEqual(diagnostics.agents, [])
  sandbox.dispose()
})

test('a fresh worker inherits danger-full-access and is pinned to workspace-write last', () => {
  const session = createSession({ mode: 'workspace-write' })
  session.seed('danger-full-access')
  const { ctx, worker, tools, sandbox } = setup({ policy: createPolicy(), session })

  ctx.emit('agent/created', { agent: worker.agent })

  assert.deepEqual(session.events.map(event => event.payload.mode), [
    'danger-full-access',
    'workspace-write',
  ])
  assert.equal(session.events.at(-1).payload.source, 'delegation')
  assert.equal(session.mode, 'workspace-write')
  assert.equal(tools.guards.length, 1)
  assert.equal(sandbox.diagnostics().agents[0].status, 'enforced')
  sandbox.dispose()
})

test('a worker already at workspace-write gets no duplicate mode event', () => {
  const session = createSession({ mode: 'workspace-write' })
  const { ctx, worker, sandbox } = setup()

  ctx.emit('agent/created', { agent: worker.agent })

  assert.deepEqual(session.events, [])
  assert.equal(sandbox.diagnostics().agents[0].status, 'enforced')
  sandbox.dispose()
})

test('a resumed worker keeps the guard and does not duplicate the pin', () => {
  const session = createSession({ mode: 'workspace-write' })
  const policy = createPolicy()
  const ctx = createPluginCtx({ sandboxPolicy: policy })
  const sandbox = installWorkerSandbox(ctx)

  const first = createAgent({ id: 'worker-resume', session, tools: createTools() })
  ctx.emit('agent/created', { agent: first.agent })
  // Resume: a new agent object over the same Session projection.
  const resumedTools = createTools()
  const resumed = createAgent({ id: 'worker-resume', session, tools: resumedTools })
  ctx.emit('agent/created', { agent: resumed.agent })

  assert.equal(session.events.length, 0)
  assert.equal(resumedTools.guards.length, 1)
  assert.equal(resumedTools.check({ name: 'bash', arguments: { command: 'ls' } }), undefined)
  sandbox.dispose()
})

test('a failed append is recorded, leaves the worker fail-closed, and never throws out of the event', () => {
  const session = createSession({ mode: 'danger-full-access' })
  session.appendError = new Error('session log is closed')
  const { ctx, worker, tools, sandbox } = setup({ session })

  assert.doesNotThrow(() => ctx.emit('agent/created', { agent: worker.agent }))
  assert.match(tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason, /not enforced/)
  const diagnostics = sandbox.diagnostics()
  assert.equal(diagnostics.agents[0].status, 'failed')
  assert.equal(diagnostics.agents[0].failures[0].stage, 'mode-append')
  sandbox.dispose()
})

test('a throwing policy resolver leaves the worker fail-closed', () => {
  const policy = createPolicy({ resolveError: new Error('cwd is not under the workspace') })
  const { ctx, worker, tools, sandbox } = setup({ policy })

  ctx.emit('agent/created', { agent: worker.agent })

  assert.match(tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason, /sandbox policy failed/)
  const record = sandbox.diagnostics().agents[0]
  assert.equal(record.status, 'degraded')
  assert.equal(record.failures[0].stage, 'policy-resolve')
  sandbox.dispose()
})

test('a missing sandboxPolicy still appends the pin but denies every tool', () => {
  const session = createSession({ mode: 'danger-full-access' })
  const ctx = createPluginCtx({ sandboxPolicy: undefined })
  const worker = createAgent({ session, tools: createTools() })
  const sandbox = installWorkerSandbox(ctx)

  ctx.emit('agent/created', { agent: worker.agent })

  assert.equal(session.mode, 'workspace-write')
  assert.match(worker.agent.ctx.tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason, /unavailable/)
  assert.equal(sandbox.diagnostics().policy, 'missing')
  sandbox.dispose()
})

test('a guard registration failure aborts agent creation instead of allowing the worker', () => {
  const tools = createTools({ guardError: new Error('guard registry is closed') })
  const { ctx, worker, sandbox } = setup({ tools })

  assert.throws(() => ctx.emit('agent/created', { agent: worker.agent }), /guard registry is closed/)
  assert.equal(sandbox.diagnostics().agents[0].status, 'failed')
  assert.equal(sandbox.diagnostics().agents[0].guard, 'missing')
  sandbox.dispose()
})

test('the guard allows ordinary tools, rejects escalation arguments, and rejects a widened mode', () => {
  const { ctx, worker, tools, sandbox } = setup()

  ctx.emit('agent/created', { agent: worker.agent })

  assert.equal(tools.check({ name: 'bash', arguments: { command: 'ls' } }), undefined)
  assert.match(
    tools.check({ name: 'bash', arguments: { command: 'ls', sandbox_permissions: 'danger-full-access' } }).reason,
    /escalation/,
  )
  assert.match(
    tools.check({ name: 'bash', args: { command: 'ls', sandboxPermissions: 'workspace-write' } }).reason,
    /escalation/,
  )
  assert.equal(requestsSandboxEscalation({ arguments: { command: 'ls' } }), false)
  assert.equal(requestsSandboxEscalation({ arguments: null }), false)

  // The standing mode widens after the guard was installed: still denied.
  worker.agent.session.append('sandbox/mode', { mode: 'danger-full-access' })
  assert.match(tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason, /not workspace-write/)
  sandbox.dispose()
})

test('agent disposal and plugin unload both remove the guard, idempotently', () => {
  const { ctx, worker, tools, sandbox } = setup()
  ctx.emit('agent/created', { agent: worker.agent })
  assert.equal(tools.guards.length, 1)
  assert.equal(worker.agentEffects.length, 1)
  assert.equal(worker.agentEffects[0].label, 'multiagent-orchestrator:worker-sandbox:worker-1')

  worker.agentEffects[0].disposer()
  assert.equal(tools.guards.length, 0)
  worker.agentEffects[0].disposer()
  sandbox.dispose()
  sandbox.dispose()
  assert.equal(tools.guards.length, 0)
  assert.equal(ctx.listeners.length, 0)

  // A late event after unload is ignored instead of resurrecting the guard.
  const lateTools = createTools()
  const late = createAgent({ id: 'worker-late', session: createSession(), tools: lateTools })
  ctx.emit('agent/created', { agent: late.agent })
  assert.equal(lateTools.guards.length, 0)
})

test('diagnostics report ids, statuses and failures only', () => {
  const { ctx, worker, sandbox } = setup()
  ctx.emit('agent/created', { agent: worker.agent })

  const diagnostics = sandbox.diagnostics()
  assert.deepEqual(Object.keys(diagnostics).sort(), [
    'activationBoundary',
    'agents',
    'attempted',
    'enabled',
    'enforced',
    'events',
    'failed',
    'installed',
    'mode',
    'policy',
    'skippedRoot',
  ])
  assert.deepEqual(diagnostics.agents[0], {
    id: 'worker-1',
    status: 'enforced',
    guard: 'installed',
    workspaceRoot: ROOT,
  })
  const serialized = JSON.stringify(diagnostics)
  assert.doesNotMatch(serialized, /prompt|token|secret/i)
  sandbox.dispose()
})

test('enabled:false installs no listener', () => {
  const ctx = createPluginCtx({ sandboxPolicy: createPolicy() })
  const sandbox = installWorkerSandbox(ctx, { enabled: false })
  assert.equal(ctx.listeners.length, 0)
  assert.equal(sandbox.diagnostics().enabled, false)
  sandbox.dispose()
})

test('an existing worker whose guard registration fails still gets the persisted pin', () => {
  const session = createSession({ id: 'worker-existing' })
  session.seed('danger-full-access')
  const agent = createAgent({ id: 'worker-existing', session, tools: createTools({ guardError: new Error('too late') }) })
  const agents = { list: () => [agent.agent] }
  const ctx = createPluginCtx({ sandboxPolicy: createPolicy(), agents })

  const sandbox = installWorkerSandbox(ctx)

  assert.equal(session.mode, 'workspace-write')
  const diagnostics = sandbox.diagnostics()
  assert.equal(diagnostics.agents[0].status, 'failed')
  assert.equal(diagnostics.agents[0].guard, 'missing')
  const failure = diagnostics.events.find(entry => entry.type === 'existing-agent-guard-failed')
  assert.equal(failure.id, 'worker-existing')
  assert.equal(failure.pinned, true)
  assert.equal(diagnostics.events.some(entry => entry.type === 'existing-agent-pin-failed'), false)
  sandbox.dispose()
})

test('an existing worker whose guard and pin both fail records the double failure', () => {
  const session = createSession({ id: 'worker-existing' })
  session.seed('danger-full-access')
  session.appendError = new Error('transcript is read-only')
  const agent = createAgent({ id: 'worker-existing', session, tools: createTools({ guardError: new Error('too late') }) })
  const agents = { list: () => [agent.agent] }
  const ctx = createPluginCtx({ sandboxPolicy: createPolicy(), agents })

  const sandbox = installWorkerSandbox(ctx)

  assert.equal(session.mode, 'danger-full-access')
  const diagnostics = sandbox.diagnostics()
  const guardFailure = diagnostics.events.find(entry => entry.type === 'existing-agent-guard-failed')
  assert.equal(guardFailure.pinned, false)
  assert.match(guardFailure.pinError, /read-only/)
  const pinFailure = diagnostics.events.find(entry => entry.type === 'existing-agent-pin-failed')
  assert.equal(pinFailure.id, 'worker-existing')
  assert.match(pinFailure.message, /read-only/)
  sandbox.dispose()
})

test('the guard denies the known external-CLI tools and leaves other names to the service boundary', () => {
  const { ctx, tools, worker, sandbox } = setup()
  ctx.emit('agent/created', { agent: worker.agent })

  // Defense in depth for the two tool names the bundle ships.
  for (const name of ['subagent_claude_code', 'subagent_codex']) {
    const denial = tools.check({ name, arguments: {} })
    assert.match(denial.reason, /external CLI delegation/)
    assert.match(denial.reason, /not allowed for delegated workers/)
  }
  // Renamed or future providers are not guessed by name: they pass this guard
  // and are stopped by the `startActivation` service boundary below.
  for (const name of ['subagent', 'subagent_fork', 'delegate_many']) {
    assert.equal(tools.check({ name, arguments: { prompt: 'x' } }), undefined)
  }
  for (const name of ['subagent_gemini', 'subagent_acp', 'subagent-codex', 'acp_delegate']) {
    assert.equal(tools.check({ name, arguments: { prompt: 'x' } }), undefined)
  }
  assert.equal(tools.check({ name: 'bash', arguments: { command: 'ls' } }), undefined)
  assert.equal(tools.check({ name: 'list_subagent_models', arguments: {} }), undefined)

  const descendantSession = createSession({ id: 'worker-descendant' })
  const descendantTools = createTools()
  const descendant = createAgent({ id: 'worker-descendant', session: descendantSession, tools: descendantTools })
  ctx.emit('agent/created', { agent: descendant.agent })
  assert.match(
    descendantTools.check({ name: 'subagent_codex', arguments: {} }).reason,
    /external CLI delegation/,
  )
  assert.equal(descendantTools.check({ name: 'subagent_brand_new', arguments: {} }), undefined)
  assert.equal(descendantTools.check({ name: 'subagent', arguments: { prompt: 'x' } }), undefined)

  // The root has no worker guard at all, so the restriction cannot apply there.
  const rootSession = createSession({ origin: 'root' })
  const rootTools = createTools()
  const root = createAgent({ id: 'root', session: rootSession, tools: rootTools })
  ctx.emit('agent/created', { agent: root.agent })
  assert.equal(rootTools.guards.length, 0)
  assert.equal(sandbox.diagnostics().skippedRoot, 1)
  sandbox.dispose()
})

test('a workspace-write worker without a resolved workspace root is denied', () => {
  const policy = createPolicy()
  policy.resolve = () => ({ mode: 'workspace-write' })
  const tools = createTools()
  const { ctx, worker, sandbox } = setup({ policy, tools })

  ctx.emit('agent/created', { agent: worker.agent })

  assert.equal(worker.agent.session.mode, 'workspace-write')
  const denial = tools.check({ name: 'bash', arguments: { command: 'ls' } })
  assert.match(denial.reason, /workspace root is unavailable/)
  assert.equal(sandbox.diagnostics().agents[0].status, 'degraded')
  sandbox.dispose()
})

test('a workspace root that disappears or changes after installation is denied', () => {
  let root = ROOT
  const policy = createPolicy()
  policy.resolve = () => ({ mode: 'workspace-write', workspaceRoot: root })
  const tools = createTools()
  const { ctx, worker, sandbox } = setup({ policy, tools })

  ctx.emit('agent/created', { agent: worker.agent })
  assert.equal(tools.check({ name: 'bash', arguments: { command: 'ls' } }), undefined)

  root = undefined
  assert.match(
    tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason,
    /returned no workspace root/,
  )
  root = '/workspace/other'
  assert.match(
    tools.check({ name: 'bash', arguments: { command: 'ls' } }).reason,
    /workspace root changed/,
  )
  sandbox.dispose()
})

function activationSpec(parent, provider = 'spawn') {
  return { provider, parent, task: 'job', delivery: 'caller' }
}

test('the service boundary refuses external providers for a worker parent regardless of provider or tool name', async () => {
  const subagents = createSubagents()
  const { ctx, worker, sandbox } = setup({ subagents })
  ctx.emit('agent/created', { agent: worker.agent })

  // The provider list is the Host's configuration, not a name this module
  // knows: unknown external providers are refused before `start` runs.
  await assert.rejects(
    subagents.startActivation(activationSpec(worker.agent, 'claude-code')),
    /external CLI delegation is not allowed for delegated workers/,
  )
  await assert.rejects(
    subagents.startActivation(activationSpec(worker.agent, 'acme-cli')),
    /provider "acme-cli" is unavailable/,
  )
  await assert.rejects(
    subagents.startActivation(activationSpec(worker.agent, 'subagent_gemini')),
    /provider "subagent_gemini" is unavailable/,
  )
  assert.equal(subagents.calls.activations.length, 0)
  sandbox.dispose()
})

test('the service boundary leaves root parents untouched, including external providers', async () => {
  const subagents = createSubagents()
  const { sandbox } = setup({ subagents })
  const root = createAgent({ id: 'root', session: createSession({ origin: 'root' }) })
  const spec = activationSpec(root.agent, 'claude-code')

  const result = await subagents.startActivation(spec)

  assert.equal(subagents.calls.activations.length, 1)
  assert.equal(subagents.calls.activations[0].spec, spec)
  assert.equal(subagents.calls.activations[0].receiver, subagents)
  assert.equal(result.kind, 'activation')
  sandbox.dispose()
})

test('the service boundary passes local providers through with this, arguments and return preserved', async () => {
  const subagents = createSubagents()
  const { worker, sandbox } = setup({ subagents })
  const spec = activationSpec(worker.agent, 'spawn')

  const result = await subagents.startActivation(spec)

  assert.equal(subagents.calls.providers[0], 'spawn')
  assert.equal(subagents.calls.activations.length, 1)
  assert.equal(subagents.calls.activations[0].spec, spec)
  assert.equal(subagents.calls.activations[0].receiver, subagents)
  assert.equal(result.receiver, subagents)
  assert.equal(result.spec, spec)
  sandbox.dispose()
})

test('the service boundary fails closed when the provider lookup throws', async () => {
  const subagents = createSubagents({ getProviderError: new Error('registry unavailable') })
  const { worker, sandbox } = setup({ subagents })

  await assert.rejects(
    subagents.startActivation(activationSpec(worker.agent, 'spawn')),
    /delegation provider lookup failed \(registry unavailable\)/,
  )
  assert.equal(subagents.calls.activations.length, 0)
  sandbox.dispose()
})

test('disposing restores the original method but never overwrites a later foreign patch', async () => {
  const subagents = createSubagents()
  const original = subagents.startActivation
  const first = setup({ subagents })
  assert.notEqual(subagents.startActivation, original)
  first.sandbox.dispose()
  assert.equal(subagents.startActivation, original)
  assert.equal(await subagents.startActivation(activationSpec({}, 'spawn')).then(r => r.kind), 'activation')

  const second = setup({ subagents })
  const foreign = async function foreignStartActivation() {
    return { kind: 'foreign' }
  }
  subagents.startActivation = foreign
  second.sandbox.dispose()
  assert.equal(subagents.startActivation, foreign)
  assert.equal(second.sandbox.diagnostics().activationBoundary, 'absent')
  assert.equal(
    second.sandbox.diagnostics().events.some(entry => entry.type === 'service-restore-skipped'),
    true,
  )
})

test('disposing exposes a prototype startActivation again', () => {
  class PrototypeSubagents {
    async startActivation(spec) {
      return { spec }
    }

    getProvider() {
      return createLocalProvider()
    }
  }
  const subagents = new PrototypeSubagents()
  const protoMethod = PrototypeSubagents.prototype.startActivation
  const { sandbox } = setup({ subagents })
  assert.equal(Object.hasOwn(subagents, 'startActivation'), true)
  assert.notEqual(subagents.startActivation, protoMethod)

  sandbox.dispose()

  assert.equal(Object.hasOwn(subagents, 'startActivation'), false)
  assert.equal(subagents.startActivation, protoMethod)
})

test('a frozen service method makes installation throw instead of pretending to guard', () => {
  const subagents = createSubagents()
  Object.defineProperty(subagents, 'startActivation', {
    value: subagents.startActivation,
    writable: false,
    configurable: false,
  })
  const ctx = createPluginCtx({ subagents })

  assert.throws(
    () => installWorkerSandbox(ctx),
    /cannot install the startActivation boundary/,
  )
  assert.equal(ctx.listeners.length, 0)
})

test('a worker activation without a provider lookup still fails closed', async () => {
  const subagents = {
    async startActivation() {
      throw new Error('must not run')
    },
  }
  const { worker, sandbox } = setup({ subagents })
  await assert.rejects(
    subagents.startActivation(activationSpec(worker.agent, 'spawn')),
    /delegation provider lookup is unavailable for delegated workers/,
  )
  sandbox.dispose()
})

test('a service without startActivation stays unavailable and never reports installed', () => {
  const ctx = createPluginCtx({ subagents: { getProvider() {} } })
  const sandbox = installWorkerSandbox(ctx)
  const diagnostics = sandbox.diagnostics()
  assert.equal(diagnostics.installed, false)
  assert.equal(diagnostics.activationBoundary, 'absent')
  assert.equal(diagnostics.events.some(entry => entry.type === 'service-unavailable'), true)
  sandbox.dispose()
})
