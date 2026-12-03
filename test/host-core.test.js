import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  apply,
  Config,
  createCoreRuntime,
  createSetupIntegration,
  inject,
  installHostExtensions,
  installPromptSections,
  MODEL_TOOL_NAMES,
  name as pluginName,
  resolveAgentRepoRoot,
  SUBAGENT_TOOL_PROVIDER,
} from '../index.js';
import { ROOT_PROMPT, WORKER_PROMPT } from '../src/prompts.js';
import { ROUTE_CODES } from '../src/route-facts.js';
import { SETUP_NAMESPACES } from '../src/setup-service.js';

const EXPECTED_STATE_VERSION = 1;
const PARENT_ID = 'parent-1';

const FLASH = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-flash' });
const PRO = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-pro' });
const DISALLOWED = Object.freeze({ provider: 'third-provider', model: 'third-model' });

const tick = () => new Promise((resolve) => {
  setImmediate(resolve);
});

// The plugin reads DMA_PROMPTS directly. Never let a test leak it into the
// next one (or into the developer's shell), and never let an ambient value
// change what these tests observe.
const ORIGINAL_DMA_PROMPTS = process.env.DMA_PROMPTS;

beforeEach(() => {
  delete process.env.DMA_PROMPTS;
});

afterEach(() => {
  if (ORIGINAL_DMA_PROMPTS === undefined) delete process.env.DMA_PROMPTS;
  else process.env.DMA_PROMPTS = ORIGINAL_DMA_PROMPTS;
});

/**
 * Faithful slice of the rc.5 projection registry: `register` resolves to a
 * handle whose `stateOf(session)` returns the Session's folded policy. A
 * failing registration rejects the returned promise, mirroring a registry that
 * refuses to share the key.
 * @param {{ policyFor?: (session: object) => unknown, failure?: Error }} [options]
 */
function createProjectionService({ policyFor = () => null, failure } = {}) {
  const calls = { register: [], stateOf: [], dispose: 0 };
  const service = {
    register(definition) {
      calls.register.push(definition);
      if (failure !== undefined) return Promise.reject(failure);
      return Promise.resolve({
        stateOf(session) {
          calls.stateOf.push(session);
          return policyFor(session);
        },
        async dispose() {
          calls.dispose += 1;
        },
      });
    },
  };
  return { service, calls };
}

/** @param {Map<string, object[]>} policies Session id to folded route policy. */
function policyMap(policies) {
  return (session) => policies.get(session?.id) ?? null;
}

/** Subagents service whose original `startActivation` lives on the prototype. */
class PrototypeSubagents {
  constructor(provider = { capabilities: { agentOptions: true } }) {
    this.provider = provider;
    this.calls = { original: [], provider: [] };
  }

  async startActivation(spec) {
    this.calls.original.push({ spec, receiver: this });
    return { activated: spec };
  }

  getProvider(backend) {
    this.calls.provider.push(backend);
    return this.provider;
  }
}

