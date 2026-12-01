/**
 * Internal continuable reviewer queue (REFACTOR-PLAN P2).
 *
 * This module deliberately registers no model-facing tool. It is a routing
 * helper for the existing delegation worker:
 *
 * - The first review for one `key` + `domain` reviewer identity starts a
 *   caller-delivered subagent through the already-installed
 *   `subagents.startActivation` wrapper (route lock preserved).
 * - The next small, low/medium-risk review of the same identity delivers one
 *   self-contained message through `subagents.sendMessage` to the same
 *   durable Session.
 * - `fresh`, a different domain, a high-risk review or caller-detected drift
 *   (also expressed as `fresh`) starts an independent reviewer instead of
 *   reusing the session.
 * - The implementing agent can never be the reviewer for its own change: a
 *   matching `implementer` is rejected.
 *
 * Result semantics
 * ----------------
 * `startActivation` exposes one `result` promise per residency epoch.
 * `sendMessage` returns only the accepted `messageId`; rc.5 exposes no
 * per-message result promise. The reliable continuation path is therefore the
 * contained `subagent/start` / `subagent/end` lifecycle edges, correlated by
 * durable child id and, when observed, `runId`. The queue serializes reviews
 * per reviewer so exactly one lifecycle waiter exists for one child at a
 * time, and a cold-resumed epoch always publishes its start/end pair. A
 * continuation whose result cannot be observed is rejected before anything is
 * sent (`REVIEW_CONTINUATION_UNAVAILABLE`); it is never downgraded to
 * prompt-only reuse.
 *
 * The lifecycle edge carries `lastAssistantMessage` and `stopReason` but not a
 * structured value, so a reused review's result is
 * `{ output, stopReason }`-shaped. The first review can additionally carry
 * `structured` from `activation.result`.
 *
 * @module src/reviewers.js
 */

/** Default per-review wait deadline; mirrors the native waiting convention. */
export const DEFAULT_REVIEW_TIMEOUT_MS = 600_000;

/** Accepted risk levels. Only `low` and `medium` may reuse a reviewer. */
export const REVIEW_RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);

/** Fields every continuation message must carry: goal, scope, acceptance, diff. */
export const REVIEW_CONTRACT_FIELDS = Object.freeze(['goal', 'scope', 'acceptance', 'diff']);

/** Same child-name rule the subagent service enforces for cataloged children. */
const TASK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_NAME_LENGTH = 32;
const NAME_PREFIX = 'rvw';
const MAX_KEY_CHARS = 160;

/**
 * Error with a stable machine-readable `code`. Operational failures reject the
 * `resultPromise`; contract/programming errors throw from `submit` itself.
 */
export class ReviewerQueueError extends Error {
  /**
   * @param {string} message - Human-readable reason.
   * @param {string} code - Stable machine-readable code.
   * @param {{ cause?: unknown }} [options] - Optional cause.
   */
  constructor(message, code, options = {}) {
    super(message, options);
    this.name = 'ReviewerQueueError';
    this.code = code;
  }
}

/**
 * Create one reviewer queue bound to a scope and its (already route-locked)
 * subagents service. Nothing is started until `submit` is called.
 *
 * @param {object} scope - Agent scope with at least `subagents` (or pass it in
 *   `deps`). `agent`, `config.provider`, `events` and `on` are optional
 *   fallbacks.
 * @param {object} [deps] - Optional explicit dependencies.
 * @param {object} [deps.subagents] - `{ startActivation, sendMessage }`.
 * @param {object} [deps.agent] - Exact live caller Agent used as parent/sender.
 * @param {string | (() => string)} [deps.provider] - Registered subagent
 *   backend name for the first activation.
 * @param {object} [deps.events] - Event source with `on(name, handler)` for
 *   `subagent/start` and `subagent/end`.
 * @param {(event: string, handler: Function) => (Function | { dispose?: Function } | undefined)} [deps.subscribe] -
 *   Explicit subscription seam (wins over `deps.events` / `scope.on`).
 * @param {number} [deps.timeoutMs] - Default per-review wait deadline.
 * @returns {{ submit: Function, diagnostics: Function, dispose: Function }} Queue handle.
 */
