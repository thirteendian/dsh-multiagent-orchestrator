import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_REVIEW_TIMEOUT_MS,
  REVIEW_CONTRACT_FIELDS,
  ReviewerQueueError,
  createReviewerQueue,
} from '../src/reviewers.js';

/**
 * Minimal contained event bus matching the shape the queue subscribes to.
 *
 * @param {{ subscription?: 'function' | 'disposable' | 'undefined' }} [options]
 * @returns {{
 *   subscribed: string[],
 *   on: (event: string, handler: Function) => Function | { dispose: Function } | undefined,
 *   emit: (event: string, info: unknown) => void,
 *   listenerCount: (event: string) => number,
 * }}
 */
function createEventBus(options = {}) {
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map();
  const shape = options.subscription ?? 'function';
  return {
    subscribed: [],
    on(event, handler) {
      this.subscribed.push(event);
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
      const remove = () => handlers.get(event)?.delete(handler);
      if (shape === 'undefined') return undefined;
      if (shape === 'disposable') return { dispose: remove };
      return remove;
    },
    emit(event, info) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(info);
    },
    listenerCount(event) {
      return handlers.get(event)?.size ?? 0;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(times = 1) {
  let chain = Promise.resolve();
  for (let index = 0; index < times; index += 1) {
    chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return chain;
}

async function waitFor(predicate, label, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * All-mock harness: no real subagent, no real Host, real short timers only.
 *
 * @param {{ timeoutMs?: number, events?: boolean, subscription?: 'function' | 'disposable' | 'undefined' }} [options]
 */
function createHarness(options = {}) {
  const bus = createEventBus({ subscription: options.subscription });
  const starts = [];
  const sends = [];
  const interrupts = [];
  const activations = [];
  const agent = { id: 'lead-agent' };
  const provider = 'mock-provider';

  const subagents = {
    async startActivation(spec) {
      starts.push(spec);
      const result = deferred();
      const activation = {
        childId: `child-${starts.length}`,
        name: spec.name,
        result: result.promise,
        disposeCalls: 0,
        interruptCalls: 0,
        dispose() {
          activation.disposeCalls += 1;
        },
        deferred: result,
      };
      activations.push(activation);
      return activation;
    },
    async sendMessage(sender, targetId, content, sendOptions) {
      sends.push({ sender, targetId, content, options: sendOptions });
      return `msg-${sends.length}`;
    },
    interrupt(childId, authority) {
      interrupts.push({ childId, authority });
    },
  };

  const scope = { subagents, agent, config: { provider } };
  if (options.events !== false) scope.on = bus.on.bind(bus);
  const queue = createReviewerQueue(scope, { timeoutMs: options.timeoutMs ?? 500 });
  return { queue, bus, starts, sends, interrupts, activations, agent, provider, subagents, scope };
}

function submission(overrides = {}) {
  return {
    key: 'mod-a',
    domain: 'core',
    description: 'Review module A',
    prompt: 'Review the diff and report concrete findings.',
    goal: 'Ship P2 safely',
    scope: 'src/reviewers.js',
    acceptance: 'node --test test/reviewers.test.js passes',
    diff: 'diff --git a/src/reviewers.js b/src/reviewers.js',
    risk: 'low',
    ...overrides,
  };
}

test('first review starts a caller-delivered activation and returns its SubagentResult', async () => {
  const harness = createHarness();
  const handle = harness.queue.submit(submission());

  assert.equal(handle.reused, false);
  assert.match(handle.name, /^[a-z][a-z0-9-]{0,31}$/);
  assert.ok(handle.name.length <= 32);

  await waitFor(() => harness.starts.length === 1, 'activation start');
  const spec = harness.starts[0];
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.provider, 'mock-provider');
  assert.equal(spec.parent, harness.agent);
  assert.equal(spec.name, handle.name);
  assert.equal(spec.prompt.length, 1);
  assert.equal(spec.prompt[0].type, 'text');
  for (const value of ['Ship P2 safely', 'src/reviewers.js', 'node --test test/reviewers.test.js passes', 'diff --git']) {
    assert.ok(spec.prompt[0].text.includes(value), `first prompt missing ${value}`);
  }

  const output = [{ type: 'text', text: 'No blocking findings.' }];
  const structured = { verdict: 'ship', findings: [] };
  harness.activations[0].deferred.resolve({ output, structured, stopReason: 'completed' });
  assert.deepEqual(await handle.resultPromise, { output, stopReason: 'completed', structured });

  harness.queue.dispose();
  assert.equal(harness.interrupts.length, 0, 'settled reviewers must not be interrupted on dispose');
});

test('same-key/domain low/medium review reuses the session through sendMessage and a correlated end edge', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [{ type: 'text', text: 'first pass' }], stopReason: 'completed' });
  await first.resultPromise;

  const second = harness.queue.submit(submission({
    risk: 'medium',
    goal: 'Goal two: validate the new continuation path',
    scope: 'Scope two: src/reviewers.js only',
    acceptance: 'Accept two: lifecycle correlation works',
    diff: 'Diff two: +createReviewerQueue',
    prompt: 'Check the added timeout handling.',
  }));

  assert.equal(second.reused, true);
  assert.equal(second.name, first.name);

  await waitFor(() => harness.sends.length === 1, 'continuation send');
  assert.equal(harness.starts.length, 1, 'reuse must not start a new activation');
  const sent = harness.sends[0];
  assert.equal(sent.sender, harness.agent);
  assert.equal(sent.targetId, harness.activations[0].childId);
  assert.equal(sent.content[0].type, 'text');
  const text = sent.content[0].text;
  for (const value of [
    'Goal two: validate the new continuation path',
    'Scope two: src/reviewers.js only',
    'Accept two: lifecycle correlation works',
    'Diff two: +createReviewerQueue',
    'Check the added timeout handling.',
  ]) {
    assert.ok(text.includes(value), `continuation message missing ${value}`);
  }

  const childId = harness.activations[0].childId;
  harness.bus.emit('subagent/start', { id: childId, runId: 'run-2', local: false });
  // An end edge from another epoch of the same child must not settle this review.
  let settled = false;
  second.resultPromise.then(() => { settled = true; }, () => { settled = true; });
  harness.bus.emit('subagent/end', {
    id: childId,
    runId: 'other-run',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'wrong run' }],
  });
  await tick(3);
  assert.equal(settled, false, 'stale runId must not resolve the pending review');

  harness.bus.emit('subagent/end', {
    id: childId,
    runId: 'run-2',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'continuation is correct' }],
  });
  assert.deepEqual(await second.resultPromise, {
    output: [{ type: 'text', text: 'continuation is correct' }],
    stopReason: 'completed',
  });
  assert.equal(harness.activations[0].disposeCalls, 0);

  harness.queue.dispose();
});

