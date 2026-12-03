import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HANDOFF_AT_TOKENS_DEFAULT,
  HANDOFF_TRIGGER_IDS,
  buildBatchDiagnostics,
  buildCwdDiagnostics,
  buildHandoffDiagnostics,
  buildP2Diagnostics,
  buildPrunerDiagnostics,
  buildSandboxDiagnostics,
  evaluateHandoffTriggers,
} from '../src/diagnostics-0-5.js';
import {
  describeSessionWorkspace,
  inspectSessionWorkspace,
  requireSessionWorkspace,
  resolveSessionWorkspace,
} from '../src/session-workspace.js';
import {
  HOST_CAPABILITY_SPECS,
  detectHostCapabilities,
} from '../src/host-capabilities.js';

function unavailable(name) {
  return () => {
    throw new Error(`${name} must not be invoked by diagnostics`);
  };
}

/** Complete Host fixture: every method throws if a probe calls it. */
function fullHost(overrides = {}) {
  return {
    sessionProjections: { register: unavailable('sessionProjections.register') },
    subagents: { startActivation: unavailable('subagents.startActivation') },
    settings: { describe: unavailable('settings.describe'), update: unavailable('settings.update') },
    configEditor: { edit: unavailable('configEditor.edit') },
    llm: {
      resolveCallConfig: unavailable('llm.resolveCallConfig'),
      listProviders: unavailable('llm.listProviders'),
      listModels: unavailable('llm.listModels'),
    },
    connection: { fetch: { register: unavailable('connection.fetch.register') } },
    agents: { get: unavailable('agents.get'), resume: unavailable('agents.resume') },
    agentDefaultModel: { currentSelection: unavailable('agentDefaultModel.currentSelection') },
    tools: { schemas: unavailable('tools.schemas') },
    workingDirectory: { get: unavailable('workingDirectory.get') },
    sandboxPolicy: { resolve: unavailable('sandboxPolicy.resolve') },
    ...overrides,
  };
}

function agentWith({ id = 'agent-1', headerCwd, services = {} } = {}) {
  const session = { id: `session-${id}`, header: headerCwd === undefined ? {} : { cwd: headerCwd } };
  return {
    id,
    session,
    ctx: { get: (name) => services[name] },
  };
}

test('host capabilities include workingDirectory.get and sandboxPolicy.resolve by presence only', () => {
  const host = fullHost();
  const report = detectHostCapabilities(host);

  assert.equal(report.ok, true);
  assert.equal(report.capabilities['workingDirectory.get'], true);
  assert.equal(report.capabilities['sandboxPolicy.resolve'], true);
  assert.deepEqual(report.missing, []);

  for (const id of ['workingDirectory.get', 'sandboxPolicy.resolve']) {
    const spec = HOST_CAPABILITY_SPECS.find(candidate => candidate.id === id);
    assert.ok(spec, id);
    assert.equal(spec.required, false, id);
  }

  // Both services are optional: a Host without them still reports ok.
  const absent = detectHostCapabilities(fullHost({ workingDirectory: undefined, sandboxPolicy: {} }));
  assert.equal(absent.ok, true);
  assert.deepEqual(absent.missing, []);
  assert.equal(absent.capabilities['workingDirectory.get'], false);
  assert.equal(absent.capabilities['sandboxPolicy.resolve'], false);
});

test('cwd diagnostics prefer the workingDirectory projection over the Session header', () => {
  const agent = agentWith({
    headerCwd: '/workspace/stale',
    services: { workingDirectory: { get: () => '/workspace/live' } },
  });

  const inspection = inspectSessionWorkspace(agent);
  assert.equal(inspection.source, 'workingDirectory');
  assert.equal(inspection.workspace, '/workspace/live');
  assert.equal(inspection.absolute, true);
  assert.equal(inspection.code, null);
  assert.equal(resolveSessionWorkspace(agent), '/workspace/live');
  assert.equal(inspection.attempts[0].source, 'workingDirectory');
  assert.equal(inspection.attempts[0].outcome, 'read');

  const described = describeSessionWorkspace(agent);
  assert.equal(described.workspaceSource, 'workingDirectory');
  assert.equal(described.workspace, '/workspace/live');
  assert.equal(described.hostCwdFallback, false);
  assert.deepEqual(described.attempts.map(attempt => attempt.source), ['workingDirectory']);
});

