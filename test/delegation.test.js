import test from 'node:test';
import assert from 'node:assert/strict';

import { DELEGATION_TOOL_NAMES, registerDelegationTools } from '../src/tools/delegation.js';

/**
 * @returns {{ promise: Promise<any>, resolve: (value?: any) => void, reject: (error?: any) => void }}
 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * @param {string} name - Child name.
 * @param {object} [result] - Settled SubagentResult.
 * @param {object} [extra] - Extra activation fields.
 * @returns {object} Activation-shaped fake.
 */
function activation(name, result = { output: [], stopReason: 'completed' }, extra = {}) {
  return {
    name,
    childId: `child-${name}`,
    result: Promise.resolve(result),
    dispose: async () => {},
    ...extra,
  };
}

/**
 * Build a registration with a fake tool registry, fake subagents service, and
 * injectable worktree/reviewer seams. The default fakes never touch git or the
 * subagent runtime.
 * @param {(spec: object, index: number, disposals: string[]) => object} startImpl - startActivation fake.
 * @param {object} [options] - Overrides (exec, custom manager/queue, createBatch, submit, events).
 * @returns {object} Harness with definitions, handle, records and call helpers.
 */
function makeHarness(startImpl, options = {}) {
  const definitions = new Map();
  const unregistered = [];
  const calls = [];
  const disposals = [];
  const worktreeCalls = [];
  const reviewerSubmits = [];
  const events = options.events ?? [];

  const tools = {
    register(definition) {
      definitions.set(definition.name, definition);
      return () => unregistered.push(definition.name);
    },
  };

  const subagents = {
    async startActivation(spec) {
      calls.push(spec);
      return startImpl(spec, calls.length - 1, disposals);
    },
  };

  const manager = options.worktreeManager ?? {
    calls: [],
    createBatch(request) {
      this.calls.push('createBatch');
      worktreeCalls.push(request);
      if (typeof options.createBatch === 'function') return options.createBatch(request);
      const baseCommit = 'a'.repeat(40);
      return {
        status: 'created',
        batchId: 'worktree-batch-1',
        baseCommit,
        results: request.tasks.map((task, index) => ({
          index,
          name: task.name,
          status: 'created',
          path: `/repo/.agents/worktrees/${task.name}`,
          branch: task.name,
          baseCommit,
        })),
      };
    },
    dispose() {
      this.calls.push('dispose');
      events.push('worktree');
    },
  };

  const queue = options.reviewerQueue ?? {
    submit(raw) {
      reviewerSubmits.push(raw);
      if (typeof options.submit === 'function') return options.submit(raw, reviewerSubmits.length - 1);
      return {
        name: `rvw-${reviewerSubmits.length}`,
        reused: false,
        resultPromise: Promise.resolve({ output: [{ type: 'text', text: 'review ok' }], stopReason: 'completed' }),
      };
    },
    dispose() {
      events.push('queue');
    },
  };

  const exec = options.exec ?? { agent: { id: 'root' }, signal: new AbortController().signal };
  const handle = registerDelegationTools(
    { tools, subagents },
    {
      provider: 'spawn',
      ...(options.repoRoot === false ? {} : { repoRoot: options.repoRoot ?? '/repo' }),
      ...(options.worktreeFactory === undefined
        ? { worktreeManager: manager }
        : { createWorktreeManager: options.worktreeFactory }),
      reviewerQueue: queue,
      ...(options.worktreeOptions === undefined ? {} : { worktree: options.worktreeOptions }),
    },
  );

  return {
    definitions,
    handle,
    calls,
    disposals,
    unregistered,
    worktreeCalls,
    reviewerSubmits,
    manager,
    queue,
    events,
    exec,
    delegate: (args, execOverride = exec) => definitions.get('delegate_many').execute(args, execOverride),
    wait: (args, execOverride = exec) => definitions.get('wait_children').execute(args, execOverride),
  };
}

// ---------------------------------------------------------------------------
// Registration contract
// ---------------------------------------------------------------------------

test('exports the reviewed tool names and frozen handler keys', () => {
  assert.deepEqual([...DELEGATION_TOOL_NAMES], ['delegate_many', 'wait_children']);
  assert.equal(Object.isFrozen(DELEGATION_TOOL_NAMES), true);
});

test('registers exactly the two delegation tools and returns a disposable handle', () => {
  const h = makeHarness(() => activation('child'));
  assert.deepEqual([...h.definitions.keys()], ['delegate_many', 'wait_children']);
  for (const definition of h.definitions.values()) {
    assert.deepEqual(Object.keys(definition).sort(), [
      'description',
      'execute',
      'isConcurrencySafe',
      'name',
      'output',
      'parameters',
    ]);
    assert.equal(typeof definition.execute, 'function');
    assert.equal(typeof definition.output.render, 'function');
  }
  const delegateDescription = h.definitions.get('delegate_many').description;
  assert.match(delegateDescription, /wait_children/);
  assert.match(delegateDescription, /do not end the turn/i);
  assert.match(delegateDescription, /worktree/);

  const report = h.handle.dispose();
  assert.equal(report.disposed, true);
  assert.deepEqual(h.unregistered, ['delegate_many', 'wait_children']);
});

test('register requires tools and subagents services', () => {
  assert.throws(() => registerDelegationTools({}, {}), /tools service/);
  assert.throws(
    () => registerDelegationTools({ tools: { register() {} } }, {}),
    /subagents service/,
  );
});

// ---------------------------------------------------------------------------
// Shared batches and result assembly
// ---------------------------------------------------------------------------