export function createReviewerQueue(scope, deps = {}) {
  const resolvedScope = scope !== null && typeof scope === 'object' ? scope : {};
  const resolvedDeps = deps !== null && typeof deps === 'object' ? deps : {};
  const subagents = resolvedDeps.subagents ?? resolvedScope.subagents;

  if (subagents === null || typeof subagents !== 'object'
    || typeof subagents.startActivation !== 'function') {
    throw new TypeError(
      'createReviewerQueue: a subagents service with startActivation() is required '
      + '(deps.subagents or scope.subagents)',
    );
  }

  const defaultTimeoutMs = normalizeTimeout(
    resolvedDeps.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    'deps.timeoutMs',
  );
  const subscribe = resolveSubscribe(resolvedScope, resolvedDeps);
  // rc.5 requires an AbortSignal on both activation startup and message
  // delivery; callers of this internal queue may not have one at hand.
  const fallbackSignal = new AbortController().signal;

  /** @type {Map<string, object>} Reusable reviewer per `key\0domain`. */
  const reviewers = new Map();
  /** @type {Map<string, object>} Exactly one lifecycle waiter per child id. */
  const pending = new Map();
  /** @type {Set<object>} Every unsettled waiter, for `dispose`. */
  const waiters = new Set();
  /** @type {Set<object>} Activations this queue started and still owns. */
  const activations = new Set();
  /** @type {Array<() => void>} */
  const listenerStops = [];
  /** @type {Set<string>} */
  const usedNames = new Set(['lead']);
  const counts = { created: 0, submissions: 0, reused: 0 };
  let nameSequence = 0;
  let disposed = false;
  let lifecycleReady = false;

  const onStart = (info) => {
    if (disposed) return;
    try {
      const childId = idOf(info);
      if (childId === undefined) return;
      const waiter = pending.get(childId);
      if (waiter === undefined || waiter.settled) return;
      if (waiter.runId === null && typeof info?.runId === 'string' && info.runId !== '') {
        waiter.runId = info.runId;
      }
    } catch {
      // A malformed lifecycle event must never break the queue.
    }
  };

  const onEnd = (info) => {
    if (disposed) return;
    try {
      const childId = idOf(info);
      if (childId === undefined) return;
      const waiter = pending.get(childId);
      if (waiter === undefined || waiter.settled) return;
      const runId = typeof info?.runId === 'string' && info.runId !== '' ? info.runId : undefined;
      // When a start edge was observed, an end edge from another epoch of the
      // same child id is not this review's result.
      if (waiter.runId !== null && runId !== undefined && runId !== waiter.runId) return;
      const stopReason = typeof info?.stopReason === 'string' && info.stopReason !== ''
        ? info.stopReason
        : 'error';
      const output = Array.isArray(info?.lastAssistantMessage) ? info.lastAssistantMessage : [];
      waiter.settle({ output, stopReason });
    } catch {
      // Listener containment is also provided by the Host emitter, but fake
      // event sources in tests must not be able to break a pending review.
    }
  };

  if (typeof subscribe === 'function') {
    for (const [event, handler] of [['subagent/start', onStart], ['subagent/end', onEnd]]) {
      try {
        const registration = subscribe(event, handler);
        const stop = toStop(registration);
        // Cordis 4.1.0 `ctx.on` returns a disposer (`true` only when a custom
        // internal listener handled it). A subscription that yields no stop
        // handle is not evidence that events are observable on this context,
        // so continuation stays unavailable until a real registration lands.
        if (stop === null) continue;
        listenerStops.push(stop);
        if (event === 'subagent/end') lifecycleReady = true;
      } catch {
        // Without an observable end edge continuation is rejected at submit;
        // the first review can still start.
      }
    }
  }

  /**
   * Route one review to a new or continuing reviewer session.
   *
   * Throws synchronously for invalid input, an incomplete continuation
   * contract, an unobservable continuation, or self-review. Operational
   * failures reject the returned `resultPromise`.
   *
   * @param {object} raw - Submission.
   * @param {string} raw.key - Logical review key (for example one module).
   * @param {string} raw.domain - Review domain (for example `security`).
   * @param {string} raw.description - Short display label.
   * @param {string} raw.prompt - The review request itself.
   * @param {'low'|'medium'|'high'} [raw.risk] - Defaults to `low`; `high` reopens.
   * @param {boolean} [raw.fresh] - Force an independent session.
   * @param {string} [raw.goal] - Current goal; required to continue.
   * @param {string} [raw.scope] - Current scope; required to continue.
   * @param {string} [raw.acceptance] - Acceptance criteria; required to continue.
   * @param {string} [raw.diff] - Diff under review; required to continue.
   * @param {string} [raw.implementer] - Implementing agent name/id; must not
   *   equal the selected reviewer.
   * @param {number} [raw.timeoutMs] - Per-review deadline override.
   * @param {AbortSignal} [raw.signal] - Caller cancellation.
   * @returns {{ name: string, resultPromise: Promise<object>, reused: boolean }} Submission handle.
   */
  function submit(raw) {
    if (disposed) throw disposedError();
    const task = validateSubmission(raw, defaultTimeoutMs);
    const identity = `${task.key}\u0000${task.domain}`;
    const current = reviewers.get(identity);
    const forceNew = task.fresh === true || task.risk === 'high' || current === undefined;

    if (!forceNew) {
      assertContinuationContract(task);
      if (!lifecycleReady) {
        throw new ReviewerQueueError(
          'continuation is unavailable: subagent/start and subagent/end are not observable, '
          + 'so one send_message result cannot be correlated; start an independent reviewer instead',
          'REVIEW_CONTINUATION_UNAVAILABLE',
        );
      }
      if (typeof subagents.sendMessage !== 'function') {
        throw new ReviewerQueueError(
          'continuation is unavailable: the subagents service has no sendMessage()',
          'REVIEW_CONTINUATION_UNAVAILABLE',
        );
      }
      assertNotSelfReview(task, current.name, current.childId);

      counts.submissions += 1;
      counts.reused += 1;
      current.reuses += 1;
      const resultPromise = enqueue(current, () => performReuse(current, task));
      return { name: current.name, reused: true, resultPromise };
    }

    const name = allocateName(task.key, task.domain);
    assertNotSelfReview(task, name, undefined);
    const reusable = current === undefined && task.fresh !== true && task.risk !== 'high';
    const entry = {
      identity,
      key: task.key,
      domain: task.domain,
      name,
      childId: undefined,
      reusable,
      reuses: 0,
      tail: Promise.resolve(),
    };
    if (reusable) reviewers.set(identity, entry);
    counts.created += 1;
    counts.submissions += 1;

    const resultPromise = enqueue(entry, () => performFirst(entry, task));
    return { name, reused: false, resultPromise };
  }

  /**
   * Start the first review of a reviewer identity through the wrapped
   * `startActivation` with caller delivery and wait for its epoch result.
   *
   * @param {object} entry - Reviewer record.
   * @param {object} task - Validated submission.
   * @returns {Promise<{ output: object[], stopReason: string, structured?: unknown }>} Result.
   */
  async function performFirst(entry, task) {
    if (disposed) throw disposedError();
    abortIfRequested(task.signal);
    const agent = resolveAgent(resolvedScope, resolvedDeps);
    const provider = resolveProvider(resolvedScope, resolvedDeps);

    let activation;
    try {
      activation = await subagents.startActivation({
        provider,
        label: task.description,
        name: entry.name,
        prompt: messageBlocks(task),
        parent: agent,
        signal: task.signal ?? fallbackSignal,
        delivery: 'caller',
      });
    } catch (error) {
      dropReviewer(entry, true);
      throw startFailure(error, task.signal);
    }

    if (disposed) {
      dropReviewer(entry, true);
      releaseActivation(activation);
      throw disposedError();
    }
    const childId = typeof activation?.childId === 'string' && activation.childId !== ''
      ? activation.childId
      : undefined;
    if (childId === undefined || !isThenable(activation?.result)) {
      // Never orphan a receipt we cannot use: close it and observe its result.
      dropReviewer(entry, true);
      releaseActivation(activation);
      throw new ReviewerQueueError(
        'startActivation returned an unusable activation (missing childId or result)',
        'REVIEW_ACTIVATION_INVALID',
      );
    }
    entry.childId = childId;
    activations.add(activation);

    // The first review resolves from activation.result so `structured` is
    // preserved; it is deliberately not registered for lifecycle delivery.
    const waiter = beginWait(task);
    Promise.resolve(activation.result).then(
      (value) => {
        activations.delete(activation);
        try {
          waiter.settle(normalizeResult(value));
        } catch (error) {
          // A malformed SubagentResult means this session cannot be trusted
          // for silent reuse; the next review starts a clean reviewer.
          dropReviewer(entry, true);
          waiter.fail(error);
        }
      },
      (error) => {
        activations.delete(activation);
        // The epoch result rejected. Do not silently continue a session whose
        // first result could not be produced; a later review starts fresh.
        dropReviewer(entry, true);
        waiter.fail(resultFailure(error));
      },
    );
    try {
      return await waiter.promise;
    } catch (error) {
      // A timed-out or aborted wait leaves this epoch running. Its late end
      // edge is unusable for correlation, so this identity must reopen.
      dropReviewer(entry, true);
      throw error;
    }
  }

  /**
   * Deliver one complete review message to the resident/cold-resumed reviewer
   * session and resolve from the correlated `subagent/end` lifecycle edge.
   *
   * @param {object} entry - Reusable reviewer record.
   * @param {object} task - Validated submission.
   * @returns {Promise<{ output: object[], stopReason: string }>} Result.
   */
  async function performReuse(entry, task) {
    if (disposed) throw disposedError();
    abortIfRequested(task.signal);
    if (entry.childId === undefined) {
      throw new ReviewerQueueError(
        'the reviewer has no durable child session to continue',
        'REVIEWER_SESSION_MISSING',
      );
    }
    const agent = resolveAgent(resolvedScope, resolvedDeps);
    const waiter = beginWait(task, entry.childId);

    try {
      const messageId = await subagents.sendMessage(agent, entry.childId, messageBlocks(task), {
        signal: task.signal ?? fallbackSignal,
      });
      if (typeof messageId !== 'string' || messageId === '') {
        throw new ReviewerQueueError(
          'sendMessage returned no accepted messageId',
          'REVIEW_SEND_INVALID',
        );
      }
    } catch (error) {
      waiter.fail(sendFailure(error, task.signal));
    }
    try {
      return await waiter.promise;
    } catch (error) {
      // Any failed wait (timeout, abort, rejected delivery) means this child /
      // epoch can no longer be trusted for silent reuse. Reopen next time so a
      // stale `subagent/end` from the abandoned epoch can never settle a newer
      // review: the newer review has its own child id and waiter.
      dropReviewer(entry, true);
      throw error;
    }
  }

  /**
   * Serialize reviews per reviewer so one child id has at most one pending
   * lifecycle waiter, and a cold resume starts strictly after the previous
   * epoch ended.
   *
   * @param {object} entry - Reviewer record owning the chain.
   * @param {() => Promise<object>} operation - Review work.
   * @returns {Promise<object>} This review's result.
   */
  function enqueue(entry, operation) {
    const run = entry.tail.then(async () => {
      if (disposed) throw disposedError();
      return operation();
    });
    entry.tail = run.then(() => undefined, () => undefined);
    // Callers receive this rejection; mark it handled so a caller that only
    // stores the promise cannot crash the process with an unhandled rejection.
    void run.catch(() => undefined);
    return run;
  }

  /**
   * Register one wait with timeout and caller-abort handling.
   *
   * @param {object} task - Validated submission.
   * @param {string} [childId] - Durable child for lifecycle correlation.
   * @returns {object} Waiter with `promise`, `settle`, `fail`, `runId`, `settled`.
   */
  function beginWait(task, childId) {
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const waiter = {
      childId: childId ?? null,
      runId: null,
      settled: false,
      timer: null,
      onAbort: null,
      promise,
      settle(value) {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        resolvePromise(value);
      },
      fail(error) {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        rejectPromise(error);
      },
      cancel(error) {
        waiter.fail(error);
      },
    };

    const signal = task.signal;
    const cleanup = () => {
      if (waiter.timer !== null) {
        clearTimeout(waiter.timer);
        waiter.timer = null;
      }
      if (waiter.onAbort !== null && typeof signal?.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', waiter.onAbort);
        } catch {
          // Best-effort cleanup on a foreign signal implementation.
        }
      }
      waiters.delete(waiter);
      if (waiter.childId !== null && pending.get(waiter.childId) === waiter) {
        pending.delete(waiter.childId);
      }
    };

    waiters.add(waiter);
    if (childId !== undefined) pending.set(childId, waiter);

    waiter.timer = setTimeout(() => {
      waiter.fail(new ReviewerQueueError(
        `review wait timed out after ${task.timeoutMs}ms`,
        'REVIEW_TIMEOUT',
      ));
    }, task.timeoutMs);
    if (typeof waiter.timer?.unref === 'function') waiter.timer.unref();

    if (isAbortSignal(signal)) {
      waiter.onAbort = () => waiter.fail(abortFailure(signal));
      if (signal.aborted) waiter.fail(abortFailure(signal));
      else signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    return waiter;
  }

  /**
   * Drop a reviewer record after its first start failed, so the next review
   * starts a clean session instead of reusing a nameless record.
   *
   * @param {object} entry - Reviewer record.
   */
  function dropReviewer(entry, force = false) {
    if (reviewers.get(entry.identity) !== entry) return;
    if (force || entry.childId === undefined) {
      reviewers.delete(entry.identity);
    }
  }

  /**
   * Release one activation this queue started without letting its result
   * escape as an unhandled rejection.
   *
   * rc.5 receipts expose `dispose: () => manager.dispose(activation)`, whose
   * `finishDisposal(activation, true)` cancels the child (`agent.cancel({
   * kind: 'parent' })`) and disposes its handle. Disposing therefore interrupts
   * an in-flight epoch: this is plugin-unload semantics, unlike a review
   * timeout or caller abort, which only abandons the wait.
   *
   * @param {unknown} activation - Start receipt, possibly malformed.
   */
  function releaseActivation(activation) {
    if (activation === null || typeof activation !== 'object') return;
    try {
      if (isThenable(activation.result)) {
        void Promise.resolve(activation.result).catch(() => undefined);
      }
    } catch {
      // A hostile `result` getter must not break teardown.
    }
    if (typeof activation.dispose !== 'function') return;
    try {
      const closing = activation.dispose();
      if (isThenable(closing)) void Promise.resolve(closing).catch(() => undefined);
    } catch {
      // Disposal is best-effort; the queue is already releasing the epoch.
    }
  }

  /**
   * @param {string} key - Review key.
   * @param {string} domain - Review domain.
   * @returns {string} Unique child name safe for the subagent catalog.
   */
  function allocateName(key, domain) {
    const base = sanitizeNamePart(`${key}-${domain}`);
    for (;;) {
      nameSequence += 1;
      const suffix = nameSequence.toString(36);
      const room = MAX_NAME_LENGTH - NAME_PREFIX.length - suffix.length - 2;
      const stem = base.slice(0, Math.max(0, room));
      let candidate = stem === '' ? `${NAME_PREFIX}-${suffix}` : `${NAME_PREFIX}-${stem}-${suffix}`;
      if (candidate.length > MAX_NAME_LENGTH) candidate = `${NAME_PREFIX}-${suffix}`;
      if (!TASK_NAME_PATTERN.test(candidate) || usedNames.has(candidate)) continue;
      usedNames.add(candidate);
      return candidate;
    }
  }

  /**
   * @returns {object} Counts only: key, domain and reuse counts, no prompts,
   *   names or token figures.
   */
  function diagnostics() {
    const rows = [];
    for (const entry of reviewers.values()) {
      rows.push({ key: entry.key, domain: entry.domain, reuses: entry.reuses });
    }
    return {
      reviewers: rows,
      totals: { reviewers: reviewers.size, reuses: counts.reused },
      disposed,
    };
  }

  /**
   * Stop observing, reject in-flight waits and release every activation this
   * queue still owns. The subagent service's receipt disposal is an interrupt:
   * it cancels the child (`finishDisposal(activation, true)`) and closes the
   * residency epoch, so queue disposal follows plugin-unload semantics. The
   * timeout/abort path is different: it only abandons the caller's wait and
   * leaves the child running.
   *
   * Continuation epochs started through `sendMessage` expose no activation
   * receipt. For a review that is actually in flight, the public
   * `subagents.interrupt(childId, { kind: 'ancestor', agent })` seam cancels
   * its current turn (rc.5 manager interrupt); idle parked reviewers are left
   * manager-owned. The first-start epoch is released through its receipt, so
   * its child is never interrupted twice.
   *
   * @returns {{ disposed: boolean, reason?: string, reviewers?: number, released?: number, interrupted?: number }} Disposal report.
   */
  function dispose() {
    if (disposed) return { disposed: false, reason: 'already-disposed' };
    disposed = true;
    const reviewerCount = reviewers.size;
    const inFlightChildren = new Set();
    for (const waiter of waiters) {
      if (waiter.childId !== null) inFlightChildren.add(waiter.childId);
    }
    for (const waiter of [...waiters]) waiter.cancel(disposedError());
    waiters.clear();
    pending.clear();
    for (const stop of listenerStops.splice(0)) {
      try {
        stop();
      } catch {
        // Listener teardown is best-effort and idempotent.
      }
    }
    const owned = [...activations];
    const ownedChildren = new Set(owned.map((activation) => activation?.childId));
    activations.clear();
    reviewers.clear();
    for (const activation of owned) releaseActivation(activation);
    let interrupted = 0;
    if (inFlightChildren.size > 0) {
      let ancestor;
      try {
        ancestor = resolveAgent(resolvedScope, resolvedDeps);
      } catch {
        ancestor = undefined;
      }
      if (ancestor !== undefined && typeof subagents.interrupt === 'function') {
        for (const childId of inFlightChildren) {
          if (ownedChildren.has(childId)) continue;
          try {
            subagents.interrupt(childId, { kind: 'ancestor', agent: ancestor });
            interrupted += 1;
          } catch {
            // No public authority over this live child; leave it manager-owned.
          }
        }
      }
    }
    return {
      disposed: true,
      reviewers: reviewerCount,
      released: owned.length,
      interrupted,
    };
  }

  return { submit, diagnostics, dispose };
}