/** Subagents service that already owns a non-default `startActivation` descriptor. */
function createOwnSubagents() {
  const calls = { original: [], provider: [] };
  const original = async function originalStartActivation(spec) {
    calls.original.push({ spec, receiver: this });
    return { activated: spec };
  };
  const subagents = {
    getProvider(backend) {
      calls.provider.push(backend);
      return { capabilities: { agentOptions: true } };
    },
  };
  Object.defineProperty(subagents, 'startActivation', {
    value: original,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  return { subagents, original, calls };
}

function createLlm() {
  const calls = { resolveCallConfig: [], current: 0 };
  return {
    calls,
    async resolveCallConfig(route, signal) {
      calls.resolveCallConfig.push({ route: { ...route }, signal });
      return { route };
    },
    current() {
      calls.current += 1;
      throw new Error('llm.current() is private and must not be called');
    },
  };
}

function createLogger() {
  const entries = [];
  const logger = {};
  for (const level of ['info', 'warn', 'error']) {
    logger[level] = (event, payload) => {
      entries.push({ level, event, payload });
    };
  }
  return { logger, entries };
}

/**
 * Minimal Host context. Every service the runtime must not use is booby
 * trapped: `tools.register`, `tools.schemas`, `settings.current` and
 * `llm.current` throw if touched, so an accidental side channel fails loudly.
 */
function createCtx({
  projection = createProjectionService(),
  subagents,
  llm = createLlm(),
  logger = createLogger(),
  config,
  settings,
} = {}) {
  const listeners = [];
  const calls = {
    on: [],
    toolsRegister: 0,
    toolsSchemas: 0,
    settingsCurrent: 0,
  };
  const ctx = {
    sessionProjections: projection.service,
    subagents,
    llm,
    logger: logger.logger,
    config,
    on(event, listener) {
      calls.on.push({ event, listener });
      listeners.push({ event, listener });
      return () => {
        const index = listeners.findIndex(entry => entry.listener === listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event, payload) {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.listener(payload);
      }
    },
    tools: {
      register() {
        calls.toolsRegister += 1;
        throw new Error('tools.register must not be called');
      },
      schemas() {
        calls.toolsSchemas += 1;
        throw new Error('tools.schemas must not be called');
      },
    },
    settings: settings ?? {
      current() {
        calls.settingsCurrent += 1;
        throw new Error('settings.current() is private and must not be called');
      },
    },
  };
  return { ctx, projection, listeners, calls, logger, llm };
}

function createRuntimeFixture(options = {}) {
  const subagents = options.subagents ?? new PrototypeSubagents();
  const fixture = createCtx({ ...options, subagents });
  const runtime = createCoreRuntime(fixture.ctx, options.config);
  return { ...fixture, runtime, subagents };
}

/**
 * Settings service shaped like the three setup namespaces. Only the
 * descriptors a test asks for are returned, so a missing worker descriptor is
 * a real absence rather than an empty object.
 */
function createRuntimeSettings({
  enabled,
  allowedModels = [FLASH],
  defaultWorkerReasoningEffort,
} = {}) {
  const descriptors = [];
  if (enabled !== undefined) {
    descriptors.push({ ns: SUB_NS, value: { enabled, allowedModels } });
  }
  if (defaultWorkerReasoningEffort !== undefined) {
    descriptors.push({
      ns: WORKER_NS,
      value: { defaultWorkerReasoningEffort, legacyNote: 'must not leak' },
    });
  }
  return {
    describe() {
      return descriptors;
    },
  };
}

function activationSpec({ parent = { id: PARENT_ID }, agentOptions, ...rest } = {}) {
  return {
    provider: 'spawn',
    label: 'task',
    delivery: 'parent',
    signal: new AbortController().signal,
    ...(parent === null ? {} : { parent }),
    ...(agentOptions === undefined ? {} : { agentOptions }),
    ...rest,
  };
}

function createPromptContext({ config } = {}) {
  const listeners = [];
  const logger = createLogger();
  const ctx = {
    config,
    logger: logger.logger,
    on(event, listener) {
      listeners.push({ event, listener });
      return () => {
        const index = listeners.findIndex(entry => entry.listener === listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event, payload) {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.listener(payload);
      }
    },
  };
  return { ctx, listeners, logger };
}

function createPromptAgent({
  id = 'agent-1',
  origin = 'root',
  sectionOrder = 100,
  orderThrows = false,
  sectionThrows = false,
} = {}) {
  const sections = [];
  const effects = [];
  const agent = {
    id,
    session: { id, header: { origin } },
    ctx: {
      systemPrompt: {
        getSectionOrder() {
          if (orderThrows) throw new Error('prompt section order unavailable');
          return sectionOrder;
        },
        section(definition) {
          if (sectionThrows) throw new Error('prompt section plugin unavailable');
          sections.push(definition);
          return { dispose() {} };
        },
      },
      effect(callback, label) {
        effects.push({ label });
        return callback();
      },
    },
  };
  return { agent, sections, effects };
}

const ROOT_NS = SETUP_NAMESPACES.ROOT;
const SUB_NS = SETUP_NAMESPACES.SUBAGENT;
const WORKER_NS = SETUP_NAMESPACES.WORKER;
const HTTP_URL = 'http://127.0.0.1:53122/api/multiagent-orchestrator';

/**
 * Host slice that `createSetupIntegration` consumes: three settings namespaces,
 * the default-model manager, an editor, an agent registry, the llm service, and
 * an owner-only fetch registry. Descriptor values deliberately carry junk so
 * the readback normalization is exercised rather than assumed.
 */
function createSetupHost() {
  const calls = [];
  const settings = {
    describe() {
      return [
        {
          ns: ROOT_NS,
          revision: 7,
          value: {
            provider: 'deepseek-account',
            model: 'deepseek-pro',
            reasoningEffort: 'high',
            temperature: 0.2,
            apiKey: 'sk-root-must-not-surface',
          },
          base: { provider: 'deepseek-account', model: 'deepseek-flash' },
          user: { model: 'deepseek-pro' },
        },
        {
          ns: SUB_NS,
          revision: 3,
          value: {
            enabled: true,
            allowedModels: [FLASH, { provider: 'incomplete' }],
            note: 'must not surface',
          },
          base: { enabled: false, allowedModels: [] },
          user: { enabled: true },
        },
        {
          ns: WORKER_NS,
          revision: 5,
          value: {
            defaultWorkerReasoningEffort: 'medium',
            legacyWorkerNote: 'must not surface',
          },
          base: {},
          user: { defaultWorkerReasoningEffort: 'medium' },
        },
      ];
    },
    async update(...args) {
      calls.push({ method: 'update', args });
    },
  };
  const agentDefaultModel = {
    currentSelection() {
      return {
        provider: 'deepseek-account',
        model: 'deepseek-pro',
        reasoningEffort: 'high',
        temperature: 0.2,
      };
    },
  };
  const configEditor = {
    async edit() {
      calls.push({ method: 'edit' });
    },
  };
  const agents = {
    get() {
      calls.push({ method: 'agents.get' });
      return undefined;
    },
  };
  const connection = {
    fetch: {
      register() {
        calls.push({ method: 'fetch.register' });
        return () => {};
      },
    },
  };
  const ctx = {
    settings,
    llm: createLlm(),
    agentDefaultModel,
    configEditor,
    agents,
    connection,
    sessionProjections: createProjectionService().service,
    logger: createLogger().logger,
  };
  return { ctx, calls };
}

/** A Session record in one of the shapes `snapshotSessionUsage` accepts. */
function usageSession(id, tokenUsage) {
  return { id, projections: { tokenUsage } };
}

const ZERO_TOKENS = Object.freeze({
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
});

/**
 * Apply fixture whose `effect` mirrors Cordis' contract: the callback runs at
 * registration time and its return value is stored as the disposer, never
 * invoked. HTTP and projection teardown both record their order. Agents are
 * exposed through the `agents` service (Cordis lists existing agents there)
 * and `agent/created` can be emitted because the Host integration subscribes
 * to it.
 */
function createApplyFixture({
  httpDisposeError,
  runtimeDisposeError,
  agents = [],
  services = {},
} = {}) {
  const events = [];
  const effects = [];
  const listeners = [];
  let registeredRoute = null;
  const subagents = new PrototypeSubagents();
  const llm = createLlm();
  const logger = createLogger();
  const projection = {
    register() {
      return Promise.resolve({
        stateOf() {
          return null;
        },
        async dispose() {
          events.push('runtime.dispose');
          if (runtimeDisposeError !== undefined) throw runtimeDisposeError;
        },
      });
    },
  };
  const connection = {
    fetch: {
      register(route) {
        events.push('http.register');
        registeredRoute = route;
        return async () => {
          events.push('http.dispose');
          if (httpDisposeError !== undefined) throw httpDisposeError;
        };
      },
    },
  };
  const ctx = {
    fiber: {},
    reflect: { store: {} },
    sessionProjections: projection,
    subagents,
    llm,
    logger: logger.logger,
    connection,
    agents: { list: () => agents },
    get(name) {
      return services[name];
    },
    on(event, listener) {
      listeners.push({ event, listener });
      return () => {
        const index = listeners.findIndex(entry => entry.listener === listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event, payload) {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.listener(payload);
      }
    },
    effect(callback, label) {
      const disposer = callback();
      effects.push({ label, disposer });
      return { dispose: () => disposer() };
    },
  };
  return {
    ctx,
    subagents,
    projection,
    effects,
    events,
    logger,
    listeners,
    get registeredRoute() {
      return registeredRoute;
    },
  };
}

/** The core teardown effect, which is no longer necessarily effects[0]. */
function coreEffect(fixture) {
  const effect = fixture.effects.find(entry => entry.label === 'multiagent-orchestrator:core');
  assert.notEqual(effect, undefined, 'apply registered the core teardown effect');
  return effect;
}

/**
 * Root-agent tool fixture: `agent.ctx.tools.register` records definitions and
 * returns an unregister function, `agent.ctx.get()` exposes the fs/subprocess
 * services, and `agent.ctx.effect()` captures the agent-scope cleanup.
 */
function createHostAgent({
  id = 'agent-1',
  origin = 'root',
  rejectAt = null,
  appendError = null,
  services = {},
} = {}) {
  const calls = [];
  const disposed = [];
  const definitions = new Map();
  const agentEffects = [];
  const guards = [];
  const appendEvents = [];
  const available = {
    fs: { service: 'fs' },
    subprocess: { service: 'subprocess' },
    ...services,
  };
  const tools = {
    register(definition) {
      calls.push(definition.name);
      if (rejectAt !== null && calls.length === rejectAt) {
        throw new Error(`tool registry rejected ${definition.name}`);
      }
      definitions.set(definition.name, definition);
      return () => {
        disposed.push(definition.name);
      };
    },
    guard(guard) {
      guards.push(guard);
      return () => {
        const index = guards.indexOf(guard);
        if (index >= 0) guards.splice(index, 1);
      };
    },
  };
  const session = {
    id,
    header: { origin, cwd: '/workspace/repo' },
    append(type, payload) {
      if (appendError !== null) throw appendError;
      appendEvents.push({ type, payload });
    },
  };
  const agentCtx = {
    tools,
    get(name) {
      if (name === 'tools') return tools;
      return available[name];
    },
    effect(callback, label) {
      const disposer = callback();
      agentEffects.push({ label, disposer });
      return { dispose: () => disposer?.() };
    },
  };
  return {
    agent: { id, session, ctx: agentCtx },
    calls,
    disposed,
    definitions,
    agentEffects,
    guards,
    appendEvents,
  };
}

/** Minimal Host context for the extensions: agents service, events, effects. */
function createExtensionsFixture({
  agents = [],
  logger = createLogger(),
  subagents = createOwnSubagents().subagents,
  services = {},
} = {}) {
  const listeners = [];
  const effects = [];
  const intervals = [];
  const ctx = {
    fiber: {},
    subagents,
    logger: logger.logger,
    agents: { list: () => agents },
    reflect: { store: {} },
    get(name) {
      return services[name];
    },
    on(event, listener) {
      listeners.push({ event, listener });
      return () => {
        const index = listeners.findIndex(entry => entry.listener === listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event, payload) {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.listener(payload);
      }
    },
    effect(callback, label) {
      const disposer = callback();
      effects.push({ label, disposer });
      return { dispose: () => disposer?.() };
    },
    interval(fire, ms) {
      const handle = {
        fire,
        ms,
        disposed: false,
        dispose() {
          this.disposed = true;
        },
      };
      intervals.push(handle);
      return handle;
    },
  };
  return { ctx, listeners, effects, intervals, logger };
}

function failEventBusAfter(fixture, allowed) {
  const original = fixture.ctx.on;
  let calls = 0;
  fixture.ctx.on = (event, listener, options) => {
    calls += 1;
    if (calls > allowed) throw new Error('event bus unavailable');
    return original(event, listener, options);
  };
}

const EXPECTED_MODEL_TOOLS = ['code_probe', 'verify', 'delegate_many', 'wait_children'];

test('Config keeps the 0.2.0 fields and freezes the 0.3.0 integration switches', () => {
  assert.deepEqual(Config({}).get(), {
    prompts: true,
    defaultWorkerReasoningEffort: '',
    handoffAtTokens: 500000,
    modelTools: true,
    watchdog: true,
    watchdogIntervalMs: 30000,
    watchdogStallMs: 300000,
    watchdogNotify: false,
  });
  assert.equal(Config({ prompts: false, modelTools: false, watchdog: false }).get().modelTools, false);
  assert.equal(Config({ watchdogNotify: true }).get().watchdogNotify, true);
});

test('a root agent receives exactly the four model tools on its own ctx', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: root.agent });

  assert.deepEqual(root.calls, EXPECTED_MODEL_TOOLS);
  assert.deepEqual([...root.definitions.keys()], EXPECTED_MODEL_TOOLS);
  assert.deepEqual([...MODEL_TOOL_NAMES], EXPECTED_MODEL_TOOLS);
  assert.equal(SUBAGENT_TOOL_PROVIDER, 'spawn');

  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelToolsAdded, 4);
  assert.deepEqual(diagnostics.modelTools.toolNames, EXPECTED_MODEL_TOOLS);
  assert.deepEqual(diagnostics.modelTools.perTool, {
    code_probe: 1,
    verify: 1,
    delegate_many: 1,
    wait_children: 1,
  });
  assert.equal(diagnostics.modelTools.attempted, 1);
  assert.equal(diagnostics.modelTools.failed, 0);
  assert.equal(diagnostics.modelTools.duplicates, 0);
  assert.equal(diagnostics.modelTools.skippedWorkers, 0);
  assert.equal(diagnostics.modelTools.provider, SUBAGENT_TOOL_PROVIDER);
  assert.deepEqual(diagnostics.modelTools.agents, [
    { agentId: 'agent-1', tools: EXPECTED_MODEL_TOOLS },
  ]);
  assert.deepEqual(diagnostics.modelTools.failures, []);
  assert.equal(diagnostics.modelTools.disposed, false);
  assert.equal(root.agentEffects.length, 1);
  assert.equal(root.agentEffects[0].label, 'multiagent-orchestrator:model-tools:agent-1');
  assert.equal(diagnostics.watchdog.installed, true);
  assert.equal(diagnostics.watchdog.enabled, true);
  assert.equal(diagnostics.watchdog.intervalMs, 30000);
  assert.equal(diagnostics.watchdog.stallMs, 300000);
  assert.equal(diagnostics.watchdog.notify, false);
  // P2 wiring: the read-only diagnostics consume the Session header cwd,
  // default handoff threshold, and exact pruner target without new tools.
  assert.equal(diagnostics.p2.cwd.agents.length, 1);
  assert.equal(diagnostics.p2.cwd.agents[0].workspaceSource, 'session.header.cwd');
  assert.equal(diagnostics.p2.cwd.agents[0].workspace, '/workspace/repo');
  assert.equal(diagnostics.p2.cwd.hostCwdFallback, false);
  assert.equal(diagnostics.p2.handoff.thresholdTokens, 500000);
  assert.equal(diagnostics.p2.handoff.thresholdSource, 'default');
  assert.equal(diagnostics.p2.pruner.target.id, 'tool-result-pruner');
  assert.equal(fixture.intervals.length, 1);
  assert.equal(fixture.intervals[0].ms, 30000);

  extensions.dispose();
});

test('delegate_many calls the route-locked subagents service with the real spawn provider', async () => {
  const activations = [];
  const subagents = {
    async startActivation(spec) {
      activations.push({ spec, receiver: this });
      return {
        activated: { runId: 'run-1', name: spec.name ?? 'child-1' },
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        async dispose() {},
      };
    },
  };
  const fixture = createExtensionsFixture({ subagents });
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});
  fixture.ctx.emit('agent/created', { agent: root.agent });

  const delegate = root.definitions.get('delegate_many');
  const result = await delegate.execute(
    { tasks: [{ description: 'task one', prompt: 'do the task' }] },
    { agent: root.agent, signal: new AbortController().signal },
  );

  assert.equal(activations.length, 1);
  assert.equal(activations[0].receiver, subagents);
  assert.equal(activations[0].spec.provider, 'spawn');
  assert.equal(activations[0].spec.delivery, 'caller');
  assert.equal(activations[0].spec.parent, root.agent);
  assert.equal(result.total, 1);
  assert.equal(result.started.length, 1);
  extensions.dispose();
});