test('starts one shared batch with caller delivery and resolves two results', async () => {
  const gates = [];
  const h = makeHarness(spec => {
    const gate = deferred();
    gates.push(gate);
    return { name: spec.name, childId: `child-${gates.length}`, result: gate.promise, dispose: async () => {} };
  });

  const started = await h.delegate({
    tasks: [
      { description: 'task a', prompt: 'alpha prompt' },
      { description: 'task b', prompt: 'beta prompt', name: 'beta', resultSchema: { type: 'object' } },
    ],
  });

  assert.equal(started.total, 2);
  assert.equal(started.isolation, 'shared');
  assert.equal(started.started.length, 2);
  assert.equal(h.calls.length, 2);
  for (const spec of h.calls) {
    assert.equal(spec.delivery, 'caller');
    assert.equal(spec.parent, h.exec.agent);
    assert.equal(spec.provider, 'spawn');
  }
  assert.deepEqual(h.calls[0].prompt, [{
    type: 'text',
    text: 'alpha prompt\n\n只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED',
  }]);
  assert.equal(h.calls[0].outputSchema, undefined);
  assert.equal(h.calls[1].name, 'beta');
  assert.deepEqual(h.calls[1].outputSchema, { type: 'object' });

  gates[0].resolve({ output: [{ type: 'text', text: 'fallback alpha' }], stopReason: 'completed' });
  gates[1].resolve({
    output: [{ type: 'text', text: 'fallback beta' }],
    stopReason: 'completed',
    structured: { ok: true },
  });

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'completed');
  assert.equal(waited.pending, 0);
  assert.equal(waited.tasks[0].outputFallback, 'fallback alpha');
  assert.equal(waited.tasks[0].structured, undefined);
  assert.equal(waited.tasks[0].structuredMissing, undefined);
  assert.deepEqual(waited.tasks[1].structured, { ok: true });
  assert.equal(waited.tasks[1].structuredMissing, undefined);
});

test('reports structuredMissing when a requested structured result is absent', async () => {
  const h = makeHarness(() => activation('child', {
    output: [{ type: 'text', text: 'plain text only' }],
    stopReason: 'completed',
  }));

  const started = await h.delegate({
    tasks: [{ description: 'needs schema', prompt: 'produce json', resultSchema: { type: 'object' } }],
  });
  const waited = await h.wait({ batchId: started.batchId });

  assert.equal(waited.tasks[0].structuredMissing, true);
  assert.deepEqual(waited.tasks[0].error, {
    code: 'STRUCTURED_MISSING',
    message: 'the subagent completed without the structured result requested by resultSchema',
  });
  assert.equal(waited.tasks[0].outputFallback, 'plain text only');
});

test('reports partial startup failures without stopping the remaining tasks', async () => {
  let index = 0;
  const h = makeHarness(() => {
    index += 1;
    if (index === 2) {
      const error = new Error('child start exploded');
      error.code = 'E_START';
      throw error;
    }
    return activation(`child-${index}`, {
      output: [{ type: 'text', text: `child ${index} complete` }],
      stopReason: 'completed',
    });
  });

  const started = await h.delegate({
    tasks: [
      { description: 'first', prompt: 'one' },
      { description: 'second', prompt: 'two' },
      { description: 'third', prompt: 'three' },
    ],
  });

  assert.deepEqual(started.started.map(item => item.index), [0, 2]);
  assert.equal(started.rejected.length, 1);
  assert.equal(started.rejected[0].index, 1);
  assert.equal(started.rejected[0].error.code, 'E_START');
  assert.equal(started.unscheduled.length, 0);
  assert.equal(h.calls.length, 3);

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'completed');
  assert.deepEqual(waited.tasks.map(task => task.status), ['started', 'rejected', 'started']);
  assert.equal(waited.tasks[1].error.code, 'E_START');
  assert.equal(waited.tasks[0].outputFallback, 'child 1 complete');
  assert.equal(waited.tasks[2].outputFallback, 'child 3 complete');
});

test('reports capacity rejection as unscheduled instead of silently skipping', async () => {
  let index = 0;
  const h = makeHarness(() => {
    index += 1;
    if (index === 2) {
      const error = new Error('subagent limit reached (active child limit: 2); wait for an existing child to finish');
      error.code = 'ACTIVATION_LIMIT_REACHED';
      throw error;
    }
    return activation(`child-${index}`);
  });

  const started = await h.delegate({
    tasks: [
      { description: 'first', prompt: 'one' },
      { description: 'second', prompt: 'two' },
      { description: 'third', prompt: 'three' },
    ],
  });

  assert.deepEqual(started.started.map(item => item.index), [0]);
  assert.equal(started.rejected.length, 1);
  assert.equal(started.rejected[0].error.code, 'ACTIVATION_LIMIT_REACHED');
  assert.deepEqual(started.unscheduled.map(item => item.index), [2]);
  assert.equal(started.unscheduled[0].error.code, 'ACTIVATION_LIMIT_REACHED');
  assert.equal(h.calls.length, 2);
});

test('unknown batch ids are reported explicitly', async () => {
  const h = makeHarness(() => activation('child'));
  const waited = await h.wait({ batchId: 'batch-does-not-exist' });
  assert.equal(waited.status, 'unknown');
  assert.equal(waited.pending, 0);
  assert.deepEqual(waited.error, {
    code: 'UNKNOWN_BATCH',
    message: 'no delegation batch "batch-does-not-exist" is registered in this process',
  });
});

test('wait timeout returns a snapshot and a later wait collects the result', async () => {
  const gate = deferred();
  const h = makeHarness(() => ({ name: 'slow', childId: 'c', result: gate.promise, dispose: async () => {} }));
  const started = await h.delegate({ tasks: [{ description: 'slow task', prompt: 'slow' }] });

  const first = await h.wait({ batchId: started.batchId, timeoutMs: 5 });
  assert.equal(first.status, 'timeout');
  assert.equal(first.pending, 1);
  assert.equal(first.timeoutMs, 5);
  assert.equal(first.tasks[0].pending, true);

  gate.resolve({ output: [{ type: 'text', text: 'done late' }], stopReason: 'completed' });
  const second = await h.wait({ batchId: started.batchId, timeoutMs: 1000 });
  assert.equal(second.status, 'completed');
  assert.equal(second.pending, 0);
  assert.equal(second.tasks[0].outputFallback, 'done late');
});