test('changing domain opens an independent reviewer while the original domain stays reusable', async () => {
  const harness = createHarness();
  const coreFirst = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'core activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await coreFirst.resultPromise;

  const security = harness.queue.submit(submission({ domain: 'security', description: 'Security review' }));
  assert.equal(security.reused, false);
  assert.notEqual(security.name, coreFirst.name);
  await waitFor(() => harness.starts.length === 2, 'security activation');
  assert.equal(harness.sends.length, 0);
  harness.activations[1].deferred.resolve({ output: [], stopReason: 'completed' });
  await security.resultPromise;

  const coreAgain = harness.queue.submit(submission({ prompt: 'Follow up on the core review.' }));
  assert.equal(coreAgain.reused, true);
  assert.equal(coreAgain.name, coreFirst.name);
  await waitFor(() => harness.sends.length === 1, 'core continuation');
  assert.equal(harness.sends[0].targetId, harness.activations[0].childId);

  harness.bus.emit('subagent/start', { id: harness.activations[0].childId, runId: 'core-run-2' });
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'core-run-2',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'core follow-up done' }],
  });
  assert.equal((await coreAgain.resultPromise).stopReason, 'completed');

  assert.deepEqual(
    harness.queue.diagnostics().reviewers.map((row) => row.domain).sort(),
    ['core', 'security'],
  );
  harness.queue.dispose();
});