/**
 * @param {unknown} raw - Raw submission.
 * @param {number} defaultTimeoutMs - Queue default deadline.
 * @returns {object} Validated submission.
 */
function validateSubmission(raw, defaultTimeoutMs) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReviewerQueueError('review submission must be an object', 'REVIEW_INPUT_INVALID');
  }
  const key = requireString(raw.key, 'key');
  const domain = requireString(raw.domain, 'domain');
  const description = requireString(raw.description, 'description');
  const prompt = requireString(raw.prompt, 'prompt');
  const risk = raw.risk === undefined ? 'low' : raw.risk;
  if (!REVIEW_RISK_LEVELS.includes(risk)) {
    throw new ReviewerQueueError(
      `submit.risk must be one of ${REVIEW_RISK_LEVELS.join(', ')}`,
      'REVIEW_INPUT_INVALID',
    );
  }
  if (key.length > MAX_KEY_CHARS) {
    throw new ReviewerQueueError(
      `submit.key must be at most ${MAX_KEY_CHARS} characters`,
      'REVIEW_INPUT_INVALID',
    );
  }
  const implementer = optionalString(raw.implementer, 'implementer');
  const timeoutMs = raw.timeoutMs === undefined
    ? defaultTimeoutMs
    : normalizeTimeout(raw.timeoutMs, 'submit.timeoutMs');
  if (raw.signal !== undefined && raw.signal !== null && !isAbortSignal(raw.signal)) {
    throw new ReviewerQueueError(
      'submit.signal must be an AbortSignal',
      'REVIEW_INPUT_INVALID',
    );
  }

  /** @type {Record<string, string | undefined>} */
  const contract = {};
  for (const field of REVIEW_CONTRACT_FIELDS) {
    contract[field] = raw[field] === undefined ? undefined : requireString(raw[field], field);
  }

  return {
    key,
    domain,
    description,
    prompt,
    risk,
    fresh: raw.fresh === true,
    implementer,
    timeoutMs,
    signal: raw.signal ?? undefined,
    ...contract,
  };
}