test('wait responds to caller abort without cancelling the child', async () => {
  const controller = new AbortController();
  const exec = { agent: { id: 'root' }, signal: controller.signal };
  const gate = deferred();
  const h = makeHarness(() => ({ name: 'cancelled', childId: 'c', result: gate.promise, dispose: async () => {} }), { exec });
  const started = await h.delegate({ tasks: [{ description: 'cancel me', prompt: 'long' }] }, exec);

  const waiting = h.wait({ batchId: started.batchId, timeoutMs: 10_000 }, exec);
  controller.abort();
  const waited = await waiting;
  assert.equal(waited.status, 'aborted');
  assert.equal(waited.pending, 1);

  gate.resolve({ output: [], stopReason: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  const again = await h.wait({ batchId: started.batchId, timeoutMs: 10_000 }, exec);
  assert.equal(again.status, 'aborted');
  assert.equal(again.pending, 0);

  const fresh = { agent: { id: 'root' }, signal: new AbortController().signal };
  const later = await h.wait({ batchId: started.batchId }, fresh);
  assert.equal(later.status, 'completed');
});

test('wait returns immediately from an already-aborted signal without cancelling children', async () => {
  const controller = new AbortController();
  const gate = deferred();
  const exec = { agent: { id: 'root' }, signal: controller.signal };
  const h = makeHarness(
    () => ({ name: 'pending', childId: 'c', result: gate.promise, dispose: async () => {} }),
    { exec },
  );
  const started = await h.delegate({ tasks: [{ description: 'pending', prompt: 'long' }] }, exec);
  controller.abort();

  const waited = await h.wait({ batchId: started.batchId, timeoutMs: 10_000 }, exec);
  assert.equal(waited.status, 'aborted');
  assert.equal(waited.pending, 1);
  assert.equal(waited.tasks[0].pending, true);
  assert.equal(h.disposals.length, 0);

  gate.resolve({ output: [{ type: 'text', text: 'done after abort' }], stopReason: 'completed' });
  const fresh = { agent: { id: 'root' }, signal: new AbortController().signal };
  const later = await h.wait({ batchId: started.batchId }, fresh);
  assert.equal(later.status, 'completed');
  assert.equal(later.tasks[0].outputFallback, 'done after abort');
});

test('dispose aborts open batches, disposes activations and unregisters tools once', async () => {
  const gate = deferred();
  const h = makeHarness((spec, _index, disposals) => ({
    name: spec.name,
    childId: 'c',
    result: gate.promise,
    dispose: async () => disposals.push(spec.name),
  }));
  const started = await h.delegate({ tasks: [{ description: 'pending', prompt: 'pending' }] });

  const report = h.handle.dispose();
  assert.equal(report.disposed, true);
  assert.equal(report.activations, 1);
  assert.equal(h.disposals.length, 1);
  assert.deepEqual(h.unregistered, ['delegate_many', 'wait_children']);

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'disposed');
  assert.equal(waited.pending, 1);

  assert.deepEqual(h.handle.dispose(), { disposed: false, reason: 'already-disposed' });
});

test('rejects unknown isolation modes instead of silently falling back', async () => {
  const h = makeHarness(() => activation('child'));
  await assert.rejects(
    h.delegate({ tasks: [{ description: 'a', prompt: 'a' }], isolation: 'container' }),
    /isolation "container" is not supported.*shared.*worktree/,
  );
});

test('diagnostics stay numeric while a 20k outputFallback is returned in full', async () => {
  const huge = 'x'.repeat(20_000);
  const h = makeHarness(() => activation('child', {
    output: [{ type: 'text', text: huge }],
    stopReason: 'completed',
  }));
  const started = await h.delegate({ tasks: [{ description: 'huge output', prompt: 'huge' }] });
  const waited = await h.wait({ batchId: started.batchId });

  const diag = h.handle.diagnostics();
  assert.deepEqual(Object.keys(diag).sort(), [
    'batches',
    'disposedBatches',
    'openBatches',
    'reviewers',
    'tasks',
    'worktrees',
  ].sort());
  assert.equal(diag.tasks.total, 1);
  assert.equal(diag.tasks.started, 1);
  assert.equal(diag.tasks.settled, 1);
  assert.deepEqual(diag.worktrees, { batches: 0, created: 0, rejected: 0 });
  assert.deepEqual(diag.reviewers, { submitted: 0, reused: 0, rejected: 0 });
  const serialized = JSON.stringify(diag);
  assert.ok(!serialized.includes('token'));
  assert.ok(!serialized.includes('prompt'));

  // Canonical value: the full 20k text, beyond both the old 4k fallback and
  // the old 12k render bounds.
  assert.equal(waited.tasks[0].outputFallback, huge);
  // Render is the only channel the root can see: it must carry every byte too.
  const rendered = h.definitions.get('wait_children').output.render({}, waited);
  assert.equal(rendered[0].type, 'text');
  assert.ok(rendered[0].text.includes(huge));
  assert.ok(rendered[0].text.length > 20_000);
  assert.ok(!rendered[0].text.includes('truncated'));
});

test('renders more than twelve completed tasks without slicing any result', async () => {
  const tasks = Array.from({ length: 15 }, (_, index) => ({
    description: `task ${index}`,
    prompt: `prompt ${index}`,
  }));
  const h = makeHarness(spec => activation(spec.name ?? 'worker', {
    output: [{ type: 'text', text: `${spec.label} complete` }],
    stopReason: 'completed',
  }));

  const started = await h.delegate({ tasks });
  assert.equal(started.total, 15);
  assert.equal(started.started.length, 15);

  const delegateRendered = h.definitions.get('delegate_many').output.render({}, started)[0].text;
  for (let index = 0; index < 15; index += 1) {
    assert.ok(delegateRendered.includes(`- started [${index}]`), `delegate render lost task ${index}`);
  }
  assert.ok(!delegateRendered.includes('not rendered'));

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.tasks.length, 15);
  assert.deepEqual(waited.tasks.map(task => task.index), Array.from({ length: 15 }, (_, index) => index));
  const rendered = h.definitions.get('wait_children').output.render({}, waited)[0].text;
  for (let index = 0; index < 15; index += 1) {
    assert.ok(rendered.includes(`[${index}]`), `wait render lost task ${index}`);
    assert.ok(rendered.includes(`task ${index} complete`), `wait render lost output for task ${index}`);
  }
  assert.ok(!rendered.includes('not rendered'));
  assert.ok(!rendered.includes('truncated'));
});

test('returns nested unicode structured values and a >4k unicode fallback in full', async () => {
  const structured = {
    标题: '交付报告',
    详情: '中文内容'.repeat(1_200),
    嵌套: {
      字段: Array.from({ length: 40 }, (_, index) => ({
        序号: index,
        说明: `第${index}项中文说明`,
      })),
    },
    布尔: true,
    数值: 42.5,
  };
  const fallback = `开头🙂${'长文本'.repeat(1_500)}结尾🎼`;
  const h = makeHarness(() => activation('child', {
    output: [{ type: 'text', text: fallback }],
    stopReason: 'completed',
    structured,
  }));

  const started = await h.delegate({
    tasks: [{ description: 'unicode result', prompt: 'produce unicode', resultSchema: { type: 'object' } }],
  });
  const waited = await h.wait({ batchId: started.batchId });

  assert.deepEqual(waited.tasks[0].structured, structured);
  assert.equal(waited.tasks[0].outputFallback, fallback);
  const rendered = h.definitions.get('wait_children').output.render({}, waited)[0].text;
  assert.ok(rendered.includes(`structured: ${JSON.stringify(structured)}`));
  assert.ok(rendered.includes(fallback));
  assert.ok(rendered.includes('🙂'));
  assert.ok(rendered.includes('🎼'));
  assert.ok(!rendered.includes('truncated'));
});