test('worktree batches resolve their repo root from the root Session workspace', () => {
  const fromHeader = resolveAgentRepoRoot({
    session: { id: 'root-session', header: { origin: 'root', cwd: '/workspace/repo' } },
    ctx: {},
  });
  assert.equal(fromHeader, '/workspace/repo');

  const live = {
    get(session) {
      assert.equal(session.id, 'root-session');
      return '/workspace/live';
    },
  };
  const fromLiveProjection = resolveAgentRepoRoot(
    { session: { id: 'root-session', header: { origin: 'root', cwd: '/workspace/stale' } }, ctx: {} },
    { get: (name) => (name === 'workingDirectory' ? live : undefined) },
  );
  assert.equal(fromLiveProjection, '/workspace/live');
  assert.equal(resolveAgentRepoRoot({ session: { id: 'root-session', header: {} }, ctx: {} }), '');

  // Host wiring: delegation gets the resolver and the spawn-env capability, and
  // the repo root never falls back to the DSH desktop process cwd.
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(source, /repoRoot: \(\) => resolveAgentRepoRoot\(agent, agentCtx\)/);
  assert.match(source, /subprocessEnv: true/);
  assert.doesNotMatch(source, /process\.cwd\(\)/);
});

test('worker agents never receive model tools', () => {
  const fixture = createExtensionsFixture();
  const worker = createHostAgent({ id: 'worker-1', origin: 'subagent' });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: worker.agent });

  assert.deepEqual(worker.calls, []);
  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelToolsAdded, 0);
  assert.equal(diagnostics.modelTools.skippedWorkers, 1);
  assert.deepEqual(diagnostics.modelTools.agents, []);
  extensions.dispose();
});

test('a duplicate agent/created event never registers a second time', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: root.agent });
  fixture.ctx.emit('agent/created', { agent: root.agent });

  assert.deepEqual(root.calls, EXPECTED_MODEL_TOOLS);
  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelToolsAdded, 4);
  assert.equal(diagnostics.modelTools.duplicates, 1);
  assert.equal(diagnostics.modelTools.attempted, 1);
  extensions.dispose();
});

test('existing root agents are registered once and worker agents are skipped', () => {
  const root = createHostAgent({ id: 'root-existing' });
  const worker = createHostAgent({ id: 'worker-existing', origin: 'subagent' });
  const fixture = createExtensionsFixture({ agents: [root.agent, worker.agent] });
  const extensions = installHostExtensions(fixture.ctx, {});

  assert.deepEqual(root.calls, EXPECTED_MODEL_TOOLS);
  assert.deepEqual(worker.calls, []);
  assert.equal(extensions.diagnostics().modelTools.skippedWorkers, 1);
  extensions.dispose();
});

test('every worker is pinned to workspace-write and receives a fail-closed guard', () => {
  const fixture = createExtensionsFixture();
  const worker = createHostAgent({ id: 'worker-1', origin: 'subagent' });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: worker.agent });

  assert.deepEqual(worker.appendEvents, [
    { type: 'sandbox/mode', payload: { mode: 'workspace-write', source: 'delegation' } },
  ]);
  assert.equal(worker.guards.length, 1);
  // No sandboxPolicy service in this fixture, so the guard denies instead of
  // letting the worker run unconfined.
  const denial = worker.guards[0]({ name: 'bash', arguments: { command: 'ls' } });
  assert.match(denial.reason, /sandbox policy is unavailable/);

  const sandbox = extensions.diagnostics().workerSandbox;
  assert.equal(sandbox.enabled, true);
  assert.equal(sandbox.installed, true);
  assert.equal(sandbox.policy, 'missing');
  assert.deepEqual(sandbox.agents.map(entry => [entry.id, entry.status, entry.guard]), [
    ['worker-1', 'degraded', 'installed'],
  ]);

  extensions.dispose();
  assert.equal(worker.guards.length, 0);
});

test('the worker guard allows ordinary calls, denies escalations and a widened mode', () => {
  let mode = 'workspace-write';
  const policy = {
    overrideOf: () => mode,
    resolve: () => ({ mode, workspaceRoot: '/workspace/repo' }),
  };
  const fixture = createExtensionsFixture({ services: { sandboxPolicy: policy } });
  const worker = createHostAgent({ id: 'worker-2', origin: 'subagent' });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: worker.agent });
  const guard = worker.guards[0];

  assert.equal(guard({ name: 'bash', arguments: { command: 'ls' } }), undefined);
  assert.match(
    guard({ name: 'bash', arguments: { command: 'ls', sandbox_permissions: 'danger-full-access' } }).reason,
    /escalation/,
  );

  mode = 'danger-full-access';
  assert.match(guard({ name: 'bash', arguments: { command: 'ls' } }).reason, /not workspace-write/);

  extensions.dispose();
  assert.equal(worker.guards.length, 0);
});

test('the worker guard denies external-CLI delegation but roots and in-process delegation stay open', () => {
  const policy = {
    overrideOf: () => 'workspace-write',
    resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace/repo' }),
  };
  const fixture = createExtensionsFixture({ services: { sandboxPolicy: policy } });
  const root = createHostAgent({ id: 'root-external' });
  const worker = createHostAgent({ id: 'worker-external', origin: 'subagent' });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: worker.agent });
  fixture.ctx.emit('agent/created', { agent: root.agent });
  const guard = worker.guards[0];

  for (const name of ['subagent_claude_code', 'subagent_codex']) {
    assert.match(guard({ name, arguments: {} }).reason, /external CLI delegation/);
  }
  assert.equal(guard({ name: 'subagent', arguments: { prompt: 'x' } }), undefined);
  assert.equal(guard({ name: 'subagent_fork', arguments: { prompt: 'x' } }), undefined);
  // The root receives no guard, so the worker-only tool restriction is absent.
  assert.equal(root.guards.length, 0);
  assert.equal(extensions.diagnostics().workerSandbox.skippedRoot, 1);

  extensions.dispose();
});

test('the worker sandbox is installed independently of model tools and the watchdog', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent({ id: 'root-off' });
  const worker = createHostAgent({ id: 'worker-off', origin: 'subagent' });
  const extensions = installHostExtensions(fixture.ctx, {
    modelTools: false,
    watchdog: false,
  });

  fixture.ctx.emit('agent/created', { agent: root.agent });
  fixture.ctx.emit('agent/created', { agent: worker.agent });

  assert.deepEqual(root.calls, []);
  assert.equal(worker.guards.length, 1);
  assert.equal(worker.appendEvents.length, 1);
  assert.equal(extensions.diagnostics().workerSandbox.enabled, true);
  assert.equal(extensions.diagnostics().modelTools.enabled, false);
  extensions.dispose();
  assert.equal(worker.guards.length, 0);
});

test('the removed restrictWorkerSandbox config cannot disable the worker guard', () => {
  const fixture = createExtensionsFixture();
  const worker = createHostAgent({ id: 'worker-config-false', origin: 'subagent' });
  // No public switch exists any more: an unknown config value is ignored.
  const extensions = installHostExtensions(fixture.ctx, { restrictWorkerSandbox: false });

  fixture.ctx.emit('agent/created', { agent: worker.agent });

  assert.deepEqual(worker.appendEvents.map(event => event.payload.mode), ['workspace-write']);
  assert.equal(worker.guards.length, 1);
  assert.equal(extensions.diagnostics().workerSandbox.enabled, true);
  assert.equal(Object.hasOwn(Config({}).get(), 'restrictWorkerSandbox'), false);
  extensions.dispose();
  assert.equal(worker.guards.length, 0);
});

test('a worker sandbox that cannot observe agents fails setup instead of exposing model tools', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  failEventBusAfter(fixture, 2);

  assert.throws(
    () => installHostExtensions(fixture.ctx, {}),
    /worker sandbox is not installed/,
  );
  // The hard boundary is checked before any model tool exists, so a root that
  // appears afterwards must not receive tools from a half-installed plugin.
  assert.deepEqual(root.calls, []);
});