test('cwd diagnostics fall back to the Session header and never to the Host cwd', () => {
  const headerAgent = agentWith({ headerCwd: '/workspace/header' });
  const headerInspection = inspectSessionWorkspace(headerAgent);
  assert.equal(headerInspection.source, 'session.header.cwd');
  assert.equal(headerInspection.workspace, '/workspace/header');

  const throwingProjection = agentWith({
    headerCwd: '/workspace/header',
    services: { workingDirectory: { get: () => { throw new Error('projection unavailable'); } } },
  });
  const fallback = inspectSessionWorkspace(throwingProjection);
  assert.equal(fallback.source, 'session.header.cwd');
  assert.equal(fallback.workspace, '/workspace/header');
  assert.equal(fallback.attempts[0].outcome, 'threw');
  assert.equal(fallback.attempts[0].error, 'projection unavailable');

  const missing = agentWith();
  const missingInspection = inspectSessionWorkspace(missing);
  assert.equal(missingInspection.source, 'none');
  assert.equal(missingInspection.workspace, '');
  assert.equal(missingInspection.code, 'WORKSPACE_UNKNOWN');

  const described = describeSessionWorkspace(missing);
  assert.equal(described.workspace, 'WORKSPACE_UNKNOWN');
  assert.equal(described.code, 'WORKSPACE_UNKNOWN');
  assert.equal(described.hostCwdFallback, false);
  assert.notEqual(described.workspace, process.cwd());

  const cwd = buildCwdDiagnostics([{ agentId: 'agent-1', agent: missing }]);
  assert.equal(cwd.unknown, 1);
  assert.equal(cwd.hostCwdFallback, false);
  assert.equal(cwd.agents[0].agentId, 'agent-1');
  assert.equal(cwd.agents[0].workspaceSource, 'none');
  assert.equal(cwd.agents[0].workspace, 'WORKSPACE_UNKNOWN');
});

test('relative workspaces are WORKSPACE_UNKNOWN and fail the typed requirement', () => {
  const relative = agentWith({ headerCwd: 'relative/dir' });
  const described = describeSessionWorkspace(relative);
  assert.equal(described.absolute, false);
  assert.equal(described.workspace, 'WORKSPACE_UNKNOWN');
  assert.equal(described.code, 'WORKSPACE_UNKNOWN');

  assert.throws(
    () => requireSessionWorkspace(relative, relative.ctx, 'verify'),
    error => error.code === 'WORKSPACE_UNKNOWN' && /WORKSPACE_UNKNOWN/.test(error.message),
  );

  const relativeProjection = agentWith({
    services: { workingDirectory: { get: () => 'relative/live' } },
  });
  const inspection = inspectSessionWorkspace(relativeProjection);
  assert.equal(inspection.source, 'workingDirectory');
  assert.equal(inspection.workspace, 'relative/live');
  assert.equal(inspection.absolute, false);
  assert.equal(describeSessionWorkspace(relativeProjection).workspace, 'WORKSPACE_UNKNOWN');
});

test('handoff trigger evaluation is three-valued and ordered', () => {
  const none = evaluateHandoffTriggers({ handoffAtTokens: 1000 });
  assert.equal(none.thresholdTokens, 1000);
  assert.equal(none.thresholdSource, 'config');
  assert.deepEqual([...none.triggers], []);
  assert.deepEqual([...none.unknown].sort(), [...HANDOFF_TRIGGER_IDS].sort());
  assert.equal(none.fired, 'unknown');

  const cases = [
    [{ contextTokens: 1000, handoffAtTokens: 1000 }, 'context_threshold'],
    [{ compactions: 2 }, 'repeated_compaction'],
    [{ stage: 'verify', previousStage: 'implement' }, 'stage_switch'],
    [{ budget: { stepsUsed: 3, stepLimit: 3 } }, 'budget_exhausted'],
    [{ driftSignals: ['scope drift detected'] }, 'drift'],
    [{ userRequested: true }, 'user_request'],
  ];
  for (const [signal, expected] of cases) {
    const evaluation = evaluateHandoffTriggers(signal);
    assert.deepEqual(evaluation.triggers, [expected], JSON.stringify(signal));
    assert.equal(evaluation.active[expected], true, expected);
    assert.equal(evaluation.fired, true, expected);
  }

  const below = evaluateHandoffTriggers({
    handoffAtTokens: 1000,
    contextTokens: 999,
    compactions: 1,
    stage: 'implement',
    previousStage: 'implement',
    budget: { stepsUsed: 1, stepLimit: 3 },
    driftSignals: [],
    userRequested: false,
  });
  assert.deepEqual(below.triggers, []);
  assert.deepEqual(below.unknown, []);
  assert.equal(below.fired, false);
});