test('keeps a long task description visible when the child has a name', async () => {
  const description = `长描述：${'完整保留；'.repeat(80)}`;
  const h = makeHarness(() => activation('named-child', {
    output: [{ type: 'text', text: 'named output' }],
    stopReason: 'completed',
  }));
  const started = await h.delegate({ tasks: [{ description, prompt: 'keep description' }] });
  const waited = await h.wait({ batchId: started.batchId });

  assert.equal(waited.tasks[0].name, 'named-child');
  assert.equal(waited.tasks[0].description, description);
  const rendered = h.definitions.get('wait_children').output.render({}, waited)[0].text;
  assert.ok(rendered.includes('named-child'));
  assert.ok(rendered.includes(description));
});

test('preserves long stop diagnostics and long rejection messages verbatim', async () => {
  const diagnostic = `失败原因：${'权限校验失败；'.repeat(1_000)}`;
  const description = `长任务描述：${'不要截断这一项；'.repeat(60)}`;
  const h = makeHarness(() => activation(undefined, {
    output: [{ type: 'text', text: 'partial output before failure' }],
    stopReason: 'error',
    diagnostic,
  }));
  const started = await h.delegate({ tasks: [{ description, prompt: 'fail with detail' }] });
  const waited = await h.wait({ batchId: started.batchId });

  assert.equal(waited.tasks[0].description, description);
  assert.equal(waited.tasks[0].stopReason, 'error');
  assert.equal(waited.tasks[0].error.message, diagnostic);
  const rendered = h.definitions.get('wait_children').output.render({}, waited)[0].text;
  assert.ok(rendered.includes(description));
  assert.ok(rendered.includes(`stopReason error`));
  assert.ok(rendered.includes(diagnostic));
  assert.ok(rendered.includes('partial output before failure'));

  const longRejection = `启动被拒绝：${'路由未配置；'.repeat(1_000)}`;
  const gate = deferred();
  const rejectedHarness = makeHarness(() => ({
    name: 'rejected',
    childId: 'c',
    result: gate.promise,
    dispose: async () => {},
  }));
  const rejectedStart = await rejectedHarness.delegate({
    tasks: [{ description: 'rejected failure', prompt: 'reject with detail' }],
  });
  gate.reject(Object.assign(new Error(longRejection), { code: 'E_LONG_REJECTION' }));
  const rejectedWait = await rejectedHarness.wait({ batchId: rejectedStart.batchId });
  assert.equal(rejectedWait.tasks[0].error.code, 'E_LONG_REJECTION');
  assert.equal(rejectedWait.tasks[0].error.message, longRejection);
  const rejectedRender = rejectedHarness.definitions.get('wait_children').output.render({}, rejectedWait)[0].text;
  assert.ok(rejectedRender.includes(longRejection));
  assert.ok(!rejectedRender.includes('truncated'));
});

test('has no plugin-side batch cap and reports over-capacity tasks explicitly', async () => {
  const h = makeHarness(spec => activation(spec.name ?? 'worker', {
    output: [{ type: 'text', text: `${spec.label} complete` }],
    stopReason: 'completed',
  }));
  const delegateDefinition = h.definitions.get('delegate_many');
  assert.equal(delegateDefinition.parameters.properties.tasks.maxItems, undefined);

  let attempts = 0;
  const capped = makeHarness(() => {
    attempts += 1;
    if (attempts === 14) {
      const error = new Error('subagent limit reached (active child limit: 13); wait for an existing child to finish');
      error.code = 'ACTIVATION_LIMIT_REACHED';
      throw error;
    }
    return activation(`worker-${attempts}`, {
      output: [{ type: 'text', text: `worker ${attempts} complete` }],
      stopReason: 'completed',
    });
  });
  const tasks = Array.from({ length: 15 }, (_, index) => ({
    description: `task ${index}`,
    prompt: `prompt ${index}`,
  }));
  const started = await capped.delegate({ tasks });

  assert.equal(started.total, 15);
  assert.equal(started.started.length, 13);
  assert.equal(started.rejected.length, 1);
  assert.equal(started.rejected[0].index, 13);
  assert.equal(started.rejected[0].error.code, 'ACTIVATION_LIMIT_REACHED');
  assert.equal(started.unscheduled.length, 1);
  assert.equal(started.unscheduled[0].index, 14);
  assert.equal(started.unscheduled[0].error.code, 'ACTIVATION_LIMIT_REACHED');
  assert.equal(attempts, 14);

  const delegateRendered = capped.definitions.get('delegate_many').output.render({}, started)[0].text;
  assert.ok(delegateRendered.includes('rejected [13] ACTIVATION_LIMIT_REACHED'));
  assert.ok(delegateRendered.includes('unscheduled [14] ACTIVATION_LIMIT_REACHED'));
  assert.ok(!delegateRendered.includes('not rendered'));

  const waited = await capped.wait({ batchId: started.batchId });
  assert.equal(waited.tasks.length, 15);
  assert.equal(waited.tasks.filter(task => task.status === 'started').length, 13);
  assert.equal(waited.tasks.filter(task => task.status === 'rejected').length, 1);
  assert.equal(waited.tasks.filter(task => task.status === 'unscheduled').length, 1);
  assert.deepEqual(waited.tasks.map(task => task.index), Array.from({ length: 15 }, (_, index) => index));
  const rendered = capped.definitions.get('wait_children').output.render({}, waited)[0].text;
  for (const index of [0, 12, 13, 14]) {
    assert.ok(rendered.includes(`[${index}]`), `wait render lost task ${index}`);
  }
  assert.ok(!rendered.includes('truncated'));
});

// ---------------------------------------------------------------------------
// Shared write-scope coordination
// ---------------------------------------------------------------------------