test('a worker sandbox that cannot observe agents still fails closed when logging also fails', () => {
  const fixture = createExtensionsFixture();
  failEventBusAfter(fixture, 2);
  fixture.ctx.logger = {
    warn() {
      throw new Error('logger is down');
    },
  };

  assert.throws(
    () => installHostExtensions(fixture.ctx, {}),
    /worker sandbox is not installed/,
  );
});

test('apply rejects when the worker sandbox is required but unavailable', async () => {
  const fixture = createApplyFixture();
  const root = createHostAgent();
  fixture.ctx.agents = { list: () => [root.agent] };
  failEventBusAfter(fixture, 2);

  await assert.rejects(apply(fixture.ctx, { prompts: false }), /worker sandbox is not installed/);
  assert.deepEqual(root.calls, []);
  assert.equal(fixture.registeredRoute, null);
  assert.ok(fixture.events.includes('runtime.dispose'));
});

test('the integration switches disable model tools and the watchdog', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {
    modelTools: false,
    watchdog: false,
  });

  fixture.ctx.emit('agent/created', { agent: root.agent });

  assert.deepEqual(root.calls, []);
  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelTools.enabled, false);
  assert.equal(diagnostics.modelToolsAdded, 0);
  assert.equal(diagnostics.watchdog.enabled, false);
  assert.equal(diagnostics.watchdog.installed, true);
  // The worker sandbox stays installed independently of the model tools.
  assert.equal(fixture.listeners.length, 3);
  assert.equal(diagnostics.workerSandbox.enabled, true);
  extensions.dispose();
  assert.equal(fixture.listeners.length, 0);
});

test('host extensions install the preset compaction overlay and expose its diagnostics', () => {
  const fixture = createExtensionsFixture();
  // A real Cordis context always has a fiber; the overlay deliberately refuses
  // to claim installation on bare test doubles.
  fixture.ctx.fiber = {};
  const extensions = installHostExtensions(fixture.ctx, {
    modelTools: false,
    watchdog: false,
  });

  const overlay = extensions.diagnostics().compactionOverlay;
  assert.equal(overlay.installed, true);
  assert.equal(overlay.error, null);
  assert.equal(overlay.overlays, 0);
  assert.equal(overlay.disabledRows, 0);
  assert.equal(overlay.neutralized, 0);
  assert.equal(overlay.storeActive, 0);
  assert.equal(overlay.storePatched, 0);
  assert.equal(overlay.storePending, 0);
  assert.equal(overlay.storeAvailable, true);
  assert.equal(overlay.failures, 0);
  assert.equal(overlay.healthy, true);
  assert.equal(fixture.listeners.filter(entry => entry.event === 'internal/config').length, 1);
  // One listener registers model tools, the overlay adds the second.
  assert.equal(fixture.listeners.filter(entry => entry.event === 'agent/created').length, 2);

  extensions.dispose();
  assert.equal(extensions.diagnostics().compactionOverlay.disposed, true);
  assert.equal(fixture.listeners.filter(entry => entry.event === 'agent/created').length, 0);
});

test('overlay neutralizes a store pruner that predates the plugin apply and restores it', () => {
  const calls = [];
  const service = {
    pruneSession(session) {
      calls.push(session);
      return { pruned: [1], charsRemoved: 100 };
    },
  };
  const fixture = createExtensionsFixture();
  fixture.ctx.fiber = {};
  fixture.ctx.reflect.store[Symbol('pre-existing-pruner')] = {
    name: 'toolResultPruner',
    ctx: { fiber: {} },
    value: service,
  };

  const extensions = installHostExtensions(fixture.ctx, { modelTools: false, watchdog: false });
  const overlay = extensions.diagnostics().compactionOverlay;
  assert.equal(overlay.installed, true);
  assert.equal(overlay.neutralized, 1);
  assert.equal(overlay.storeActive, 1);
  assert.equal(overlay.storePatched, 1);
  assert.equal(overlay.failures, 0);

  const session = { id: 'pre-existing' };
  assert.deepEqual(service.pruneSession(session), {
    pruned: [],
    charsRemoved: 0,
  });
  assert.deepEqual(calls, []);

  extensions.dispose();
  assert.deepEqual(service.pruneSession(session), {
    pruned: [1],
    charsRemoved: 100,
  });
  assert.deepEqual(calls, [session]);
});

test('overlay neutralizes a store pruner mounted after apply', () => {
  const calls = [];
  const service = {
    pruneSession(session) {
      calls.push(session);
      return { pruned: [{ originalSeq: 1 }], charsRemoved: 10 };
    },
  };
  const fixture = createExtensionsFixture();
  fixture.ctx.fiber = {};
  const extensions = installHostExtensions(fixture.ctx, { modelTools: false, watchdog: false });

  fixture.ctx.reflect.store[Symbol('late-pruner')] = {
    name: 'toolResultPruner',
    ctx: { fiber: {} },
    value: service,
  };
  fixture.ctx.emit('agent/created', { agent: { id: 'worker-late' } });

  const overlay = extensions.diagnostics().compactionOverlay;
  assert.equal(overlay.neutralized, 1);
  assert.equal(overlay.storePatched, 1);
  assert.deepEqual(service.pruneSession({}), {
    pruned: [],
    charsRemoved: 0,
  });
  assert.deepEqual(calls, []);

  const noService = createHostAgent({ id: 'worker-no-service', origin: 'subagent' });
  fixture.ctx.emit('agent/created', { agent: noService.agent });
  assert.equal(extensions.diagnostics().compactionOverlay.failures, 0);

  extensions.dispose();
  assert.deepEqual(calls, []);
});

test('index refuses startup when an active store pruner cannot be neutralized', () => {
  const fixture = createExtensionsFixture();
  fixture.ctx.fiber = {};
  fixture.ctx.reflect.store[Symbol('broken-pruner')] = {
    name: 'toolResultPruner',
    ctx: { fiber: {} },
    value: { pruneSession: null },
  };

  assert.throws(
    () => installHostExtensions(fixture.ctx, { modelTools: false, watchdog: false }),
    /could not be neutralized/,
  );
});

test('index refuses startup when the overlay reports installed:false', () => {
  const fixture = createExtensionsFixture();
  fixture.ctx.fiber = undefined;

  assert.throws(
    () => installHostExtensions(fixture.ctx, { modelTools: false, watchdog: false }),
    /ctx\.on or ctx\.fiber is unavailable/,
  );
});

test('a rejected tool registration rolls back, logs, and is never counted as added', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent({ rejectAt: 2 });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: root.agent });

  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelToolsAdded, 0);
  assert.equal(diagnostics.modelTools.attempted, 1);
  assert.equal(diagnostics.modelTools.failed, 1);
  assert.equal(diagnostics.modelTools.perTool.code_probe, 0);
  assert.deepEqual(diagnostics.modelTools.agents, []);
  assert.equal(diagnostics.modelTools.failures.length, 1);
  assert.equal(diagnostics.modelTools.failures[0].agentId, 'agent-1');
  assert.equal(diagnostics.modelTools.failures[0].stage, 'register');
  assert.match(diagnostics.modelTools.failures[0].error, /tool registry rejected verify/);
  assert.deepEqual(root.disposed, ['code_probe']);
  assert.ok(fixture.logger.entries.some(
    entry => entry.event === 'multiagent-orchestrator model tools not registered',
  ));
  extensions.dispose();
});

test('a root agent without fs/subprocess services is reported, not faked', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent({ services: { fs: undefined } });
  const extensions = installHostExtensions(fixture.ctx, {});

  fixture.ctx.emit('agent/created', { agent: root.agent });

  assert.deepEqual(root.calls, []);
  const diagnostics = extensions.diagnostics();
  assert.equal(diagnostics.modelToolsAdded, 0);
  assert.equal(diagnostics.modelTools.failed, 1);
  assert.equal(diagnostics.modelTools.failures[0].stage, 'services');
  extensions.dispose();
});

test('plugin teardown unregisters all four tools and is idempotent', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});
  fixture.ctx.emit('agent/created', { agent: root.agent });

  extensions.dispose();
  extensions.dispose();

  assert.deepEqual([...root.disposed].sort(), [...EXPECTED_MODEL_TOOLS].sort());
  assert.equal(extensions.diagnostics().modelTools.disposed, true);
  assert.equal(extensions.diagnostics().modelToolsAdded, 4);
  assert.equal(fixture.listeners.length, 0);
  assert.equal(fixture.intervals[0].disposed, true);
});

test('the agent-scope effect removes tools and plugin teardown stays idempotent afterwards', () => {
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});
  fixture.ctx.emit('agent/created', { agent: root.agent });

  root.agentEffects[0].disposer();
  assert.deepEqual([...root.disposed].sort(), [...EXPECTED_MODEL_TOOLS].sort());

  extensions.dispose();
  assert.deepEqual([...root.disposed].sort(), [...EXPECTED_MODEL_TOOLS].sort());
});

test('inject asks only for the route-critical Host services', () => {
  assert.equal(pluginName, 'multiagent-orchestrator');
  assert.deepEqual(inject, ['sessionProjections', 'subagents', 'llm', 'agents', 'sandboxPolicy']);
  for (const forbidden of ['tools', 'settings', 'modelCatalog', 'connection', 'configEditor']) {
    assert.equal(inject.includes(forbidden), false, forbidden);
  }
});