/**
 * A continuation must restate the current contract; "continue" alone is not a
 * message this queue will send.
 *
 * @param {object} task - Validated submission.
 */
function assertContinuationContract(task) {
  const missing = REVIEW_CONTRACT_FIELDS.filter((field) => task[field] === undefined);
  if (missing.length > 0) {
    throw new ReviewerQueueError(
      `continuation requires the current contract (${missing.join(', ')}); `
      + 'a continuation may not be just "continue"',
      'REVIEW_CONTRACT_INCOMPLETE',
    );
  }
}

/**
 * @param {object} task - Validated submission.
 * @param {string} reviewerName - Selected reviewer name.
 * @param {string | undefined} reviewerChildId - Selected reviewer session id.
 */
function assertNotSelfReview(task, reviewerName, reviewerChildId) {
  if (task.implementer === undefined) return;
  if (task.implementer === reviewerName
    || (reviewerChildId !== undefined && task.implementer === reviewerChildId)) {
    throw new ReviewerQueueError(
      `implementer "${task.implementer}" cannot review its own change`,
      'SELF_REVIEW_FORBIDDEN',
    );
  }
}

/**
 * Compose the full review context sent on every start and continuation.
 *
 * @param {object} task - Validated submission.
 * @returns {Array<{ type: 'text', text: string }>} Model content blocks.
 */