test('keeps single-task compatibility while documenting two-or-more routing', async () => {
  const h = makeHarness(() => activation('child'));
  const definition = h.definitions.get('delegate_many');

  assert.match(definition.description, /native subagent/i);
  assert.match(definition.description, /still accepted for backward compatibility/);
  assert.match(definition.description, /single task/i);
  assert.match(definition.description, /two or more independent/i);
  assert.match(definition.parameters.properties.tasks.description, /two or more independent tasks/i);
  assert.match(
    definition.parameters.properties.tasks.items.properties.writeScope.description,
    /read-only/i,
  );

  const started = await h.delegate({ tasks: [{ description: 'only task', prompt: 'solo' }] });
  assert.equal(started.total, 1);
  assert.equal(started.started.length, 1);
  assert.equal(started.rejected.length, 0);
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0].prompt[0].text, /只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED/);
});

test('omitting writeScope marks a shared task read-only and appends the exact contract', async () => {
  const h = makeHarness(() => activation('child'));
  const result = await h.delegate({
    tasks: [
      { description: 'reader a', prompt: 'inspect evidence a' },
      { description: 'reader b', prompt: 'inspect evidence b' },
    ],
  });

  assert.equal(result.started.length, 2);
  assert.equal(result.rejected.length, 0);
  for (const spec of h.calls) {
    assert.match(
      spec.prompt[0].text,
      /只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED$/,
    );
  }
});

test('shared mode checks only real write scopes: read-only tasks share evidence and [] stays invalid', async () => {
  const h = makeHarness(() => activation('child'));
  const result = await h.delegate({
    tasks: [
      { description: 'reader a', prompt: 'read a' },
      { description: 'reader b', prompt: 'read b' },
      { description: 'writer a', prompt: 'write a', writeScope: ['src/a'] },
      { description: 'writer b', prompt: 'write b', writeScope: ['src/a/b'] },
      { description: 'empty scope', prompt: 'invalid', writeScope: [] },
    ],
  });

  assert.deepEqual(result.started.map(item => item.description).sort(), ['reader a', 'reader b']);
  const codes = Object.fromEntries(result.rejected.map(item => [item.description, item.error.code]));
  assert.equal(codes['writer a'], 'WRITE_SCOPE_CONFLICT');
  assert.equal(codes['writer b'], 'WRITE_SCOPE_CONFLICT');
  assert.equal(codes['empty scope'], 'INVALID_TASK');
  assert.equal(h.calls.length, 2);
  for (const spec of h.calls) {
    assert.match(spec.prompt[0].text, /只读任务：不得修改任何文件/);
  }
});

test('worktree isolation still rejects a task without writeScope', async () => {
  const h = makeHarness(() => activation('child'));
  const result = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'missing a', prompt: 'a', name: 'work-a', acceptance: 'a' },
      { description: 'missing b', prompt: 'b', name: 'work-b', acceptance: 'b' },
    ],
  });

  assert.equal(result.started.length, 0);
  assert.equal(result.rejected.length, 2);
  for (const item of result.rejected) {
    assert.equal(item.error.code, 'WORKTREE_CONTRACT_INCOMPLETE');
    assert.match(item.error.message, /writeScope/);
  }
  assert.equal(h.calls.length, 0);
});

test('a wait timeout keeps settled results and a later wait returns the rest in full', async () => {
  const gate = deferred();
  let index = 0;
  const h = makeHarness(() => {
    index += 1;
    if (index === 2) {
      return { name: 'slow', childId: 'slow', result: gate.promise, dispose: async () => {} };
    }
    return activation('fast', {
      output: [{ type: 'text', text: 'fast complete' }],
      stopReason: 'completed',
    });
  });

  const started = await h.delegate({
    tasks: [
      { description: 'fast task', prompt: 'fast' },
      { description: 'slow task', prompt: 'slow' },
    ],
  });
  const first = await h.wait({ batchId: started.batchId, timeoutMs: 5 });
  assert.equal(first.status, 'timeout');
  assert.equal(first.pending, 1);
  assert.notEqual(first.tasks[0].pending, true);
  assert.equal(first.tasks[0].description, 'fast task');
  assert.equal(first.tasks[0].outputFallback, 'fast complete');
  assert.equal(first.tasks[0].error, undefined);
  assert.equal(first.tasks[1].pending, true);

  gate.resolve({ output: [{ type: 'text', text: 'slow complete' }], stopReason: 'completed' });
  const second = await h.wait({ batchId: started.batchId, timeoutMs: 1000 });
  assert.equal(second.status, 'completed');
  assert.equal(second.tasks[1].description, 'slow task');
  assert.equal(second.tasks[1].outputFallback, 'slow complete');
});

test('shared mode rejects overlapping or identical write scopes', async () => {
  const h = makeHarness(() => activation('child'));
  const result = await h.delegate({
    tasks: [
      { description: 'task a', prompt: 'a', writeScope: ['src/a'] },
      { description: 'task b', prompt: 'b', writeScope: ['src/a/b'] },
      { description: 'task c', prompt: 'c', writeScope: ['src/a/b'] },
      { description: 'task d', prompt: 'd', writeScope: ['src/d'] },
    ],
  });

  assert.deepEqual(result.started.map(item => item.description), ['task d']);
  assert.equal(result.rejected.length, 3);
  for (const rejected of result.rejected) {
    assert.equal(rejected.error.code, 'WRITE_SCOPE_CONFLICT');
    assert.match(rejected.error.message, /task \d/);
  }
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].label, 'task d');
});

// ---------------------------------------------------------------------------
// Worktree isolation
// ---------------------------------------------------------------------------