test('handoff diagnostics default the threshold and report unknown usage honestly', () => {
  const missing = buildHandoffDiagnostics({});
  assert.equal(missing.thresholdTokens, HANDOFF_AT_TOKENS_DEFAULT);
  assert.equal(missing.thresholdTokens, 500000);
  assert.equal(missing.thresholdSource, 'default');
  assert.equal(missing.context.usedTokens, 'unknown');
  assert.equal(missing.context.reached, 'unknown');
  assert.equal(missing.context.ratio, 'unknown');
  assert.equal(missing.compactions, 'unknown');
  assert.equal(missing.rounds, 'unknown');
  assert.equal(missing.stage.current, 'unknown');
  assert.equal(missing.stage.previous, 'unknown');
  assert.equal(missing.budget.exhausted, 'unknown');
  assert.equal(missing.budget.provided, false);
  assert.equal(missing.drift.detected, 'unknown');
  assert.equal(missing.userRequested, 'unknown');
  assert.equal(missing.triggers.fired, 'unknown');
  assert.match(missing.note, /never writes handoff\.md/);
  assert.match(missing.note, /never creates or switches a root Session/);

  const invalid = buildHandoffDiagnostics({ handoffAtTokens: -5 });
  assert.equal(invalid.thresholdTokens, 500000);
  assert.equal(invalid.thresholdSource, 'invalid_config');

  const reached = buildHandoffDiagnostics({
    handoffAtTokens: 100,
    signal: {
      contextTokens: 250,
      compactions: 3,
      stage: 'verify',
      previousStage: 'implement',
      budget: { stepLimit: 2, stepsUsed: 2 },
      driftSignals: ['repeated search without new evidence'],
      userRequested: true,
    },
  });
  assert.equal(reached.thresholdTokens, 100);
  assert.equal(reached.thresholdSource, 'config');
  assert.equal(reached.context.usedTokens, 250);
  assert.equal(reached.context.reached, true);
  assert.equal(reached.context.ratio, 2.5);
  assert.equal(reached.budget.exhausted, true);
  assert.equal(reached.drift.detected, true);
  assert.deepEqual(reached.triggers.list, [...HANDOFF_TRIGGER_IDS]);
  assert.equal(reached.triggers.fired, true);
});

test('batch diagnostics pass through the complete delegation counters', () => {
  const first = {
    batches: 2,
    openBatches: 1,
    disposedBatches: 1,
    tasks: { total: 5, started: 3, rejected: 1, unscheduled: 1, pending: 1, settled: 2 },
    worktrees: { batches: 1, created: 0 },
    reviewers: { batches: 0 },
  };
  const second = {
    batches: 1,
    openBatches: 1,
    disposedBatches: 0,
    tasks: { total: 2, started: 2, rejected: 0, unscheduled: 0, pending: 2, settled: 0 },
    worktrees: { batches: 0, created: 0 },
    reviewers: { batches: 0 },
  };

  const summary = buildBatchDiagnostics([first, second]);
  assert.equal(summary.available, true);
  assert.equal(summary.status, 'known');
  assert.equal(summary.sources, 2);
  assert.equal(summary.batches, 3);
  assert.equal(summary.openBatches, 2);
  assert.equal(summary.disposedBatches, 1);
  assert.deepEqual(summary.tasks, {
    total: 7,
    started: 5,
    rejected: 1,
    unscheduled: 1,
    pending: 3,
    settled: 2,
  });
  assert.deepEqual(summary.worktrees, { batches: 1, created: 0 });

  const missing = buildBatchDiagnostics([]);
  assert.equal(missing.available, false);
  assert.equal(missing.status, 'not_installed');
  assert.equal(missing.tasks, 'unknown');
  assert.equal(missing.batches, 'unknown');

  const partial = buildBatchDiagnostics([{ batches: 1, tasks: { total: 1, started: 0 } }]);
  assert.equal(partial.tasks.total, 1);
  assert.equal(partial.tasks.rejected, 'unknown');
  assert.equal(partial.worktrees, 'unknown');
});

test('sandbox diagnostics keep guard, workspace-write and activation boundary status', () => {
  const summary = buildSandboxDiagnostics({
    enabled: true,
    installed: true,
    mode: 'workspace-write',
    policy: 'present',
    attempted: 2,
    skippedRoot: 1,
    enforced: 2,
    failed: 0,
    activationBoundary: 'installed',
    agents: [{ id: 'worker-1', status: 'enforced', guard: 'installed' }],
  });
  assert.equal(summary.status, 'installed');
  assert.equal(summary.guard, 'installed');
  assert.equal(summary.mode, 'workspace-write');
  assert.equal(summary.workerModePinned, true);
  assert.equal(summary.activationBoundary, 'installed');
  assert.equal(summary.externalCli.blocked, true);
  assert.equal(summary.failed, 0);
  assert.equal(summary.enforced, 2);
  assert.deepEqual(summary.agents, [{ id: 'worker-1', status: 'enforced', guard: 'installed' }]);

  const absent = buildSandboxDiagnostics({
    enabled: true,
    installed: true,
    mode: 'workspace-write',
    activationBoundary: 'absent',
  });
  assert.equal(absent.externalCli.blocked, 'unknown');
  assert.equal(absent.externalCli.basis, 'absent');

  const unknown = buildSandboxDiagnostics(undefined);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.guard, 'unknown');
  assert.equal(unknown.mode, 'unknown');
  assert.equal(unknown.externalCli.blocked, 'unknown');
});