test('high-risk review reopens as an independent one-shot and does not replace the reusable reviewer', async () => {
  const harness = createHarness();
  const low = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'low activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await low.resultPromise;

  const high = harness.queue.submit(submission({ risk: 'high', description: 'High-risk review' }));
  assert.equal(high.reused, false);
  assert.notEqual(high.name, low.name);
  await waitFor(() => harness.starts.length === 2, 'high-risk activation');
  assert.equal(harness.activations.length, 2);
  assert.notEqual(harness.starts[1].name, harness.starts[0].name);
  harness.activations[1].deferred.resolve({ output: [], stopReason: 'completed' });
  await high.resultPromise;

  const lowAgain = harness.queue.submit(submission({ prompt: 'Back to the normal small review.' }));
  assert.equal(lowAgain.reused, true);
  assert.equal(lowAgain.name, low.name);
  await waitFor(() => harness.sends.length === 1, 'reuse after high-risk');
  lowAgain.resultPromise.catch(() => undefined);

  const diagnostics = harness.queue.diagnostics();
  assert.equal(diagnostics.reviewers.length, 1, 'one-shot high-risk reviewer is not the reusable one');
  assert.deepEqual(diagnostics.reviewers[0], { key: 'mod-a', domain: 'core', reuses: 1 });
  harness.queue.dispose();
});

test('fresh forces an independent reviewer even for the same key/domain', async () => {
  const harness = createHarness();
  const low = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'low activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await low.resultPromise;

  const fresh = harness.queue.submit(submission({ fresh: true, description: 'Fresh-eyes review' }));
  assert.equal(fresh.reused, false);
  assert.notEqual(fresh.name, low.name);
  await waitFor(() => harness.starts.length === 2, 'fresh activation');
  harness.activations[1].deferred.resolve({ output: [], stopReason: 'completed' });
  await fresh.resultPromise;

  const lowAgain = harness.queue.submit(submission({ prompt: 'Continue the original reviewer.' }));
  assert.equal(lowAgain.reused, true);
  assert.equal(lowAgain.name, low.name);
  await waitFor(() => harness.sends.length === 1, 'original continuation');
  lowAgain.resultPromise.catch(() => undefined);
  harness.queue.dispose();
});

test('continuation requires the full contract and is never reduced to "continue"', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  for (const field of REVIEW_CONTRACT_FIELDS) {
    assert.throws(
      () => harness.queue.submit(submission({ [field]: undefined })),
      (error) => error instanceof ReviewerQueueError
        && error.code === 'REVIEW_CONTRACT_INCOMPLETE'
        && error.message.includes(field),
      `missing ${field} must be rejected`,
    );
  }
  // The same bare request is accepted only because the contract fields above
  // are restated; a continuation without them was rejected above.
  assert.equal(harness.sends.length, 0, 'rejected submissions must not send');
  const accepted = harness.queue.submit(submission({ prompt: 'continue' }));
  assert.equal(accepted.reused, true);
  await waitFor(() => harness.sends.length === 1, 'accepted continuation send');
  accepted.resultPromise.catch(() => undefined);
  harness.queue.dispose();
});

test('self-review is forbidden when the implementer is the selected reviewer', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  assert.throws(
    () => harness.queue.submit(submission({ implementer: first.name })),
    (error) => error instanceof ReviewerQueueError && error.code === 'SELF_REVIEW_FORBIDDEN',
  );
  assert.throws(
    () => harness.queue.submit(submission({ implementer: harness.activations[0].childId })),
    (error) => error instanceof ReviewerQueueError && error.code === 'SELF_REVIEW_FORBIDDEN',
  );
  assert.equal(harness.sends.length, 0);
  harness.queue.dispose();
});

test('a timeout rejects the review, does not interrupt the child, and forces a fresh reviewer next time', async () => {
  const harness = createHarness({ timeoutMs: 500 });
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const timedOut = harness.queue.submit(submission({ timeoutMs: 20, prompt: 'This one waits forever.' }));
  await waitFor(() => harness.sends.length === 1, 'timed-out send');
  await assert.rejects(
    timedOut.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_TIMEOUT',
  );
  assert.equal(harness.activations[0].disposeCalls, 0, 'timeout must not interrupt the reviewer');
  assert.equal(harness.activations[0].interruptCalls, 0);

  // A late end edge for the abandoned epoch must be ignored without throwing.
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'late-run',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'late' }],
  });

  // The abandoned child/epoch is never reused: the next review reopens.
  const recovered = harness.queue.submit(submission({ prompt: 'Retry the review.' }));
  assert.equal(recovered.reused, false);
  assert.notEqual(recovered.name, first.name);
  await waitFor(() => harness.starts.length === 2, 'recovered activation');
  assert.equal(harness.sends.length, 1, 'the forced-fresh reviewer must not send');

  // A stale end edge cannot settle the new waiter on the old child either.
  let settled = false;
  recovered.resultPromise.then(() => { settled = true; }, () => { settled = true; });
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'late-run-2',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'stale again' }],
  });
  await tick(3);
  assert.equal(settled, false, 'a stale end after reopen must not settle the new review');

  const output = [{ type: 'text', text: 'recovered' }];
  harness.activations[1].deferred.resolve({ output, stopReason: 'completed' });
  assert.deepEqual(await recovered.resultPromise, { output, stopReason: 'completed' });
  harness.queue.dispose();
});