test('worktree batches create one checkout per worker and start with the padded contract', async () => {
  const baseCommit = 'b'.repeat(40);
  const controller = new AbortController();
  const h = makeHarness(spec => activation(spec.name, {
    output: [{ type: 'text', text: `${spec.name} complete` }],
    stopReason: 'completed',
    structured: { task: spec.name },
  }), {
    exec: { agent: { id: 'root' }, signal: controller.signal },
    createBatch(request) {
      return {
        status: 'created',
        batchId: 'worktree-batch-1',
        baseCommit,
        results: request.tasks.map((task, index) => ({
          index,
          name: task.name,
          status: 'created',
          path: `/repo/.agents/worktrees/${task.name}`,
          branch: task.name,
          baseCommit,
        })),
      };
    },
  });

  const started = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'implement a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a tests pass' },
      { description: 'worker b', prompt: 'implement b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b tests pass' },
    ],
  });

  assert.equal(h.worktreeCalls.length, 1);
  assert.equal(h.worktreeCalls[0].repoRoot, '/repo');
  assert.equal(h.worktreeCalls[0].baseRef, 'HEAD');
  assert.deepEqual(h.worktreeCalls[0].tasks, [
    { name: 'work-a', writeScope: ['src/a'] },
    { name: 'work-b', writeScope: ['src/b'] },
  ]);
  assert.ok(h.worktreeCalls[0].signal instanceof AbortSignal);
  assert.equal(started.baseCommit, baseCommit);
  assert.equal(started.started.length, 2);
  assert.equal(started.started[0].path, '/repo/.agents/worktrees/work-a');
  assert.equal(started.started[0].branch, 'work-a');
  assert.equal(started.started[0].baseCommit, baseCommit);
  assert.equal(started.started[0].integrationRequired, true);
  assert.equal(h.calls[0].cwd, '/repo/.agents/worktrees/work-a');
  assert.equal(h.calls[1].cwd, '/repo/.agents/worktrees/work-b');
  const prompt = h.calls[0].prompt[0].text;
  for (const needle of [
    'implement a',
    '/repo/.agents/worktrees/work-a',
    'Branch: work-a',
    `base commit: ${baseCommit}`,
    'src/a',
    'a tests pass',
    'independent commit',
    'root agent integrates',
    'shared integration files',
  ]) {
    assert.ok(prompt.includes(needle), `worktree prompt is missing ${JSON.stringify(needle)}`);
  }
  assert.deepEqual(h.calls[0].delivery, 'caller');
  assert.deepEqual(h.manager.calls, ['createBatch']);

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'completed');
  assert.equal(waited.tasks[0].path, '/repo/.agents/worktrees/work-a');
  assert.equal(waited.tasks[0].branch, 'work-a');
  assert.equal(waited.tasks[0].baseCommit, baseCommit);
  assert.equal(waited.tasks[0].integrationRequired, true);
  assert.deepEqual(waited.tasks[0].structured, { task: 'work-a' });
  assert.deepEqual(h.manager.calls, ['createBatch']);

  controller.abort();
  assert.equal(h.worktreeCalls[0].signal.aborted, true);
  h.handle.dispose();
  assert.deepEqual(h.manager.calls, ['createBatch', 'dispose']);
});

test('worktree partial creation starts created checkouts and rejects failed ones', async () => {
  const baseCommit = 'c'.repeat(40);
  const h = makeHarness(spec => activation(spec.name, { output: [], stopReason: 'completed' }), {
    createBatch() {
      return {
        status: 'partial',
        baseCommit,
        results: [
          { index: 0, name: 'work-a', status: 'created', path: '/repo/.agents/worktrees/work-a', branch: 'work-a', baseCommit },
          { index: 1, name: 'work-b', status: 'rejected', code: 'branch-conflict', reason: 'branch already exists' },
          { index: 2, name: 'work-c', status: 'rejected', code: 'not-started-after-failure', reason: 'earlier failure' },
        ],
      };
    },
  });

  const started = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
      { description: 'worker c', prompt: 'c', name: 'work-c', writeScope: ['src/c'], acceptance: 'c' },
    ],
  });

  assert.equal(started.started.length, 1);
  assert.equal(started.started[0].branch, 'work-a');
  assert.deepEqual(started.rejected.map(item => item.index), [1, 2]);
  assert.equal(started.rejected[0].error.code, 'branch-conflict');
  assert.equal(started.rejected[1].error.code, 'not-started-after-failure');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].cwd, '/repo/.agents/worktrees/work-a');

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.tasks[0].status, 'started');
  assert.equal(waited.tasks[0].path, '/repo/.agents/worktrees/work-a');
  assert.equal(waited.tasks[1].status, 'rejected');
  assert.equal(waited.tasks[1].error.code, 'branch-conflict');
  assert.equal(waited.tasks[2].status, 'rejected');
});

test('worktree batch rejection starts nothing and reports every task', async () => {
  const h = makeHarness(() => activation('child'), {
    createBatch() {
      return {
        status: 'rejected',
        code: 'dirty-baseline',
        reason: 'working tree is not clean',
        results: [
          { index: 0, status: 'rejected', code: 'dirty-baseline', reason: 'working tree is not clean' },
          { index: 1, status: 'rejected', code: 'dirty-baseline', reason: 'working tree is not clean' },
        ],
      };
    },
  });

  const started = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
    ],
  });

  assert.equal(started.started.length, 0);
  assert.equal(started.rejected.length, 2);
  assert.ok(started.rejected.every(item => item.error.code === 'dirty-baseline'));
  assert.equal(h.calls.length, 0);
  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'completed');
  assert.equal(waited.pending, 0);
  assert.ok(waited.tasks.every(task => task.status === 'rejected'));
});

test('worktree mode requires name, writeScope and acceptance before starting', async () => {
  const requests = [];
  const h = makeHarness(() => activation('child'), {
    createBatch(request) {
      requests.push(request);
      return {
        status: 'rejected',
        code: 'insufficient-tasks',
        reason: 'at least two worktree tasks are required',
        results: request.tasks.map((task, index) => ({
          index,
          name: task.name,
          status: 'rejected',
          code: 'insufficient-tasks',
          reason: 'at least two worktree tasks are required',
        })),
      };
    },
  });

  const started = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'valid', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'missing acceptance', prompt: 'b', name: 'work-b', writeScope: ['src/b'] },
    ],
  });

  assert.equal(started.started.length, 0);
  assert.equal(started.rejected.length, 2);
  const codes = started.rejected.map(item => item.error.code).sort();
  assert.deepEqual(codes, ['WORKTREE_CONTRACT_INCOMPLETE', 'insufficient-tasks']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tasks.length, 1);
  assert.equal(requests[0].tasks[0].name, 'work-a');
  assert.equal(h.calls.length, 0);
});

test('worktree batches without a repoRoot fail explicitly instead of using the Host cwd', async () => {
  const h = makeHarness(() => activation('child'), { repoRoot: false });

  const result = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
    ],
  });

  assert.equal(result.started.length, 0);
  assert.equal(result.rejected.length, 2);
  for (const item of result.rejected) {
    assert.equal(item.error.code, 'WORKTREE_CREATE_FAILED');
    assert.match(item.error.message, /repoRoot/);
  }
  assert.equal(h.calls.length, 0);
});