test('a default child route reads the parent Session policy and applies allowedModels[0]', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({ projection, llm: createLlm() });
  const spec = activationSpec();

  const result = await fixture.subagents.startActivation(spec);
  await tick();

  assert.equal(fixture.projection.calls.stateOf.length, 1);
  assert.equal(fixture.projection.calls.stateOf[0].id, PARENT_ID);
  assert.equal(fixture.subagents.calls.original.length, 1);

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.notEqual(dispatched, spec);
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, undefined);
  assert.equal(result.activated, dispatched);

  const preflight = fixture.llm.calls.resolveCallConfig;
  assert.equal(preflight.length, 1);
  assert.deepEqual(preflight[0].route, FLASH);
  assert.equal(Object.hasOwn(preflight[0].route, 'reasoningEffort'), false);

  const diagnostics = fixture.runtime.diagnostics();
  assert.equal(diagnostics.routeReadiness, 'ready');
  assert.equal(diagnostics.routeReadinessError, null);
  assert.equal(diagnostics.routeStateVersion, EXPECTED_STATE_VERSION);
  // Model tools are installed by the Host integration, not by the core
  // runtime: the core diagnostics must not advertise a count it never made.
  assert.equal(Object.hasOwn(diagnostics, 'modelToolsAdded'), false);
  const applied = diagnostics.audit.find(entry => entry.event === 'route.lock.applied');
  assert.equal(applied.reason, 'default');
  assert.deepEqual(applied.route, FLASH);
  assert.equal(applied.parentSessionId, PARENT_ID);
});

test('a disallowed child route falls back to allowedModels[0] and clears inherited effort', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({ projection });
  const spec = activationSpec({
    agentOptions: { ...DISALLOWED, reasoningEffort: 'high', maxTokens: 4096 },
  });

  await fixture.subagents.startActivation(spec);
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(dispatched.agentOptions.maxTokens, 4096);
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, undefined);

  const preflight = fixture.llm.calls.resolveCallConfig;
  assert.equal(preflight.length, 1);
  assert.deepEqual(preflight[0].route, FLASH);
  assert.equal(Object.hasOwn(preflight[0].route, 'reasoningEffort'), false);

  const applied = fixture.runtime.diagnostics().audit
    .find(entry => entry.event === 'route.lock.applied');
  assert.equal(applied.reason, 'fallback');
});

test('an explicitly allowed route keeps its requested effort and options', async () => {
  const requested = {
    provider: FLASH.provider,
    model: FLASH.model,
    reasoningEffort: 'high',
    maxTokens: 2048,
    label: 'kept',
  };
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({ projection });

  await fixture.subagents.startActivation(activationSpec({ agentOptions: requested }));
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.notEqual(dispatched.agentOptions, requested);
  assert.deepEqual(dispatched.agentOptions, requested);

  const preflight = fixture.llm.calls.resolveCallConfig;
  assert.equal(preflight.length, 1);
  assert.deepEqual(preflight[0].route, {
    provider: FLASH.provider,
    model: FLASH.model,
    reasoningEffort: 'high',
  });
  assert.equal(
    fixture.runtime.diagnostics().audit.find(entry => entry.event === 'route.lock.applied').reason,
    'explicit',
  );
});

test('the worker descriptor default effort reaches preflight and dispatch', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: 'medium' }),
  });

  await fixture.subagents.startActivation(activationSpec());
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, 'medium');

  const preflight = fixture.llm.calls.resolveCallConfig;
  assert.equal(preflight.length, 1);
  assert.deepEqual(preflight[0].route, { ...FLASH, reasoningEffort: 'medium' });

  const applied = fixture.runtime.diagnostics().audit
    .find(entry => entry.event === 'route.lock.applied');
  assert.equal(applied.reason, 'default');
  assert.equal(applied.route.reasoningEffort, 'medium');
});

test('an explicitly allowed route without effort receives the configured default', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: 'medium' }),
  });

  await fixture.subagents.startActivation(activationSpec({
    agentOptions: { provider: FLASH.provider, model: FLASH.model, maxTokens: 2048 },
  }));
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.reasoningEffort, 'medium');
  assert.equal(dispatched.agentOptions.maxTokens, 2048);
  assert.deepEqual(fixture.llm.calls.resolveCallConfig[0].route, {
    ...FLASH,
    reasoningEffort: 'medium',
  });
  assert.equal(
    fixture.runtime.diagnostics().audit.find(entry => entry.event === 'route.lock.applied').reason,
    'explicit',
  );
});

test('an explicit requested effort wins over the configured default', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: 'high' }),
  });

  await fixture.subagents.startActivation(activationSpec({
    agentOptions: { provider: FLASH.provider, model: FLASH.model, reasoningEffort: 'low' },
  }));
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.reasoningEffort, 'low');
  assert.deepEqual(fixture.llm.calls.resolveCallConfig[0].route, {
    ...FLASH,
    reasoningEffort: 'low',
  });

  const applied = fixture.runtime.diagnostics().audit
    .find(entry => entry.event === 'route.lock.applied');
  assert.equal(applied.reason, 'explicit');
  assert.equal(applied.route.reasoningEffort, 'low');
});

test('a fallback route uses the configured default effort, not the rejected one', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH, PRO]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: 'medium' }),
  });

  await fixture.subagents.startActivation(activationSpec({
    agentOptions: { ...DISALLOWED, reasoningEffort: 'high', maxTokens: 4096 },
  }));
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(dispatched.agentOptions.reasoningEffort, 'medium');
  assert.equal(dispatched.agentOptions.maxTokens, 4096);
  assert.deepEqual(fixture.llm.calls.resolveCallConfig[0].route, {
    ...FLASH,
    reasoningEffort: 'medium',
  });

  const applied = fixture.runtime.diagnostics().audit
    .find(entry => entry.event === 'route.lock.applied');
  assert.equal(applied.reason, 'fallback');
  assert.notEqual(applied.route.reasoningEffort, 'high');
});

test('a disabled descriptor injects no route or default effort', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    settings: createRuntimeSettings({
      enabled: false,
      allowedModels: [],
      defaultWorkerReasoningEffort: 'medium',
    }),
  });
  const spec = activationSpec();

  const result = await fixture.subagents.startActivation(spec);

  assert.equal(result.activated, spec);
  assert.equal(fixture.subagents.calls.original.length, 1);
  assert.equal(fixture.subagents.calls.original[0].spec, spec);
  assert.equal(fixture.projection.calls.stateOf.length, 0);
  assert.equal(fixture.llm.calls.resolveCallConfig.length, 0);
});

test('a volatile config value supplies the default effort without a descriptor', async () => {
  let reads = 0;
  const config = {
    defaultWorkerReasoningEffort: {
      get() {
        reads += 1;
        return 'minimal';
      },
    },
  };
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({ projection, config });

  await fixture.subagents.startActivation(activationSpec());
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.reasoningEffort, 'minimal');
  assert.deepEqual(fixture.llm.calls.resolveCallConfig[0].route, {
    ...FLASH,
    reasoningEffort: 'minimal',
  });
  assert.equal(reads, 1);
});

test('an empty descriptor value falls back to the volatile config default', async () => {
  let reads = 0;
  const config = {
    defaultWorkerReasoningEffort: {
      get() {
        reads += 1;
        return 'minimal';
      },
    },
  };
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    config,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: '' }),
  });

  await fixture.subagents.startActivation(activationSpec());
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(dispatched.agentOptions.reasoningEffort, 'minimal');
  assert.equal(reads, 1);
});

test('the settings descriptor wins over the volatile config fallback', async () => {
  let reads = 0;
  const config = {
    defaultWorkerReasoningEffort: {
      get() {
        reads += 1;
        return 'low';
      },
    },
  };
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({
    projection,
    config,
    settings: createRuntimeSettings({ defaultWorkerReasoningEffort: 'high' }),
  });

  await fixture.subagents.startActivation(activationSpec());
  await tick();

  assert.equal(fixture.subagents.calls.original[0].spec.agentOptions.reasoningEffort, 'high');
  assert.equal(reads, 0);
});

test('without any worker default the child keeps its own undefined effort', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({ projection });

  await fixture.subagents.startActivation(activationSpec());
  await tick();

  const dispatched = fixture.subagents.calls.original[0].spec;
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, undefined);

  const route = fixture.llm.calls.resolveCallConfig[0].route;
  assert.equal(Object.hasOwn(route, 'reasoningEffort'), false);
  assert.deepEqual(route, FLASH);
});

test('a missing parent Session policy fails closed before preflight or dispatch', async () => {
  const projection = createProjectionService({ policyFor: () => null });
  const fixture = createRuntimeFixture({ projection, llm: createLlm() });

  await assert.rejects(
    fixture.subagents.startActivation(activationSpec()),
    (error) => {
      assert.equal(error.code, ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED);
      assert.equal(error.details.parentSessionId, PARENT_ID);
      return true;
    },
  );
  await tick();

  assert.equal(fixture.projection.calls.stateOf.length, 1);
  assert.equal(fixture.subagents.calls.original.length, 0);
  assert.equal(fixture.llm.calls.resolveCallConfig.length, 0);

  const missing = fixture.runtime.diagnostics().audit
    .filter(entry => entry.event === 'route.lock.policy_missing');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].parentSessionId, PARENT_ID);
});