test('a caller abort rejects the wait, does not interrupt the reviewer, and forces a fresh reviewer next time', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const controller = new AbortController();
  const aborted = harness.queue.submit(submission({ signal: controller.signal, prompt: 'Abort this one.' }));
  await waitFor(() => harness.sends.length === 1, 'send before abort');
  controller.abort();
  await assert.rejects(
    aborted.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_ABORTED',
  );
  assert.equal(harness.activations[0].disposeCalls, 0);

  // The aborted waiter is gone; the aborted epoch must not be reused.
  const next = harness.queue.submit(submission({ prompt: 'Next review after abort.' }));
  assert.equal(next.reused, false);
  await waitFor(() => harness.starts.length === 2, 'fresh activation after abort');
  assert.equal(harness.sends.length, 1, 'a forced-fresh reviewer must not send');

  let settled = false;
  next.resultPromise.then(() => { settled = true; }, () => { settled = true; });
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'late-after-abort',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'late after abort' }],
  });
  await tick(3);
  assert.equal(settled, false, 'a stale end after abort must not settle the fresh review');

  harness.activations[1].deferred.resolve({ output: [], stopReason: 'completed' });
  assert.equal((await next.resultPromise).stopReason, 'completed');
  harness.queue.dispose();
});

test('activation rejection and send failure reject with stable codes and abandon the epoch', async () => {
  const harness = createHarness();
  const failing = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'failing activation');
  harness.activations[0].deferred.reject(new Error('activation exploded'));
  await assert.rejects(
    failing.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_RESULT_FAILED',
  );

  // A failed first start is dropped, so the identity can be started again.
  const secondTry = harness.queue.submit(submission({ prompt: 'Start again after failure.' }));
  assert.equal(secondTry.reused, false);
  await waitFor(() => harness.starts.length === 2, 'second start');
  harness.activations[1].deferred.resolve({ output: [], stopReason: 'completed' });
  await secondTry.resultPromise;

  harness.subagents.sendMessage = async () => {
    throw new Error('mailbox offline');
  };
  const sendFail = harness.queue.submit(submission({ prompt: 'This send fails.' }));
  await assert.rejects(
    sendFail.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_SEND_FAILED',
  );

  // A failed delivery leaves the old epoch untrusted, so the next review opens
  // a fresh reviewer instead of sending into the same child.
  const { sends } = harness;
  harness.subagents.sendMessage = async (sender, targetId, content, sendOptions) => {
    sends.push({ sender, targetId, content, options: sendOptions });
    return `msg-${sends.length}`;
  };
  const errorRun = harness.queue.submit(submission({ prompt: 'Report the provider error.' }));
  assert.equal(errorRun.reused, false);
  await waitFor(() => harness.starts.length === 3, 'fresh activation after send failure');
  assert.equal(harness.sends.length, 0, 'the forced-fresh reviewer must not send');
  harness.activations[2].deferred.resolve({ output: [], stopReason: 'error' });
  assert.deepEqual(await errorRun.resultPromise, { output: [], stopReason: 'error' });

  harness.queue.dispose();
});

test('malformed lifecycle events are ignored without breaking a pending review', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const pendingReview = harness.queue.submit(submission({ prompt: 'Survive malformed events.' }));
  await waitFor(() => harness.sends.length === 1, 'pending send');

  const hostile = {};
  Object.defineProperty(hostile, 'id', {
    get() {
      throw new Error('hostile getter');
    },
  });
  harness.bus.emit('subagent/start', null);
  harness.bus.emit('subagent/end', undefined);
  harness.bus.emit('subagent/end', hostile);
  harness.bus.emit('subagent/end', { id: 'someone-else', runId: 'x', stopReason: 'completed' });
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'malformed',
    stopReason: 42,
    lastAssistantMessage: 'not-an-array',
  });
  assert.deepEqual(await pendingReview.resultPromise, { output: [], stopReason: 'error' });
  harness.queue.dispose();
});