test('worktree manager creation receives the subprocessEnv capability', async () => {
  const captured = [];
  const factory = (scope, deps) => {
    captured.push(deps);
    return {
      createBatch(request) {
        const baseCommit = 'e'.repeat(40);
        return {
          status: 'created',
          baseCommit,
          results: request.tasks.map((task, index) => ({
            index,
            name: task.name,
            status: 'created',
            path: `/repo/.agents/worktrees/${task.name}`,
            branch: task.name,
            baseCommit,
          })),
        };
      },
      dispose() {},
    };
  };
  const tasks = [
    { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
    { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
  ];

  const defaultHarness = makeHarness(spec => activation(spec.name), { worktreeFactory: factory });
  const defaultResult = await defaultHarness.delegate({ isolation: 'worktree', tasks });
  assert.equal(defaultResult.started.length, 2);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].subprocessEnv, true);

  const disabledHarness = makeHarness(spec => activation(spec.name), {
    worktreeFactory: factory,
    worktreeOptions: { subprocessEnv: false },
  });
  await disabledHarness.delegate({ isolation: 'worktree', tasks });
  assert.equal(captured.length, 2);
  assert.equal(captured[1].subprocessEnv, false);
});

test('worktree capability errors are reported, never silently ignored', async () => {
  const h = makeHarness(() => activation('child'), {
    createBatch() {
      return {
        status: 'rejected',
        code: 'subprocess-env-unsupported',
        reason: 'the Electron runtime needs ELECTRON_RUN_AS_NODE=1',
        results: [
          { index: 0, status: 'rejected', code: 'subprocess-env-unsupported', reason: 'env capability missing' },
          { index: 1, status: 'rejected', code: 'subprocess-env-unsupported', reason: 'env capability missing' },
        ],
      };
    },
  });

  const result = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
    ],
  });

  assert.equal(result.started.length, 0);
  assert.deepEqual(result.rejected.map(item => item.error.code), [
    'subprocess-env-unsupported',
    'subprocess-env-unsupported',
  ]);
  assert.equal(h.calls.length, 0);
  const waited = await h.wait({ batchId: result.batchId });
  assert.equal(waited.status, 'completed');
  assert.ok(waited.tasks.every(task => task.error?.code === 'subprocess-env-unsupported'));
});

test('worktree creation forwards the combined signal and reports cancellation', async () => {
  const controller = new AbortController();
  const exec = { agent: { id: 'root' }, signal: controller.signal };
  let capturedSignal;
  const h = makeHarness(() => activation('child'), {
    exec,
    createBatch(request) {
      capturedSignal = request.signal;
      controller.abort();
      return {
        status: 'rejected',
        code: 'worktree-aborted',
        reason: 'worktree creation was aborted',
        results: request.tasks.map((task, index) => ({
          index,
          name: task.name,
          status: 'rejected',
          code: 'worktree-aborted',
          reason: 'worktree creation was aborted',
        })),
      };
    },
  });

  const result = await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
    ],
  }, exec);

  assert.ok(capturedSignal instanceof AbortSignal);
  assert.equal(capturedSignal.aborted, true);
  assert.equal(result.started.length, 0);
  assert.deepEqual(result.rejected.map(item => item.error.code), ['worktree-aborted', 'worktree-aborted']);
  assert.equal(h.calls.length, 0);
});