test('the public disabled descriptor bypasses a missing Session policy without private settings APIs', async () => {
  const projection = createProjectionService({ policyFor: () => null });
  const subagents = new PrototypeSubagents();
  const settings = {
    describe(...args) {
      assert.deepEqual(args, []);
      return [{ ns: SUB_NS, value: { enabled: false, allowedModels: [] } }];
    },
    current() {
      throw new Error('settings.current() is private and must not be called');
    },
  };
  const fixture = createCtx({ projection, subagents });
  Object.defineProperty(fixture.ctx, 'settings', {
    get() {
      throw new Error('property access without inject must not be used');
    },
  });
  fixture.ctx.get = (serviceName) => serviceName === 'settings' ? settings : undefined;
  const runtime = createCoreRuntime(fixture.ctx);
  assert.ok(runtime);

  const spec = activationSpec();
  const result = await subagents.startActivation(spec);

  assert.equal(result.activated, spec);
  assert.equal(subagents.calls.original.length, 1);
  assert.equal(subagents.calls.original[0].spec, spec);
  assert.equal(fixture.projection.calls.stateOf.length, 0);
  assert.equal(fixture.llm.calls.resolveCallConfig.length, 0);
});

test('a spec without a parent fails closed without touching projection state', async () => {
  const projection = createProjectionService({ policyFor: () => [FLASH] });
  const fixture = createRuntimeFixture({ projection });

  await assert.rejects(
    fixture.subagents.startActivation(activationSpec({ parent: null })),
    (error) => error.code === ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED,
  );
  await tick();

  assert.equal(projection.calls.stateOf.length, 0);
  assert.equal(fixture.subagents.calls.original.length, 0);
});

test('a projection registration rejection fails closed and reports readiness', async () => {
  const failure = new Error('projection registry unavailable');
  const projection = createProjectionService({ failure });
  const fixture = createRuntimeFixture({ projection });

  await assert.rejects(
    fixture.subagents.startActivation(activationSpec()),
    (error) => error.code === ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED,
  );
  await tick();

  const diagnostics = fixture.runtime.diagnostics();
  assert.equal(diagnostics.routeReadiness, 'failed');
  assert.equal(diagnostics.routeReadinessError, 'projection registry unavailable');
  assert.equal(fixture.subagents.calls.original.length, 0);
  assert.equal(fixture.llm.calls.resolveCallConfig.length, 0);
  const missing = diagnostics.audit.find(entry => entry.event === 'route.lock.policy_missing');
  assert.match(missing.error, /projection registry unavailable/);

  await fixture.runtime.dispose();
});

test('dispose exposes a prototype startActivation again', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({ projection });
  const protoMethod = PrototypeSubagents.prototype.startActivation;
  assert.notEqual(fixture.subagents.startActivation, protoMethod);
  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), true);

  const spec = activationSpec();
  await fixture.subagents.startActivation(spec);
  assert.equal(fixture.subagents.calls.original.length, 1);

  await fixture.runtime.dispose();

  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), false);
  assert.equal(fixture.subagents.startActivation, protoMethod);
  assert.equal(Object.getPrototypeOf(fixture.subagents).startActivation, protoMethod);

  const bypassed = await fixture.subagents.startActivation(spec);
  assert.equal(bypassed.activated, spec);
  assert.equal(fixture.subagents.calls.original.length, 2);
});

test('dispose restores an own startActivation descriptor field for field', async () => {
  const { subagents, original } = createOwnSubagents();
  const before = Object.getOwnPropertyDescriptor(subagents, 'startActivation');
  const fixture = createRuntimeFixture({ subagents });

  assert.notEqual(subagents.startActivation, original);
  assert.equal(Object.hasOwn(subagents, 'startActivation'), true);

  await fixture.runtime.dispose();

  const after = Object.getOwnPropertyDescriptor(subagents, 'startActivation');
  assert.deepEqual(after, before);
  assert.equal(after.value, original);
  assert.equal(after.writable, false);
  assert.equal(after.enumerable, false);
  assert.equal(after.configurable, true);
  assert.equal(subagents.startActivation, original);
});

test('dispose is idempotent and releases the projection exactly once', async () => {
  const fixture = createRuntimeFixture();

  await fixture.runtime.dispose();
  await fixture.runtime.dispose();
  await tick();

  assert.equal(fixture.projection.calls.dispose, 1);
  assert.equal(fixture.subagents.calls.original.length, 0);
});

test('a failed route-lock install still releases the projection registration', async () => {
  const projection = createProjectionService();
  const { ctx } = createCtx({
    projection,
    subagents: {
      getProvider() {
        return { capabilities: { agentOptions: true } };
      },
    },
  });

  assert.throws(() => createCoreRuntime(ctx), /startActivation is unavailable/);
  await tick();

  assert.equal(projection.calls.register.length, 1);
  assert.equal(projection.calls.dispose, 1);
});

test('installPromptSections registers byte-stable root and worker text by header origin', () => {
  const { ctx, listeners, logger } = createPromptContext({ config: {} });
  const dispose = installPromptSections(ctx);

  assert.equal(typeof dispose, 'function');
  assert.deepEqual(listeners.map(entry => entry.event), ['agent/created']);

  const firstRoot = createPromptAgent({ id: 'root-a', origin: 'root' });
  const secondRoot = createPromptAgent({ id: 'root-b', origin: 'root' });
  const worker = createPromptAgent({ id: 'worker-a', origin: 'subagent' });
  ctx.emit('agent/created', { agent: firstRoot.agent });
  ctx.emit('agent/created', { agent: secondRoot.agent });
  ctx.emit('agent/created', { agent: worker.agent });

  for (const [fixture, identity, expectedText, expectedOrder] of [
    [firstRoot, 'root', ROOT_PROMPT, 101],
    [secondRoot, 'root', ROOT_PROMPT, 101],
    [worker, 'worker', WORKER_PROMPT, 102],
  ]) {
    assert.equal(fixture.sections.length, 1);
    const section = fixture.sections[0];
    assert.equal(section.name, `multiagent-orchestrator:${identity}`);
    assert.equal(section.order, expectedOrder);
    assert.equal(section.text, expectedText);
    assert.equal(
      Buffer.from(section.text, 'utf8').equals(Buffer.from(expectedText, 'utf8')),
      true,
    );
    assert.equal(section.text.includes(fixture.agent.id), false);
    assert.deepEqual(fixture.effects, [
      { label: `multiagent-orchestrator:${identity}:prompt` },
    ]);
  }

  assert.equal(firstRoot.sections[0].text, secondRoot.sections[0].text);
  assert.equal(logger.entries.length, 0);
});

test('prompt section failures warn without blocking agent creation', () => {
  const { ctx, logger } = createPromptContext({ config: {} });
  installPromptSections(ctx);

  const brokenOrder = createPromptAgent({ origin: 'root', orderThrows: true });
  assert.doesNotThrow(() => ctx.emit('agent/created', { agent: brokenOrder.agent }));
  assert.equal(brokenOrder.sections.length, 0);

  const brokenSection = createPromptAgent({ origin: 'subagent', sectionThrows: true });
  assert.doesNotThrow(() => ctx.emit('agent/created', { agent: brokenSection.agent }));
  assert.equal(brokenSection.sections.length, 0);

  assert.doesNotThrow(() => ctx.emit('agent/created', { agent: undefined }));

  assert.equal(logger.entries.length, 3);
  for (const entry of logger.entries) {
    assert.equal(entry.level, 'warn');
    assert.equal(entry.event, 'multiagent-orchestrator prompt registration failed');
    assert.equal(entry.payload instanceof Error, true);
  }
});

test('DMA_PROMPTS=off skips prompt registration', () => {
  process.env.DMA_PROMPTS = 'off';
  const { ctx, listeners } = createPromptContext({ config: {} });

  assert.equal(installPromptSections(ctx), null);
  assert.equal(listeners.length, 0);
});

test('config.prompts=false skips prompt registration', () => {
  delete process.env.DMA_PROMPTS;
  const { ctx, listeners } = createPromptContext({ config: { prompts: false } });

  assert.equal(installPromptSections(ctx, { prompts: false }), null);
  assert.equal(listeners.length, 0);
});

test('a volatile prompts=false disables prompt registration', () => {
  let reads = 0;
  const disabled = {
    prompts: {
      get() {
        reads += 1;
        return false;
      },
    },
  };
  const { ctx, listeners } = createPromptContext();

  assert.equal(installPromptSections(ctx, disabled), null);
  assert.equal(reads, 1);
  assert.equal(listeners.length, 0);

  const enabled = createPromptContext();
  const dispose = installPromptSections(enabled.ctx, { prompts: { get: () => true } });
  assert.equal(typeof dispose, 'function');
  assert.deepEqual(enabled.listeners.map(entry => entry.event), ['agent/created']);
  dispose();
});

test('the core runtime never calls tools.register, tools.schemas, or a private current()', async () => {
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({ projection, config: {} });
  installPromptSections(fixture.ctx);

  const promptAgent = createPromptAgent({ origin: 'root' });
  fixture.ctx.emit('agent/created', { agent: promptAgent.agent });
  await fixture.subagents.startActivation(activationSpec());
  await tick();
  await fixture.runtime.dispose();

  assert.equal(fixture.calls.toolsRegister, 0);
  assert.equal(fixture.calls.toolsSchemas, 0);
  assert.equal(fixture.calls.settingsCurrent, 0);
  assert.equal(fixture.llm.calls.current, 0);
  assert.equal(promptAgent.sections.length, 1);
  assert.equal(fixture.projection.calls.dispose, 1);
});