test('pruner diagnostics name the exact target and leave other compaction unknown', () => {
  const summary = buildPrunerDiagnostics({
    installed: true,
    overlays: 1,
    disabledRows: 2,
    presets: ['standard'],
    neutralized: 1,
    storeActive: 1,
    storePatched: 1,
    storePending: 0,
    storeAvailable: true,
    overlayReady: true,
    failures: 0,
    lastError: null,
    healthy: true,
  });
  assert.equal(summary.status, 'installed');
  assert.equal(summary.installed, true);
  assert.deepEqual(summary.target, {
    id: 'tool-result-pruner',
    name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
  });
  assert.equal(summary.disabledRows, 2);
  assert.equal(summary.store.patched, 1);
  assert.equal(summary.exactClosure, true);
  assert.equal(summary.otherCompaction, 'unknown');
  assert.match(summary.note, /exact target only/);
  assert.match(summary.note, /not claimed absent/);

  const notInstalled = buildPrunerDiagnostics({ installed: false, error: 'boom' });
  assert.equal(notInstalled.status, 'not_installed');
  assert.equal(notInstalled.installed, false);
  assert.equal(notInstalled.disabledRows, 'unknown');
  assert.equal(notInstalled.exactClosure, 'unknown');
  assert.equal(notInstalled.otherCompaction, 'unknown');
  assert.equal(notInstalled.lastError, 'boom');

  const missing = buildPrunerDiagnostics(null);
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.installed, 'unknown');
  assert.deepEqual(missing.target, {
    id: 'tool-result-pruner',
    name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
  });
});

test('buildP2Diagnostics composes all sections and reuses modelTools registration counts', () => {
  const agent = agentWith({ headerCwd: '/workspace/repo' });
  const p2 = buildP2Diagnostics({
    capabilities: detectHostCapabilities(fullHost()),
    agents: [{ agentId: 'agent-1', agent }],
    delegation: [],
    sandbox: { enabled: true, installed: true, mode: 'workspace-write', activationBoundary: 'installed' },
    pruner: { installed: true, disabledRows: 1 },
    handoffAtTokens: 500000,
    modelTools: {
      enabled: true,
      added: 4,
      attempted: 1,
      failed: 0,
      duplicates: 0,
      skippedWorkers: 0,
      agents: [{ agentId: 'agent-1' }],
    },
  });

  assert.equal(p2.cwd.agents[0].workspaceSource, 'session.header.cwd');
  assert.equal(p2.cwd.agents[0].workspace, '/workspace/repo');
  assert.equal(p2.cwd.hostCwdFallback, false);
  assert.equal(p2.capabilities['workingDirectory.get'], true);
  assert.equal(p2.capabilities['sandboxPolicy.resolve'], true);
  assert.equal(p2.toolRegistration.source, 'modelTools');
  assert.equal(p2.toolRegistration.added, 4);
  assert.equal(p2.toolRegistration.agents, 1);
  assert.equal(p2.batch.available, false);
  assert.equal(p2.sandbox.status, 'installed');
  assert.equal(p2.pruner.target.id, 'tool-result-pruner');
  assert.equal(p2.handoff.thresholdTokens, 500000);

  const text = JSON.stringify(p2);
  assert.doesNotMatch(text, /(?:tokenPrice|pricePer|pricing|costUsd|usdPer)/i);

  const sparse = buildP2Diagnostics({});
  assert.equal(sparse.capabilities['workingDirectory.get'], 'unknown');
  assert.equal(sparse.capabilities['sandboxPolicy.resolve'], 'unknown');
  assert.equal(sparse.batch.available, false);
  assert.equal(sparse.sandbox.status, 'unknown');
  assert.equal(sparse.pruner.status, 'unknown');
  assert.equal(sparse.handoff.thresholdSource, 'default');
});

test('diagnostics never call mutating Host methods', () => {
  // Every fixture method throws when invoked, so a successful report proves
  // detection and formatting stayed side-effect free.
  const host = fullHost();
  const report = detectHostCapabilities(host);
  const p2 = buildP2Diagnostics({
    capabilities: report,
    agents: [{ agentId: 'agent-1', agent: agentWith({ headerCwd: '/workspace/repo' }) }],
    delegation: [],
    sandbox: null,
    pruner: null,
  });

  assert.equal(report.ok, true);
  assert.equal(p2.capabilities['workingDirectory.get'], true);
  assert.equal(p2.sandbox.status, 'unknown');
  assert.equal(p2.cwd.agents[0].workspaceSource, 'session.header.cwd');
});