function messageBlocks(task) {
  const lines = [
    'Reviewer task',
    `Key: ${task.key}`,
    `Domain: ${task.domain}`,
    `Risk: ${task.risk}`,
    '',
    'Current goal:',
    task.goal ?? '(see the request below)',
    '',
    'Scope:',
    task.scope ?? '(see the request below)',
    '',
    'Acceptance criteria:',
    task.acceptance ?? '(see the request below)',
    '',
    'Diff under review:',
    task.diff ?? '(see the request below)',
    '',
    'Request:',
    task.prompt,
  ];
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * @param {unknown} value - `activation.result` value.
 * @returns {{ output: object[], stopReason: string, structured?: unknown }} Normalized result.
 */
function normalizeResult(value) {
  if (value === null || typeof value !== 'object') {
    throw new ReviewerQueueError(
      'activation.result did not resolve to a SubagentResult',
      'REVIEW_RESULT_INVALID',
    );
  }
  const result = {
    output: Array.isArray(value.output) ? value.output : [],
    stopReason: typeof value.stopReason === 'string' && value.stopReason !== ''
      ? value.stopReason
      : 'error',
  };
  if (value.structured !== undefined) result.structured = value.structured;
  if (typeof value.diagnostic === 'string' && value.diagnostic !== '') {
    result.diagnostic = value.diagnostic;
  }
  return result;
}

/**
 * @param {unknown} error - Rejected activation result.
 * @returns {ReviewerQueueError} Stable operational failure.
 */
function resultFailure(error) {
  if (error instanceof ReviewerQueueError) return error;
  return new ReviewerQueueError(
    errorMessage(error) || 'the reviewer result rejected',
    'REVIEW_RESULT_FAILED',
    { cause: error },
  );
}

/**
 * @param {unknown} error - `startActivation` failure.
 * @param {AbortSignal | undefined} signal - Caller signal.
 * @returns {Error} Failure preserving a caller abort as an abort.
 */
function startFailure(error, signal) {
  if (signal?.aborted === true || isAbortError(error)) {
    return abortFailure(signal, error);
  }
  if (error instanceof ReviewerQueueError) return error;
  const failure = new ReviewerQueueError(
    errorMessage(error) || 'the reviewer activation failed to start',
    errorCodeOf(error) ?? 'REVIEW_START_FAILED',
    { cause: error },
  );
  return failure;
}

/**
 * @param {unknown} error - `sendMessage` failure.
 * @param {AbortSignal | undefined} signal - Caller signal.
 * @returns {Error} Failure preserving a caller abort as an abort.
 */
function sendFailure(error, signal) {
  if (signal?.aborted === true || isAbortError(error)) {
    return abortFailure(signal, error);
  }
  if (error instanceof ReviewerQueueError) return error;
  return new ReviewerQueueError(
    errorMessage(error) || 'the reviewer message was not accepted',
    errorCodeOf(error) ?? 'REVIEW_SEND_FAILED',
    { cause: error },
  );
}

/**
 * @param {AbortSignal | undefined} signal - Caller signal.
 * @param {unknown} [cause] - Original abort error, if any.
 * @returns {ReviewerQueueError} Abort failure.
 */
function abortFailure(signal, cause) {
  const reason = cause ?? signal?.reason;
  return new ReviewerQueueError(
    'the review was aborted by the caller',
    'REVIEW_ABORTED',
    reason === undefined ? {} : { cause: reason },
  );
}

/**
 * @returns {ReviewerQueueError} Disposal failure.
 */
function disposedError() {
  return new ReviewerQueueError('the reviewer queue has been disposed', 'REVIEWER_DISPOSED');
}

/**
 * @param {AbortSignal | undefined} signal - Caller signal.
 */
function abortIfRequested(signal) {
  if (signal?.aborted === true) throw abortFailure(signal);
}

/**
 * Resolve the exact live caller used as activation parent and message sender.
 *
 * @param {object} scope - Agent scope.
 * @param {object} deps - Explicit dependencies.
 * @returns {object} Agent reference.
 */
function resolveAgent(scope, deps) {
  const agent = deps.agent ?? scope.agent;
  if (agent === null || typeof agent !== 'object') {
    throw new ReviewerQueueError(
      'reviewer queue has no exact live caller agent (deps.agent or scope.agent)',
      'REVIEW_AGENT_MISSING',
    );
  }
  return agent;
}

/**
 * Resolve the registered subagent backend name.
 *
 * @param {object} scope - Agent scope.
 * @param {object} deps - Explicit dependencies.
 * @returns {string} Provider name.
 */
function resolveProvider(scope, deps) {
  const configured = typeof deps.provider === 'function'
    ? deps.provider()
    : deps.provider ?? scope.config?.provider;
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new ReviewerQueueError(
      'reviewer queue has no subagent provider configured (deps.provider or scope.config.provider)',
      'REVIEW_PROVIDER_MISSING',
    );
  }
  return configured;
}