test('audit and logs never record prompt text, Agent options, or secrets', async () => {
  const secret = 'sk-live-must-not-leak';
  const dynamicMarker = 'DYNAMIC-TASK-CONTRACT-MARKER';
  const projection = createProjectionService({
    policyFor: policyMap(new Map([[PARENT_ID, [FLASH]]])),
  });
  const fixture = createRuntimeFixture({ projection, config: {} });
  installPromptSections(fixture.ctx);
  fixture.ctx.emit('agent/created', { agent: createPromptAgent({ origin: 'subagent' }).agent });

  const spec = activationSpec({
    agentOptions: {
      ...DISALLOWED,
      reasoningEffort: 'high',
      apiKey: secret,
      prompt: `${WORKER_PROMPT}\n${dynamicMarker}`,
    },
  });
  await fixture.subagents.startActivation(spec);
  await tick();

  const diagnostics = fixture.runtime.diagnostics();
  assert.ok(diagnostics.audit.length > 0);
  for (const entry of diagnostics.audit) {
    assert.equal(typeof entry.event, 'string');
    assert.match(entry.event, /^route\.lock\./);
    for (const key of [
      'agentOptions',
      'apiKey',
      'prompt',
      'text',
      'messages',
      'reasoningEffort',
    ]) {
      assert.equal(Object.hasOwn(entry, key), false, key);
    }
  }

  for (const serialized of [
    JSON.stringify(diagnostics.audit),
    JSON.stringify(fixture.logger.entries),
  ]) {
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(dynamicMarker), false);
    assert.equal(serialized.includes(ROOT_PROMPT.slice(0, 32)), false);
    assert.equal(serialized.includes(WORKER_PROMPT.slice(0, 32)), false);
  }

  diagnostics.audit[0].event = 'mutated-by-test';
  assert.notEqual(fixture.runtime.diagnostics().audit[0].event, 'mutated-by-test');
});

async function getSetupDiagnostics(setup) {
  const response = await setup.http.handler(new Request(HTTP_URL, { method: 'GET' }));
  assert.equal(response.status, 200);
  return await response.json();
}

test('setup diagnostics normalize settings and routes and merge both capability sources', async () => {
  const { ctx, calls } = createSetupHost();
  const runtime = {
    diagnostics: () => ({
      routeReadiness: 'ready',
      routeReadinessError: null,
      routeStateVersion: EXPECTED_STATE_VERSION,
      modelToolsAdded: 0,
      audit: [{ event: 'route.lock.applied', reason: 'default' }],
    }),
  };
  const setup = createSetupIntegration(ctx, runtime);

  const body = await getSetupDiagnostics(setup);

  // Normalized readback: unknown fields and invalid routes are dropped.
  assert.deepEqual(body.settings, {
    coordinatorRoute: {
      provider: 'deepseek-account',
      model: 'deepseek-pro',
      reasoningEffort: 'high',
    },
    workerRoutes: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    defaultWorkerReasoningEffort: 'medium',
    routeLockEnabled: true,
  });
  assert.deepEqual(body.actualRoutes, {
    root: {
      provider: 'deepseek-account',
      model: 'deepseek-pro',
      reasoningEffort: 'high',
    },
    workers: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    defaultWorkerReasoningEffort: 'medium',
    routeLock: true,
  });
  assert.deepEqual(body.revisions, { root: 7, subagent: 3, worker: 5 });
  assert.deepEqual(body.orchestrator, runtime.diagnostics());

  // Service capabilities and Host capability ids coexist in one map.
  assert.equal(body.capabilities.settings, true);
  assert.equal(body.capabilities.llm, true);
  assert.equal(body.capabilities.agentDefaultModel, true);
  assert.equal(body.capabilities.configEditor, true);
  assert.equal(body.capabilities.agents, true);
  assert.equal(body.capabilities.routeLock, true);
  assert.equal(body.capabilities['settings.describe'], true);
  assert.equal(body.capabilities['settings.update'], true);
  assert.equal(body.capabilities['configEditor.edit'], true);
  assert.equal(body.capabilities['llm.resolveCallConfig'], true);
  assert.equal(body.capabilities['agents.get|resume'], true);
  assert.equal(body.capabilities['agentDefaultModel.currentSelection'], true);
  assert.equal(body.capabilities['sessionProjections.register'], true);
  assert.equal(body.capabilities['connection.fetch.register'], true);
  assert.equal(body.capabilities['subagents.startActivation'], false);
  assert.equal(body.capabilities['tools.schemas'], false);
  assert.equal(body.capabilities['llm.listProviders'], false);

  assert.equal(body.path, '/api/multiagent-orchestrator');
  assert.equal(body.usage, null);
  assert.deepEqual(body.snapshots, []);
  assert.equal(JSON.stringify(body).includes('sk-root-must-not-surface'), false);
  assert.equal(JSON.stringify(body).includes('must not surface'), false);
  assert.deepEqual(calls, []);
});

test('the usage handler builds a real snapshot and keeps phase and clientRequestId', async () => {
  const { ctx } = createSetupHost();
  const setup = createSetupIntegration(ctx, { diagnostics: () => ({}) });
  const capturedAt = '2026-02-03T04:05:06.789Z';
  const input = {
    scenario: 'wave-a',
    wave: 2,
    capturedAt,
    phase: 'preview',
    clientRequestId: 'req-42',
    root: usageSession('root-1', {
      uncachedInputTokens: 10,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      outputTokens: 5,
    }),
    workers: [
      usageSession('worker-1', {
        uncachedInputTokens: 4,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        outputTokens: 3,
      }),
      usageSession('worker-2', {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 2,
      }),
    ],
    acceptedDeliveries: 2,
    redispatches: 1,
    workerFailures: 0,
    rootRequests: 6,
    rootRawToolResultReads: 3,
    debugNote: 'must not be recorded',
  };

  const record = setup.usageHandler(input);

  assert.equal(record.status, 'ok');
  assert.equal(record.scenario, 'wave-a');
  assert.equal(record.wave, 2);
  assert.equal(record.capturedAt, capturedAt);
  assert.equal(record.phase, 'preview');
  assert.equal(record.clientRequestId, 'req-42');
  assert.equal(record.totals.root.total, 18);
  assert.equal(record.totals.workers.total, 10);
  assert.equal(record.totals.system.total, 28);
  assert.equal(record.totals.root.agentCount, 1);
  assert.equal(record.totals.workers.agentCount, 2);
  assert.deepEqual(record.counts, {
    acceptedDeliveries: 2,
    redispatches: 1,
    workerFailures: 0,
    rootRequests: 6,
    rootRawToolResultReads: 3,
  });
  assert.equal(record.metrics.redispatchRate, 0.5);
  assert.equal(record.metrics.rootTokensPerAcceptedDelivery, 9);
  assert.equal(record.metrics.rootNonCachedTokensPerAcceptedDelivery, 7.5);
  assert.equal(record.metrics.rootRequestsPerAcceptedDelivery, 3);
  assert.equal(record.metrics.rootRawToolResultReadsPerAcceptedDelivery, 1.5);
  assert.equal(record.metrics.status, 'ok');
  assert.equal(Object.hasOwn(record, 'debugNote'), false);
  assert.equal(Object.hasOwn(record, 'root'), true);
  assert.equal(Object.hasOwn(record, 'workers'), true);
  assert.equal(setup.snapshots.length, 1);
  assert.deepEqual(setup.snapshots[0], record);
});

test('the usage handler defaults phase and clientRequestId and stamps capturedAt', async () => {
  const { ctx } = createSetupHost();
  const setup = createSetupIntegration(ctx, { diagnostics: () => ({}) });

  const record = setup.usageHandler({
    root: usageSession('root-1', ZERO_TOKENS),
    workers: [],
    acceptedDeliveries: 1,
    redispatches: 0,
  });

  assert.equal(record.phase, null);
  assert.equal(record.clientRequestId, null);
  assert.match(record.capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(Number.isFinite(Date.parse(record.capturedAt)), true);
  assert.equal(record.totals.system.total, 0);
  assert.equal(record.status, 'ok');
  assert.equal(setup.snapshots.length, 1);
});

test('the setup diagnostics keep at most 50 snapshots and expose the latest one', async () => {
  const { ctx } = createSetupHost();
  const setup = createSetupIntegration(ctx, { diagnostics: () => ({ marker: 'runtime' }) });

  for (let index = 0; index <= 50; index += 1) {
    setup.usageHandler({
      root: usageSession('root-1', ZERO_TOKENS),
      workers: [],
      acceptedDeliveries: 1,
      redispatches: 0,
      phase: index,
    });
  }

  assert.equal(setup.snapshots.length, 50);
  assert.equal(setup.snapshots[0].phase, 1);
  assert.equal(setup.snapshots.at(-1).phase, 50);

  const body = await getSetupDiagnostics(setup);
  assert.equal(body.snapshots.length, 50);
  assert.equal(body.snapshots[0].phase, 1);
  assert.equal(body.usage.phase, 50);
  assert.equal(body.usage.clientRequestId, null);
  // The GET handler returns copies, not the handler's internal records.
  body.snapshots[0].phase = -1;
  assert.equal(setup.snapshots[0].phase, 1);
});

test('setup resolves optional Host services that arrive after integration creation', async () => {
  const { ctx } = createSetupHost();
  const settings = ctx.settings;
  delete ctx.settings;
  const setup = createSetupIntegration(ctx, { diagnostics: () => ({}) });

  assert.equal(setup.http.service.capabilities().settings, false);
  ctx.settings = settings;
  assert.equal(setup.http.service.capabilities().settings, true);

  const body = await getSetupDiagnostics(setup);
  assert.equal(body.readback.settings.root.value.model, 'deepseek-pro');
});

test('apply defers teardown to the effect disposer and keeps routing alive until then', async () => {
  const fixture = createApplyFixture();

  await apply(fixture.ctx, { prompts: false });

  assert.deepEqual(fixture.events, ['http.register']);
  assert.equal(fixture.effects.length, 2);
  assert.deepEqual(
    fixture.effects.map(effect => effect.label).sort(),
    ['multiagent-orchestrator:core', 'multiagent-orchestrator:watchdog'],
  );
  const teardown = coreEffect(fixture);
  assert.equal(typeof teardown.disposer, 'function');
  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), true);
  assert.notEqual(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);

  await teardown.disposer();

  assert.deepEqual(fixture.events, ['http.register', 'http.dispose', 'runtime.dispose']);
  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), false);
  assert.equal(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);
});