test('dispose rejects in-flight waits, removes lifecycle listeners, and releases only owned epochs', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const inFlight = harness.queue.submit(submission({ prompt: 'Pending when disposed.' }));
  await waitFor(() => harness.sends.length === 1, 'pending send');
  assert.equal(harness.bus.listenerCount('subagent/start'), 1);
  assert.equal(harness.bus.listenerCount('subagent/end'), 1);
  inFlight.resultPromise.catch(() => undefined);

  const report = harness.queue.dispose();
  assert.deepEqual(report, { disposed: true, reviewers: 1, released: 0, interrupted: 1 });
  assert.deepEqual(harness.interrupts, [{
    childId: harness.activations[0].childId,
    authority: { kind: 'ancestor', agent: harness.agent },
  }], 'the in-flight continuation epoch is interrupted once through the public seam');
  await assert.rejects(
    inFlight.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEWER_DISPOSED',
  );
  assert.equal(harness.bus.listenerCount('subagent/start'), 0);
  assert.equal(harness.bus.listenerCount('subagent/end'), 0);
  assert.equal(harness.activations[0].disposeCalls, 0, 'settled epochs are no longer owned');
  assert.equal(harness.activations[0].interruptCalls, 0);
  assert.deepEqual(harness.queue.dispose(), { disposed: false, reason: 'already-disposed' });
  assert.throws(
    () => harness.queue.submit(submission()),
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEWER_DISPOSED',
  );
});

test('dispose releases owned first-start activations, which interrupts them, and observes their results', async () => {
  const harness = createHarness();
  const pendingReview = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'in-flight activation');
  const pendingResult = pendingReview.resultPromise.catch((error) => error);

  assert.equal(harness.activations[0].disposeCalls, 0);
  const report = harness.queue.dispose();
  assert.deepEqual(report, { disposed: true, reviewers: 1, released: 1, interrupted: 0 });
  assert.equal(harness.interrupts.length, 0, 'the receipt release already interrupts the owned child');
  assert.equal(
    harness.activations[0].disposeCalls,
    1,
    'queue disposal interrupts the epoch it owns (rc.5 finishDisposal stop=true)',
  );
  assert.equal((await pendingResult).code, 'REVIEWER_DISPOSED');

  // The released activation's result is observed: rejecting it after teardown
  // must not surface as an unhandled rejection.
  harness.activations[0].deferred.reject(new Error('epoch tore down'));
  await tick(3);
});

test('continuation is rejected before sending when lifecycle edges or sendMessage are unavailable', async () => {
  const noEvents = createHarness({ events: false });
  const first = noEvents.queue.submit(submission());
  await waitFor(() => noEvents.starts.length === 1, 'first activation');
  noEvents.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;
  assert.throws(
    () => noEvents.queue.submit(submission({ prompt: 'continue' })),
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_CONTINUATION_UNAVAILABLE',
  );
  assert.equal(noEvents.sends.length, 0);
  noEvents.queue.dispose();

  const noSend = createHarness();
  noSend.subagents.sendMessage = undefined;
  const firstWithEvents = noSend.queue.submit(submission());
  await waitFor(() => noSend.starts.length === 1, 'first activation with events');
  noSend.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await firstWithEvents.resultPromise;
  assert.throws(
    () => noSend.queue.submit(submission({ prompt: 'continue' })),
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_CONTINUATION_UNAVAILABLE',
  );
  noSend.queue.dispose();
});