/**
 * Pick the lifecycle subscription seam.
 *
 * @param {object} scope - Agent scope.
 * @param {object} deps - Explicit dependencies.
 * @returns {Function | undefined} `on(event, handler)` or undefined.
 */
function resolveSubscribe(scope, deps) {
  if (typeof deps.subscribe === 'function') return deps.subscribe;
  const events = deps.events ?? scope.events;
  if (events !== null && typeof events === 'object' && typeof events.on === 'function') {
    return events.on.bind(events);
  }
  if (typeof scope.on === 'function') return scope.on.bind(scope);
  return undefined;
}

/**
 * @param {unknown} registration - Subscription return value.
 * @returns {(() => void) | null} Idempotent stop function, or null.
 */
function toStop(registration) {
  if (typeof registration === 'function') {
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      registration();
    };
  }
  if (registration !== null && typeof registration === 'object'
    && typeof registration.dispose === 'function') {
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      registration.dispose();
    };
  }
  return null;
}

/**
 * @param {unknown} info - Lifecycle payload.
 * @returns {string | undefined} Durable child id.
 */
function idOf(info) {
  if (info === null || typeof info !== 'object') return undefined;
  const id = info.id ?? info.childId ?? info.sessionId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * @param {unknown} value - Candidate timeout.
 * @param {string} label - Field label for the error.
 * @returns {number} Validated positive finite deadline.
 */
function normalizeTimeout(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ReviewerQueueError(
      `${label} must be a positive finite number of milliseconds`,
      'REVIEW_INPUT_INVALID',
    );
  }
  return value;
}