test('apply waits for a late desktop connection without delaying the route lock', async () => {
  const fixture = createApplyFixture();
  const connection = fixture.ctx.connection;
  let connectionAvailable = false;
  let whenConnected = null;
  delete fixture.ctx.connection;
  fixture.ctx.get = (name) => {
    if (name === 'connection' && connectionAvailable) return connection;
    return undefined;
  };
  fixture.ctx.inject = (names, callback) => {
    assert.deepEqual(names, ['connection']);
    whenConnected = callback;
  };

  await apply(fixture.ctx, { prompts: false });

  assert.equal(typeof whenConnected, 'function');
  assert.deepEqual(fixture.events, []);
  assert.notEqual(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);

  connectionAvailable = true;
  whenConnected();
  assert.deepEqual(fixture.events, ['http.register']);

  await coreEffect(fixture).disposer();
  assert.deepEqual(fixture.events, ['http.register', 'http.dispose', 'runtime.dispose']);
});

test('the apply disposer still disposes the runtime when HTTP disposal fails', async () => {
  const error = new Error('http dispose failed');
  const fixture = createApplyFixture({ httpDisposeError: error });

  await apply(fixture.ctx, { prompts: false });
  await assert.rejects(() => coreEffect(fixture).disposer(), error);

  assert.deepEqual(fixture.events, ['http.register', 'http.dispose', 'runtime.dispose']);
  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), false);
  assert.equal(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);
});

test('the apply disposer disposes HTTP before a failing runtime teardown', async () => {
  const error = new Error('runtime dispose failed');
  const fixture = createApplyFixture({ runtimeDisposeError: error });

  await apply(fixture.ctx, { prompts: false });
  await assert.rejects(() => coreEffect(fixture).disposer(), error);

  assert.deepEqual(fixture.events, ['http.register', 'http.dispose', 'runtime.dispose']);
  assert.equal(Object.hasOwn(fixture.subagents, 'startActivation'), false);
});

test('apply registers the four tools on existing root agents only and keeps the route lock', async () => {
  const root = createHostAgent({ id: 'root-1' });
  const worker = createHostAgent({ id: 'worker-1', origin: 'subagent' });
  const fixture = createApplyFixture({ agents: [root.agent, worker.agent] });

  await apply(fixture.ctx, { prompts: false });

  assert.deepEqual(root.calls, EXPECTED_MODEL_TOOLS);
  assert.deepEqual(worker.calls, []);
  assert.notEqual(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);

  await coreEffect(fixture).disposer();

  assert.deepEqual([...root.disposed].sort(), [...EXPECTED_MODEL_TOOLS].sort());
  assert.deepEqual(fixture.events, ['http.register', 'http.dispose', 'runtime.dispose']);
  assert.equal(fixture.subagents.startActivation, PrototypeSubagents.prototype.startActivation);
});

test('setup diagnostics report the real tool counts and watchdog state', async () => {
  const { ctx } = createSetupHost();
  const fixture = createExtensionsFixture();
  const root = createHostAgent();
  const extensions = installHostExtensions(fixture.ctx, {});
  fixture.ctx.emit('agent/created', { agent: root.agent });
  const setup = createSetupIntegration(
    ctx,
    {
      diagnostics: () => ({
        routeReadiness: 'ready',
        routeReadinessError: null,
        routeStateVersion: EXPECTED_STATE_VERSION,
        audit: [],
      }),
    },
    {},
    extensions,
  );

  const body = await getSetupDiagnostics(setup);

  assert.equal(body.orchestrator.routeReadiness, 'ready');
  assert.equal(body.orchestrator.modelToolsAdded, 4);
  assert.deepEqual(body.orchestrator.modelTools.toolNames, EXPECTED_MODEL_TOOLS);
  assert.deepEqual(body.orchestrator.modelTools.agents, [
    { agentId: 'agent-1', tools: EXPECTED_MODEL_TOOLS },
  ]);
  assert.equal(body.orchestrator.modelTools.provider, 'spawn');
  assert.equal(body.orchestrator.watchdog.installed, true);
  assert.equal(body.orchestrator.watchdog.intervalMs, 30000);
  assert.equal(body.orchestrator.watchdog.stallMs, 300000);
  extensions.dispose();
});

test('the usage handler reads delivery counts from the nested counts payload', () => {
  const setup = createSetupIntegration(createSetupHost().ctx, { diagnostics: () => ({}) });

  const record = setup.usageHandler({
    root: usageSession('root-1', {
      uncachedInputTokens: 12,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 8,
    }),
    workers: [
      usageSession('worker-1', {
        uncachedInputTokens: 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 1,
        outputTokens: 0,
      }),
    ],
    counts: {
      acceptedDeliveries: 2,
      redispatches: 1,
      workerFailures: 1,
      rootRequests: 4,
      rootRawToolResultReads: 2,
      unrelated: 99,
      scenario: 'nested-scenario',
      capturedAt: '1999-01-01T00:00:00.000Z',
    },
  });

  assert.deepEqual(record.counts, {
    acceptedDeliveries: 2,
    redispatches: 1,
    workerFailures: 1,
    rootRequests: 4,
    rootRawToolResultReads: 2,
  });
  assert.deepEqual(record.totals.root.buckets, {
    uncachedInput: 12,
    cacheRead: 0,
    cacheWrite: 0,
    output: 8,
  });
  assert.equal(record.totals.root.total, 20);
  assert.equal(record.totals.workers.total, 4);
  assert.equal(record.totals.system.total, 24);
  assert.equal(record.metrics.redispatchRate, 0.5);
  assert.equal(record.metrics.rootTokensPerAcceptedDelivery, 10);
  assert.equal(record.metrics.rootNonCachedTokensPerAcceptedDelivery, 10);
  assert.equal(record.metrics.rootRequestsPerAcceptedDelivery, 2);
  assert.equal(record.metrics.rootRawToolResultReadsPerAcceptedDelivery, 1);
  assert.equal(record.metrics.status, 'ok');
  assert.equal(record.status, 'ok');
  assert.equal(Object.hasOwn(record, 'unrelated'), false);
  // Non-count fields nested under `counts` are not lifted to the snapshot.
  assert.equal(record.scenario, null);
  assert.notEqual(record.capturedAt, '1999-01-01T00:00:00.000Z');
  assert.match(record.capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('top-level delivery counts win over nested ones and invalid nested counts stay not_run', () => {
  const setup = createSetupIntegration(createSetupHost().ctx, { diagnostics: () => ({}) });
  const input = {
    root: usageSession('root-1', {
      uncachedInputTokens: 6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 4,
    }),
    acceptedDeliveries: 2,
    redispatches: 1,
    counts: {
      acceptedDeliveries: 9,
      redispatches: 9,
      workerFailures: -1,
      rootRequests: 'four',
      unrelated: 99,
    },
  };

  const record = setup.usageHandler(input);

  assert.deepEqual(record.counts, {
    acceptedDeliveries: 2,
    redispatches: 1,
    workerFailures: null,
    rootRequests: null,
    rootRawToolResultReads: null,
  });
  assert.equal(record.metrics.acceptedDeliveries, 2);
  assert.equal(record.metrics.redispatches, 1);
  assert.equal(record.metrics.redispatchRate, 0.5);
  assert.equal(record.metrics.rootTokensPerAcceptedDelivery, 5);
  assert.equal(record.metrics.rootNonCachedTokensPerAcceptedDelivery, 5);
  assert.equal(record.metrics.rootRequestsPerAcceptedDelivery, null);
  assert.equal(record.metrics.rootRawToolResultReadsPerAcceptedDelivery, null);
  assert.ok(record.metrics.notRun.includes('rootRequestsPerAcceptedDelivery'));
  assert.ok(record.metrics.notRun.includes('rootRawToolResultReadsPerAcceptedDelivery'));
  assert.equal(record.metrics.status, 'ok');
  assert.equal(Object.hasOwn(record, 'unrelated'), false);
  // The shim copies, never mutates, the caller's payload.
  assert.equal(Object.hasOwn(input, 'workerFailures'), false);
  assert.equal(input.counts.workerFailures, -1);
});