test('unusable activations are released and rejected instead of orphaned', async () => {
  const noResult = createHarness();
  let noResultDisposes = 0;
  noResult.subagents.startActivation = async () => ({
    childId: 'broken-child',
    result: undefined,
    dispose() {
      noResultDisposes += 1;
    },
  });
  const badResult = noResult.queue.submit(submission());
  await assert.rejects(
    badResult.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_ACTIVATION_INVALID',
  );
  assert.equal(noResultDisposes, 1, 'the unusable receipt must be released');
  noResult.queue.dispose();

  const noChild = createHarness();
  let noChildDisposes = 0;
  const late = deferred();
  noChild.subagents.startActivation = async () => ({
    childId: '',
    result: late.promise,
    dispose() {
      noChildDisposes += 1;
    },
  });
  const badChild = noChild.queue.submit(submission());
  await assert.rejects(
    badChild.resultPromise,
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_ACTIVATION_INVALID',
  );
  assert.equal(noChildDisposes, 1, 'the unusable receipt must be released');
  late.reject(new Error('late rejection at teardown'));
  await tick(3);
  noChild.queue.dispose();
});

test('a queue disposed while startActivation is pending releases the late activation', async () => {
  const harness = createHarness();
  const gate = deferred();
  const lateResult = deferred();
  let disposeCalls = 0;
  harness.subagents.startActivation = () => gate.promise;
  const review = harness.queue.submit(submission());
  const caught = review.resultPromise.catch((error) => error);
  await tick(2);

  const report = harness.queue.dispose();
  assert.equal(report.disposed, true);
  gate.resolve({
    childId: 'late-child',
    result: lateResult.promise,
    dispose() {
      disposeCalls += 1;
    },
  });

  assert.equal((await caught).code, 'REVIEWER_DISPOSED');
  assert.equal(disposeCalls, 1, 'a late activation after queue disposal must be released');
  lateResult.reject(new Error('late epoch'));
  await tick(3);
});

test('rc.5 disposer-shaped lifecycle subscriptions enable continuation and are removed on dispose', async () => {
  const harness = createHarness({ subscription: 'disposable' });
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const second = harness.queue.submit(submission({ prompt: 'Continue through a disposer subscription.' }));
  assert.equal(second.reused, true);
  await waitFor(() => harness.sends.length === 1, 'continuation send');
  harness.bus.emit('subagent/start', { id: harness.activations[0].childId, runId: 'disposer-run' });
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'disposer-run',
    stopReason: 'completed',
    lastAssistantMessage: [],
  });
  assert.equal((await second.resultPromise).stopReason, 'completed');

  harness.queue.dispose();
  assert.equal(harness.bus.listenerCount('subagent/start'), 0);
  assert.equal(harness.bus.listenerCount('subagent/end'), 0);
});

test('a subscription that yields no stop handle is treated as unobservable', async () => {
  const harness = createHarness({ subscription: 'undefined' });
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  assert.throws(
    () => harness.queue.submit(submission({ prompt: 'continue' })),
    (error) => error instanceof ReviewerQueueError && error.code === 'REVIEW_CONTINUATION_UNAVAILABLE',
  );
  assert.equal(harness.sends.length, 0);
  harness.queue.dispose();
});

test('diagnostics expose only key, domain and reuse counts', async () => {
  const harness = createHarness();
  const first = harness.queue.submit(submission());
  await waitFor(() => harness.starts.length === 1, 'first activation');
  harness.activations[0].deferred.resolve({ output: [], stopReason: 'completed' });
  await first.resultPromise;

  const reuse = harness.queue.submit(submission({ prompt: 'Count the reuse.' }));
  await waitFor(() => harness.sends.length === 1, 'reuse send');
  harness.bus.emit('subagent/end', {
    id: harness.activations[0].childId,
    runId: 'counted',
    stopReason: 'completed',
    lastAssistantMessage: [],
  });
  await reuse.resultPromise;

  const diagnostics = harness.queue.diagnostics();
  assert.deepEqual(diagnostics, {
    reviewers: [{ key: 'mod-a', domain: 'core', reuses: 1 }],
    totals: { reviewers: 1, reuses: 1 },
    disposed: false,
  });
  assert.deepEqual(Object.keys(diagnostics.reviewers[0]), ['key', 'domain', 'reuses']);
  const serialized = JSON.stringify(diagnostics);
  for (const forbidden of ['token', 'prompt', 'diff', 'child-', first.name, 'No blocking']) {
    assert.equal(serialized.includes(forbidden), false, `diagnostics leaked ${forbidden}`);
  }
  assert.equal(DEFAULT_REVIEW_TIMEOUT_MS, 600_000);
  harness.queue.dispose();
  assert.equal(harness.queue.diagnostics().disposed, true);
});