/**
 * @param {unknown} value - Candidate string.
 * @param {string} field - Field name for the error.
 * @returns {string} Trimmed non-empty string.
 */
function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ReviewerQueueError(
      `submit.${field} must be a non-empty string`,
      'REVIEW_INPUT_INVALID',
    );
  }
  return value.trim();
}

/**
 * @param {unknown} value - Optional string.
 * @param {string} field - Field name for the error.
 * @returns {string | undefined} Trimmed string or undefined.
 */
function optionalString(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ReviewerQueueError(
      `submit.${field} must be a non-empty string when provided`,
      'REVIEW_INPUT_INVALID',
    );
  }
  return value.trim();
}

/**
 * @param {string} value - Key + domain.
 * @returns {string} Lower-case alphanumeric/hyphen stem.
 */
function sanitizeNamePart(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

/**
 * @param {unknown} value - Candidate signal.
 * @returns {value is AbortSignal} Whether it behaves like an AbortSignal.
 */
function isAbortSignal(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function';
}

/**
 * @param {unknown} error - Thrown value.
 * @returns {boolean} Whether it represents cancellation.
 */
function isAbortError(error) {
  return error !== null && typeof error === 'object'
    && (error.name === 'AbortError' || error.code === 'ABORTED' || error.code === 'ABORT_ERR');
}

/**
 * @param {unknown} value - Candidate result or closing handle.
 * @returns {boolean} Whether the value is promise-like.
 */
function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

/**
 * @param {unknown} error - Failure value.
 * @returns {string | undefined} Stable provider/service code.
 */
function errorCodeOf(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code !== ''
    ? error.code
    : undefined;
}

/**
 * @param {unknown} error - Failure value.
 * @returns {string} Bounded message.
 */
function errorMessage(error) {
  if (typeof error === 'string') return error;
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') {
    return error.message;
  }
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}