test('worktree isolation rejects reviewer tasks explicitly', async () => {
  const h = makeHarness(() => activation('child'));
  await assert.rejects(
    h.delegate({
      isolation: 'worktree',
      tasks: [
        {
          description: 'reviewer',
          prompt: 'review',
          reviewer: { key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
        },
        { description: 'worker', prompt: 'w', name: 'work-w', writeScope: ['src/w'], acceptance: 'w' },
      ],
    }),
    /reviewer tasks cannot be combined with worktree isolation/,
  );
  assert.equal(h.worktreeCalls.length, 0);
  assert.equal(h.reviewerSubmits.length, 0);
});

// ---------------------------------------------------------------------------
// Reviewer routing
// ---------------------------------------------------------------------------

test('reviewer tasks use the queue, reuse sessions and strip structured results', async () => {
  const submits = [];
  let call = 0;
  const queue = {
    submit(raw) {
      submits.push(raw);
      call += 1;
      if (call === 1) {
        return {
          name: 'rvw-1',
          reused: false,
          resultPromise: Promise.resolve({
            output: [{ type: 'text', text: 'first pass' }],
            stopReason: 'completed',
            structured: { verdict: 'ok' },
          }),
        };
      }
      return {
        name: 'rvw-1',
        reused: true,
        resultPromise: Promise.resolve({
          output: [{ type: 'text', text: 'second pass' }],
          stopReason: 'completed',
        }),
      };
    },
    dispose() {},
  };
  const h = makeHarness(() => {
    throw new Error('reviewer tasks must not start a worker');
  }, { reviewerQueue: queue });

  const started = await h.delegate({
    tasks: [
      {
        description: 'review one',
        prompt: 'review prompt one',
        reviewer: { key: 'mod', domain: 'security', goal: 'g1', scope: 's1', acceptance: 'a1', diff: 'diff-1' },
      },
      {
        description: 'review two',
        prompt: 'review prompt two',
        reviewer: {
          key: 'mod',
          domain: 'security',
          risk: 'high',
          fresh: true,
          goal: 'g2',
          scope: 's2',
          acceptance: 'a2',
          diff: 'diff-2',
        },
      },
    ],
  });

  assert.equal(h.calls.length, 0);
  assert.equal(started.started.length, 2);
  assert.equal(started.started[0].name, 'rvw-1');
  assert.deepEqual(started.started[0].reviewer, { key: 'mod', domain: 'security', reused: false });
  assert.deepEqual(started.started[1].reviewer, { key: 'mod', domain: 'security', reused: true });
  assert.equal(submits.length, 2);
  assert.equal(submits[0].description, 'review one');
  assert.equal(
    submits[0].prompt,
    'review prompt one\n\n只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED',
  );
  assert.equal(submits[0].goal, 'g1');
  assert.equal(submits[0].scope, 's1');
  assert.equal(submits[0].acceptance, 'a1');
  assert.equal(submits[0].diff, 'diff-1');
  assert.ok(submits[0].signal);
  assert.equal(submits[1].risk, 'high');
  assert.equal(submits[1].fresh, true);

  const waited = await h.wait({ batchId: started.batchId });
  assert.equal(waited.status, 'completed');
  assert.equal(waited.tasks[0].outputFallback, 'first pass');
  assert.equal(waited.tasks[0].structured, undefined);
  assert.equal(waited.tasks[1].outputFallback, 'second pass');
  assert.equal(waited.tasks[1].structured, undefined);
  assert.deepEqual(waited.tasks[0].reviewer, { key: 'mod', domain: 'security', reused: false });
  assert.deepEqual(waited.tasks[1].reviewer, { key: 'mod', domain: 'security', reused: true });
  assert.equal(waited.tasks[0].error, undefined);
});

test('reviewer role is read-only even when writeScope is explicit', async () => {
  const submits = [];
  const queue = {
    submit(raw) {
      submits.push(raw);
      return {
        name: 'rvw-1',
        reused: false,
        resultPromise: Promise.resolve({
          output: [{ type: 'text', text: 'review complete' }],
          stopReason: 'completed',
        }),
      };
    },
    dispose() {},
  };
  const h = makeHarness(() => {
    throw new Error('reviewer tasks must not start a worker');
  }, { reviewerQueue: queue });

  const started = await h.delegate({
    tasks: [
      {
        description: 'reviewer without scope',
        prompt: 'review no scope',
        reviewer: { key: 'mod', domain: 'security', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
      },
      {
        description: 'reviewer with scope',
        prompt: 'review with scope',
        writeScope: ['src/review-notes'],
        reviewer: { key: 'mod', domain: 'security', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
      },
    ],
  });

  assert.equal(started.started.length, 2);
  assert.equal(submits.length, 2);
  assert.equal(
    submits[0].prompt,
    'review no scope\n\n只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED',
  );
  assert.equal(
    submits[1].prompt,
    'review with scope\n\n只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED',
  );
});

test('reviewer tasks reject self-review, resultSchema and queue submission errors', async () => {
  const selfHarness = makeHarness(() => activation('child'));
  const selfResult = await selfHarness.delegate({
    tasks: [{
      description: 'self review',
      prompt: 'p',
      reviewer: {
        key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd', implementer: 'self',
      },
    }],
  });
  assert.equal(selfResult.rejected.length, 1);
  assert.equal(selfResult.rejected[0].error.code, 'SELF_REVIEW_FORBIDDEN');

  const schemaHarness = makeHarness(() => activation('child'), {
    reviewerQueue: { submit() { throw new Error('must not submit'); }, dispose() {} },
  });
  const schemaResult = await schemaHarness.delegate({
    tasks: [{
      description: 'schema review',
      prompt: 'p',
      resultSchema: { type: 'object' },
      reviewer: { key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
    }],
  });
  assert.equal(schemaResult.rejected[0].error.code, 'REVIEWER_RESULT_SCHEMA_UNSUPPORTED');

  const thrown = Object.assign(new Error('no lifecycle stream to continue'), {
    code: 'REVIEW_CONTINUATION_UNAVAILABLE',
  });
  const errorHarness = makeHarness(() => activation('child'), {
    reviewerQueue: { submit() { throw thrown; }, dispose() {} },
  });
  const errorResult = await errorHarness.delegate({
    tasks: [{
      description: 'unavailable review',
      prompt: 'p',
      reviewer: { key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
    }],
  });
  assert.equal(errorResult.rejected[0].error.code, 'REVIEW_CONTINUATION_UNAVAILABLE');
  assert.equal(errorHarness.handle.diagnostics().reviewers.rejected, 1);
});

test('wait_children collects a reviewer result resolved after a timeout', async () => {
  const gate = deferred();
  const queue = {
    submit() {
      return { name: 'rvw-wait', reused: false, resultPromise: gate.promise };
    },
    dispose() {},
  };
  const h = makeHarness(() => activation('child'), { reviewerQueue: queue });
  const started = await h.delegate({
    tasks: [{
      description: 'slow review',
      prompt: 'p',
      reviewer: { key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
    }],
  });

  const first = await h.wait({ batchId: started.batchId, timeoutMs: 5 });
  assert.equal(first.status, 'timeout');
  assert.equal(first.tasks[0].pending, true);
  assert.deepEqual(first.tasks[0].reviewer, { key: 'k', domain: 'd', reused: false });

  gate.resolve({ output: [{ type: 'text', text: 'late review' }], stopReason: 'completed' });
  const second = await h.wait({ batchId: started.batchId, timeoutMs: 1000 });
  assert.equal(second.status, 'completed');
  assert.equal(second.tasks[0].outputFallback, 'late review');
  assert.equal(second.tasks[0].structured, undefined);
});

// ---------------------------------------------------------------------------
// Disposal ordering and bookkeeping
// ---------------------------------------------------------------------------

test('dispose stops reviewer waits first, then activations, then worktree state', async () => {
  const events = [];
  const baseCommit = 'd'.repeat(40);
  const manager = {
    createBatch(request) {
      return {
        status: 'created',
        baseCommit,
        results: request.tasks.map((task, index) => ({
          index,
          name: task.name,
          status: 'created',
          path: `/repo/.agents/worktrees/${task.name}`,
          branch: task.name,
          baseCommit,
        })),
      };
    },
    dispose() {
      events.push('worktree');
    },
  };
  const queue = {
    submit() {
      return { name: 'rvw-1', reused: false, resultPromise: new Promise(() => {}) };
    },
    dispose() {
      events.push('queue');
    },
  };
  const h = makeHarness(spec => ({
    name: spec.name,
    childId: 'c',
    result: new Promise(() => {}),
    dispose: async () => {
      events.push('activation');
    },
  }), { worktreeManager: manager, reviewerQueue: queue, events });

  await h.delegate({
    isolation: 'worktree',
    tasks: [
      { description: 'worker a', prompt: 'a', name: 'work-a', writeScope: ['src/a'], acceptance: 'a' },
      { description: 'worker b', prompt: 'b', name: 'work-b', writeScope: ['src/b'], acceptance: 'b' },
    ],
  });
  await h.delegate({
    tasks: [{
      description: 'reviewer',
      prompt: 'p',
      reviewer: { key: 'k', domain: 'd', goal: 'g', scope: 's', acceptance: 'a', diff: 'd' },
    }],
  });

  const diag = h.handle.diagnostics();
  assert.equal(diag.worktrees.batches, 1);
  assert.equal(diag.worktrees.created, 2);
  assert.equal(diag.reviewers.submitted, 1);
  assert.equal(diag.reviewers.reused, 0);
  assert.ok(!JSON.stringify(diag).includes('prompt'));
  assert.ok(!JSON.stringify(diag).includes('token'));

  const report = h.handle.dispose();
  assert.equal(report.disposed, true);
  assert.equal(report.worktreeManagers, 1);
  assert.deepEqual(events, ['queue', 'activation', 'activation', 'worktree']);
});
