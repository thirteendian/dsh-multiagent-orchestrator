/**
 * Batch delegation tools for the shared and worktree isolation modes.
 *
 * `delegate_many` starts/queues each task through the already route-locked
 * services: workers use `subagents.startActivation` with `delivery: 'caller'`;
 * reviewers use the continuable reviewer queue; worktree workers first get one
 * isolated checkout from the worktree manager. No completion notice is sent to
 * the parent; `wait_children` is the single result-return path.
 *
 * Scope of this wave: `shared` and `worktree` isolation, plus reviewer routing.
 * Worktree merging/deletion, automatic integration and token accounting remain
 * out of scope. Worktrees are retained for the root to integrate by commit.
 *
 * @module src/tools/delegation.js
 */

import { createReviewerQueue } from '../reviewers.js';
import { createWorktreeManager } from '../worktrees.js';

/** Model-facing names owned by this module, in registration order. */
export const DELEGATION_TOOL_NAMES = Object.freeze(['delegate_many', 'wait_children']);

/** Default `wait_children` deadline; mirrors the native waiting convention. */
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
/** Hard ceiling for one wait so a tool call cannot hang forever. */
const MAX_WAIT_TIMEOUT_MS = 3_600_000;
/** Same name rule the subagent service enforces for cataloged children. */
const TASK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Reviewer risk levels accepted by the frozen queue API. */
const REVIEW_RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);

let batchSequence = 0;

/**
 * Register the delegation tools on one agent scope.
 *
 * @param {object} scope - Root agent context. `scope.tools` and
 *   `scope.subagents` are used unless `deps` overrides them.
 * @param {object} [deps] - Optional dependencies and test seams.
 * @param {object} [deps.tools] - Tool registry (`register(definition)`).
 * @param {object} [deps.subagents] - Subagents service with `startActivation`.
 * @param {string | (() => string)} [deps.provider] - Registered subagent
 *   backend name. Required at call time when not supplied here.
 * @param {string | (() => string)} [deps.repoRoot] - Absolute repository root
 *   for worktree batches. Falls back to `scope.repoRoot` or
 *   `scope.config.repoRoot`; the Host process cwd is never a fallback.
 * @param {object} [deps.worktreeManager] - Prebuilt worktree manager (tests).
 * @param {Function} [deps.createWorktreeManager] - Worktree manager factory seam.
 * @param {object} [deps.reviewerQueue] - Prebuilt reviewer queue (tests).
 * @param {Function} [deps.createReviewerQueue] - Reviewer queue factory seam.
 * @param {object} [deps.worktree] - Extra options for `createWorktreeManager`.
 * @param {object} [deps.reviewer] - Extra options for `createReviewerQueue`.
 * @returns {{ dispose: () => object, diagnostics: () => object }} Installation
 *   handle. `dispose` is idempotent; `diagnostics` reports bounded counts only
 *   (never prompts, names, paths or token figures).
 */
export function registerDelegationTools(scope, deps = {}) {
  const tools = deps.tools ?? scope?.tools;
  const subagents = deps.subagents ?? scope?.subagents;

  if (tools === null || typeof tools !== 'object' || typeof tools.register !== 'function') {
    throw new TypeError('registerDelegationTools: a tools service with register() is required (scope.tools or deps.tools)');
  }
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.startActivation !== 'function') {
    throw new TypeError(
      'registerDelegationTools: a subagents service with startActivation() is required (scope.subagents or deps.subagents)',
    );
  }

  const createWorktreeManagerFactory = deps.createWorktreeManager ?? createWorktreeManager;
  const createReviewerQueueFactory = deps.createReviewerQueue ?? createReviewerQueue;

  /** @type {Map<string, object>} */
  const batches = new Map();
  /** @type {Array<() => void>} */
  const unregisters = [];
  /** Bounded numeric counters only. */
  const metrics = {
    worktrees: { batches: 0, created: 0, rejected: 0 },
    reviewers: { submitted: 0, reused: 0, rejected: 0 },
  };
  /** @type {object | undefined} Lazily created, bound to the first caller. */
  let reviewerQueue;
  let disposed = false;

  const delegateDefinition = {
    name: 'delegate_many',
    description:
      'Start two or more independent subagent tasks in one batch. Use the native subagent tool (or do the work '
      + 'directly) when there is only a single task: one task is still accepted for backward compatibility, but '
      + 'this tool is meant for two or more independent deliverables or evidence surfaces. Workers start through the route-locked '
      + 'subagents service with caller delivery; reviewer tasks go through the continuable reviewer queue and '
      + 'share the same batch result. No completion notice is sent to the parent: after this call, continue '
      + 'independent work or call wait_children; do not end the turn to wait for the batch. "shared" isolation '
      + 'keeps the parent cwd and rejects overlapping writeScope entries; "worktree" gives every worker a '
      + 'retained checkout on its own branch, requires writeScope, acceptance and a task name, and can only be '
      + 'used for worker tasks. Worktrees are never merged, deleted or integrated automatically: the root '
      + 'integrates the reported commits. Partially failed, over-capacity or rejected tasks are reported as '
      + 'rejected or unscheduled, never as started. Reviewers may not request resultSchema.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tasks: {
          type: 'array',
          description: 'Two or more independent tasks to start together; a single task should use the native '
            + 'subagent tool or be done directly. Each task is one subagent.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              description: {
                type: 'string',
                description: 'Short (3-5 word) display label, also used as the child label.',
              },
              prompt: {
                type: 'string',
                description: 'Complete, self-contained task prompt for the child.',
              },
              name: {
                type: 'string',
                description: 'Optional unique child name: lower-case letters, digits and hyphens, 1-32 characters, '
                  + 'starting with a letter, other than lead. Required in worktree mode (it is the branch name).',
              },
              cwd: {
                type: 'string',
                description: 'Optional initial child working directory. Ignored in worktree mode (the checkout path '
                  + 'is used).',
              },
              writeScope: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional relative paths this task may write. Required and non-empty in worktree mode. '
                  + 'Omitted in shared mode means read-only: the worker must not modify any file (explicit [] is '
                  + 'invalid), read-only tasks are excluded from write-scope overlap checks, and overlapping entries '
                  + 'between real write scopes are rejected.',
              },
              acceptance: {
                type: 'string',
                description: 'Acceptance criteria for the task. Required in worktree mode.',
              },
              resultSchema: {
                type: 'object',
                additionalProperties: true,
                description: 'Optional object-rooted JSON Schema for a machine-consumable structured result. '
                  + 'Forbidden for reviewer tasks.',
              },
              reviewer: {
                type: 'object',
                additionalProperties: false,
                description: 'Route this task through the continuable reviewer queue instead of starting a worker.',
                properties: {
                  key: { type: 'string', description: 'Logical review key, for example one module.' },
                  domain: { type: 'string', description: 'Review domain, for example security.' },
                  risk: {
                    type: 'string',
                    enum: ['low', 'medium', 'high'],
                    description: 'Risk level; high starts a fresh reviewer session.',
                  },
                  fresh: { type: 'boolean', description: 'Force a fresh reviewer session.' },
                  goal: { type: 'string', description: 'Current goal, restated for the reviewer.' },
                  scope: { type: 'string', description: 'Current scope, restated for the reviewer.' },
                  acceptance: { type: 'string', description: 'Acceptance criteria, restated for the reviewer.' },
                  diff: { type: 'string', description: 'Diff under review.' },
                  implementer: {
                    type: 'string',
                    description: 'Implementing agent name/id for the self-review check; "self" is always rejected.',
                  },
                },
                required: ['key', 'domain', 'goal', 'scope', 'acceptance', 'diff'],
              },
            },
            required: ['description', 'prompt'],
          },
        },
        isolation: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'shared (default) or worktree. Worktree requires at least two worker tasks, each with name, '
            + 'writeScope and acceptance. Reviewer tasks cannot use worktree isolation.',
        },
      },
      required: ['tasks'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          batchId: { type: 'string' },
          total: { type: 'integer' },
          isolation: { type: 'string' },
          started: { type: 'array', items: { type: 'object', additionalProperties: true } },
          rejected: { type: 'array', items: { type: 'object', additionalProperties: true } },
          unscheduled: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: renderDelegateResult,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (disposed) throw new Error('delegate_many: the delegation tools have been disposed');

      const rawArgs = args !== null && typeof args === 'object' ? args : {};
      const isolation = rawArgs.isolation ?? 'shared';
      if (isolation !== 'shared' && isolation !== 'worktree') {
        throw new Error(
          `delegate_many: isolation "${String(isolation)}" is not supported; use "shared" or "worktree"`,
        );
      }
      if (!Array.isArray(rawArgs.tasks) || rawArgs.tasks.length === 0) {
        throw new Error('delegate_many: tasks must be a non-empty array');
      }
      if (exec === null || typeof exec !== 'object' || exec.agent === undefined || exec.agent === null) {
        throw new Error('delegate_many requires a calling agent (exec.agent was undefined)');
      }
      if (isolation === 'worktree' && rawArgs.tasks.some(raw => raw !== null && typeof raw === 'object'
        && raw.reviewer !== undefined)) {
        throw new Error('delegate_many: reviewer tasks cannot be combined with worktree isolation in this wave');
      }
      abortIfRequested(exec.signal);

      const provider = resolveProviderName(deps, scope);
      const batch = {
        id: nextBatchId(),
        isolation,
        status: 'open',
        controller: new AbortController(),
        tasks: [],
        worktreeManager: undefined,
        baseCommit: undefined,
      };
      batches.set(batch.id, batch);

      for (let index = 0; index < rawArgs.tasks.length; index += 1) {
        const verdict = validateTask(rawArgs.tasks[index], index);
        const task = {
          index,
          description: verdict.description,
          prompt: verdict.value?.prompt,
          name: verdict.value?.name,
          cwd: verdict.value?.cwd,
          writeScope: verdict.value?.writeScope,
          readOnly: verdict.value?.readOnly === true,
          acceptance: verdict.value?.acceptance,
          resultSchema: verdict.value?.resultSchema,
          reviewer: verdict.value?.reviewer,
          state: verdict.ok ? 'pending' : 'rejected',
          disposition: verdict.ok ? undefined : { code: verdict.code, message: verdict.message },
          worktree: undefined,
          reviewerInfo: undefined,
          activation: undefined,
          outcome: undefined,
          completion: undefined,
        };
        batch.tasks.push(task);
      }

      // Isolation-specific contract checks happen before anything is created
      // or started, so a bad worktree/reviewer contract cannot leave debris.
      for (const task of batch.tasks) {
        if (task.state !== 'pending') continue;
        if (isolation === 'worktree') {
          const missing = [];
          if (task.name === undefined) missing.push('name');
          if (task.writeScope === undefined) missing.push('writeScope');
          if (task.acceptance === undefined) missing.push('acceptance');
          if (missing.length > 0) {
            rejectTask(task, 'WORKTREE_CONTRACT_INCOMPLETE',
              `worktree isolation requires ${missing.join(', ')}; note that "cwd" is replaced by the checkout path`);
          }
        } else if (task.reviewer !== undefined) {
          if (task.resultSchema !== undefined) {
            rejectTask(task, 'REVIEWER_RESULT_SCHEMA_UNSUPPORTED',
              'reviewer tasks cannot use resultSchema: a continued reviewer returns no structured result, '
              + 'so outputFallback is the only reliable result channel');
          } else if (task.reviewer.implementer !== undefined
            && task.reviewer.implementer.trim().toLowerCase() === 'self') {
            rejectTask(task, 'SELF_REVIEW_FORBIDDEN', 'implementer "self" cannot review its own change');
          }
        }
      }

      if (isolation === 'shared') {
        for (const [index, conflict] of sharedScopeConflicts(batch.tasks)) {
          const task = batch.tasks[index];
          if (task.state === 'pending') rejectTask(task, conflict.code, conflict.message);
        }
      }

      const signal = combineSignals(exec.signal, batch.controller.signal);

      if (isolation === 'worktree') {
        const candidates = batch.tasks.filter(task => task.state === 'pending');
        if (candidates.length > 0) await prepareWorktrees(batch, candidates, exec, signal);
      }

      const startable = batch.tasks.filter(task => task.state === 'pending');
      /** @type {{ code: string, message: string } | null} */
      let stop = null;

      try {
        for (const task of startable) {
          if (batch.status === 'disposed') {
            unscheduleTask(task, 'BATCH_DISPOSED', 'the delegation batch was disposed before this task started');
            continue;
          }
          if (stop !== null) {
            unscheduleTask(task, stop.code, stop.message);
            continue;
          }
          try {
            abortIfRequested(signal);
          } catch {
            stop = { code: 'BATCH_ABORTED', message: 'the caller aborted the batch before every task started' };
            unscheduleTask(task, stop.code, stop.message);
            continue;
          }

          if (task.reviewer !== undefined) {
            const submitted = submitReviewerTask(task, exec, provider, signal);
            if (!submitted) {
              if (batch.controller.signal.aborted || exec.signal?.aborted === true) {
                stop = { code: 'BATCH_ABORTED', message: 'the caller aborted the batch before every task started' };
              }
            }
            continue;
          }

          const prompt = task.worktree === undefined ? buildSharedPrompt(task) : buildWorktreePrompt(task);
          const cwd = task.worktree === undefined ? task.cwd : task.worktree.path;
          let activation;
          try {
            activation = await subagents.startActivation({
              provider,
              label: task.description,
              ...(task.name === undefined ? {} : { name: task.name }),
              prompt: [{ type: 'text', text: prompt }],
              parent: exec.agent,
              ...(cwd === undefined ? {} : { cwd }),
              ...(task.resultSchema === undefined ? {} : { outputSchema: task.resultSchema }),
              signal,
              delivery: 'caller',
            });
          } catch (error) {
            const aborted = isAbortError(error) || signal?.aborted === true || exec.signal?.aborted === true;
            if (aborted) {
              stop = { code: 'BATCH_ABORTED', message: 'the caller aborted the batch before every task started' };
              unscheduleTask(task, stop.code, stop.message);
            } else if (isCapacityError(error)) {
              stop = {
                code: 'ACTIVATION_LIMIT_REACHED',
                message: errorMessage(error) || 'the subagent active-child limit was reached',
              };
              rejectTask(task, stop.code, stop.message);
            } else {
              rejectTask(task, errorCodeOf(error) ?? 'START_FAILED', errorMessage(error));
            }
            continue;
          }

          if (disposed || batch.status === 'disposed') {
            await safeDisposeActivation(activation);
            unscheduleTask(task, 'BATCH_DISPOSED', 'the delegation batch was disposed while this task was starting');
            continue;
          }
          markStarted(task, activation);
        }
      } finally {
        for (const task of batch.tasks) {
          if (task.state === 'pending') {
            unscheduleTask(
              task,
              batch.status === 'disposed' ? 'BATCH_DISPOSED' : 'BATCH_INCOMPLETE',
              batch.status === 'disposed'
                ? 'the delegation batch was disposed before this task started'
                : 'the batch closed before this task started',
            );
          }
        }
      }

      return {
        batchId: batch.id,
        total: batch.tasks.length,
        isolation,
        ...(batch.baseCommit === undefined ? {} : { baseCommit: batch.baseCommit }),
        started: batch.tasks.filter(task => task.state === 'started').map(admissionEntry),
        rejected: batch.tasks.filter(task => task.state === 'rejected').map(rejectionEntry),
        unscheduled: batch.tasks.filter(task => task.state === 'unscheduled').map(rejectionEntry),
      };
    },
  };

  const waitDefinition = {
    name: 'wait_children',
    description:
      'Wait for every started task in one delegate_many batch, or until timeoutMs (default 600000; 0 returns an '
      + 'immediate snapshot). Returns every task in full: name, complete stopReason, the actual structured JSON '
      + 'value when resultSchema was requested and produced, the complete outputFallback, the complete explicit '
      + 'error, and a pending flag. Results are never truncated, summarized or dropped, regardless of batch size '
      + 'or output length. Worktree tasks also return path, branch, baseCommit and integrationRequired. Reviewer '
      + 'tasks return reviewer.reused and no structured result. A timeout or caller abort stops waiting but does '
      + 'not cancel the children; call again to collect them. Unknown batch ids and partial starts are reported '
      + 'explicitly, never as success.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        batchId: {
          type: 'string',
          description: 'The batchId returned by delegate_many.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Wait deadline in milliseconds. Default 600000; 0 returns an immediate snapshot; '
            + 'maximum 3600000.',
        },
      },
      required: ['batchId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          batchId: { type: 'string' },
          status: { type: 'string' },
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pending: { type: 'integer' },
        },
      },
      render: renderWaitResult,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const rawArgs = args !== null && typeof args === 'object' ? args : {};
      const batchId = rawArgs.batchId;
      if (typeof batchId !== 'string' || batchId.trim() === '') {
        throw new Error('wait_children: batchId must be a non-empty string');
      }
      const timeoutMs = normalizeTimeoutMs(rawArgs.timeoutMs);
      const batch = batches.get(batchId);
      if (batch === undefined) {
        return {
          batchId,
          status: 'unknown',
          tasks: [],
          pending: 0,
          error: {
            code: 'UNKNOWN_BATCH',
            message: `no delegation batch "${batchId}" is registered in this process`,
          },
        };
      }

      const initial = snapshotBatch(batch);
      if (batch.status === 'disposed') {
        return { batchId, status: 'disposed', tasks: initial.tasks, pending: initial.pending };
      }
      if (exec?.signal?.aborted === true) {
        return { batchId, status: 'aborted', tasks: initial.tasks, pending: initial.pending };
      }
      if (initial.pending === 0) {
        return { batchId, status: 'completed', tasks: initial.tasks, pending: 0 };
      }

      const waitStatus = await waitForSettlements(initial.unfinished, timeoutMs, exec?.signal, batch);
      const after = snapshotBatch(batch);
      const status = batch.status === 'disposed'
        ? 'disposed'
        : waitStatus === 'settled'
          ? (after.pending === 0 ? 'completed' : 'timeout')
          : waitStatus;
      return {
        batchId,
        status,
        tasks: after.tasks,
        pending: after.pending,
        ...(status === 'timeout' ? { timeoutMs } : {}),
      };
    },
  };

  /**
   * Create the worktree manager for one batch (or use the injected one).
   * @returns {object | undefined} Manager, or undefined when creation failed.
   */
  function worktreeManagerForBatch() {
    try {
      if (deps.worktreeManager !== undefined) return deps.worktreeManager;
      // `SubprocessSpawnSpec.env` is part of the subprocess seam contract, so an
      // Electron desktop runtime can launch process.execPath as Node with
      // ELECTRON_RUN_AS_NODE=1. The worktree helper itself detects Electron and
      // ignores the flag on plain Node; an explicit deps.worktree.subprocessEnv
      // still wins for non-conforming hosts.
      return createWorktreeManagerFactory(scope, { subprocessEnv: true, ...(deps.worktree ?? {}) });
    } catch {
      return undefined;
    }
  }

  /**
   * Lazily create the reviewer queue bound to the first live caller.
   * @param {object} exec - Tool run context.
   * @param {string} provider - Registered provider name.
   * @returns {object} Reviewer queue.
   */
  function reviewerQueueFor(exec, provider) {
    if (deps.reviewerQueue !== undefined) return deps.reviewerQueue;
    if (reviewerQueue === undefined) {
      reviewerQueue = createReviewerQueueFactory(scope, {
        ...(deps.reviewer ?? {}),
        subagents,
        provider,
        agent: exec.agent,
      });
    }
    return reviewerQueue;
  }

  /**
   * Run one worktree creation batch and attach its created checkouts.
   * @param {object} batch - Delegation batch.
   * @param {object[]} candidates - Pending tasks with worktree contract fields.
   * @param {object} exec - Tool run context.
   * @param {AbortSignal} signal - Combined caller/batch signal.
   */
  async function prepareWorktrees(batch, candidates, exec, signal) {
    const manager = worktreeManagerForBatch();
    if (manager === undefined || typeof manager.createBatch !== 'function') {
      for (const task of candidates) {
        rejectTask(task, 'WORKTREE_MANAGER_UNAVAILABLE',
          'worktree isolation requires a worktree manager (deps.worktreeManager or createWorktreeManager)');
      }
      metrics.worktrees.rejected += candidates.length;
      return;
    }
    batch.worktreeManager = manager;
    metrics.worktrees.batches += 1;

    let created;
    try {
      created = await manager.createBatch({
        repoRoot: resolveRepoRoot(exec),
        baseRef: 'HEAD',
        tasks: candidates.map(task => ({ name: task.name, writeScope: [...task.writeScope] })),
        signal,
      });
    } catch (error) {
      const code = signal?.aborted === true
        ? 'WORKTREE_ABORTED'
        : (errorCodeOf(error) ?? 'WORKTREE_CREATE_FAILED');
      for (const task of candidates) {
        rejectTask(task, code, errorMessage(error));
      }
      metrics.worktrees.rejected += candidates.length;
      return;
    }

    if (created === null || typeof created !== 'object') {
      for (const task of candidates) {
        rejectTask(task, 'WORKTREE_CREATE_FAILED', 'the worktree manager returned no batch result');
      }
      metrics.worktrees.rejected += candidates.length;
      return;
    }
    if (typeof created.baseCommit === 'string' && created.baseCommit !== '') {
      batch.baseCommit = created.baseCommit;
    }
    const results = Array.isArray(created.results) ? created.results : [];
    const byIndex = new Map(results.map(item => [item?.index, item]));

    for (let index = 0; index < candidates.length; index += 1) {
      const task = candidates[index];
      const item = byIndex.get(index);
      if (item?.status === 'created' && typeof item.path === 'string' && typeof item.branch === 'string') {
        task.worktree = {
          path: item.path,
          branch: item.branch,
          baseCommit: typeof item.baseCommit === 'string' ? item.baseCommit : (batch.baseCommit ?? null),
          writeScope: [...task.writeScope],
        };
        metrics.worktrees.created += 1;
      } else {
        rejectTask(
          task,
          typeof item?.code === 'string' ? item.code : (created.code ?? 'WORKTREE_CREATE_FAILED'),
          typeof item?.reason === 'string' ? item.reason : (created.reason ?? 'worktree creation failed'),
        );
        metrics.worktrees.rejected += 1;
      }
    }
  }

  /**
   * Submit one reviewer task to the queue and attach its result promise.
   * @param {object} task - Batch task with a validated reviewer object.
   * @param {object} exec - Tool run context.
   * @param {string} provider - Registered provider name.
   * @param {AbortSignal} signal - Combined caller/batch signal.
   * @returns {boolean} Whether the submission started.
   */
  function submitReviewerTask(task, exec, provider, signal) {
    let submission;
    try {
      const queue = reviewerQueueFor(exec, provider);
      submission = queue.submit({
        key: task.reviewer.key,
        domain: task.reviewer.domain,
        description: task.description,
        // Reviewer and verifier roles are read-only by role: inject the
        // task-level contract for every reviewer submission, even when the
        // caller supplied a writeScope. The reviewer queue builds its
        // activation and continuation messageBlocks from this prompt.
        prompt: withReadOnlyContract(task.prompt),
        ...(task.reviewer.risk === undefined ? {} : { risk: task.reviewer.risk }),
        ...(task.reviewer.fresh === undefined ? {} : { fresh: task.reviewer.fresh }),
        goal: task.reviewer.goal,
        scope: task.reviewer.scope,
        acceptance: task.reviewer.acceptance,
        diff: task.reviewer.diff,
        ...(task.reviewer.implementer === undefined ? {} : { implementer: task.reviewer.implementer }),
        signal,
      });
    } catch (error) {
      rejectTask(task, errorCodeOf(error) || 'REVIEWER_SUBMIT_FAILED', errorMessage(error));
      metrics.reviewers.rejected += 1;
      return false;
    }

    if (submission === null || typeof submission !== 'object' || submission.resultPromise === undefined) {
      rejectTask(task, 'REVIEWER_SUBMISSION_INVALID', 'the reviewer queue returned no result promise');
      metrics.reviewers.rejected += 1;
      return false;
    }
    if (typeof submission.name === 'string') task.name = submission.name;
    task.reviewerInfo = {
      key: task.reviewer.key,
      domain: task.reviewer.domain,
      reused: submission.reused === true,
    };
    task.state = 'started';
    metrics.reviewers.submitted += 1;
    if (task.reviewerInfo.reused) metrics.reviewers.reused += 1;
    task.completion = Promise.resolve(submission.resultPromise).then(
      result => {
        task.outcome = buildOutcome(task, result, { reviewer: true });
      },
      error => {
        task.outcome = rejectionOutcome(task, error, 'REVIEW_RESULT_REJECTED');
      },
    );
    return true;
  }

  /**
   * @returns {string} Absolute repository root for the worktree manager.
   */
  function resolveRepoRoot(exec) {
    const configured = typeof deps.repoRoot === 'function' ? deps.repoRoot(exec) : deps.repoRoot;
    const root = configured ?? scope?.repoRoot ?? scope?.config?.repoRoot;
    if (typeof root !== 'string' || root.trim() === '') {
      throw new Error(
        'delegate_many: worktree isolation needs an absolute repoRoot; inject deps.repoRoot '
        + '(the Host process cwd is not a fallback)',
      );
    }
    return root;
  }

  for (const definition of [delegateDefinition, waitDefinition]) {
    try {
      const unregister = tools.register(definition); // dma:allow-model-tool: reviewed batch delegation tools
      if (typeof unregister === 'function') unregisters.push(unregister);
    } catch (error) {
      for (const remove of unregisters.splice(0)) {
        try {
          remove();
        } catch {
          // Best-effort rollback; the original registration error wins.
        }
      }
      throw error;
    }
  }

  /**
   * Stop reviewer waits/listeners first, then dispose worker activations, then
   * clear worktree manager bookkeeping (never delete retained directories), and
   * finally unregister both tools. Idempotent.
   * @returns {object} Disposal report.
   */
  function dispose() {
    if (disposed) return { disposed: false, reason: 'already-disposed' };
    disposed = true;
    let activations = 0;
    let worktreeManagers = 0;

    if (reviewerQueue !== undefined) {
      try {
        reviewerQueue.dispose();
      } catch {
        // Queue teardown is best-effort; activation cleanup still runs.
      }
    }
    if (deps.reviewerQueue !== undefined && deps.reviewerQueue !== reviewerQueue) {
      try {
        deps.reviewerQueue.dispose?.();
      } catch {
        // Injected queues are owned by their installer; still attempt cleanup.
      }
    }

    for (const batch of batches.values()) {
      if (batch.status === 'open') {
        batch.status = 'disposed';
        try {
          batch.controller.abort(new Error('delegation registration disposed'));
        } catch {
          // An abort listener failure must not block the remaining cleanup.
        }
      }
      for (const task of batch.tasks) {
        if (task.state !== 'started' || task.activation === undefined) continue;
        activations += 1;
        disposeActivation(task.activation);
      }
      if (batch.worktreeManager !== undefined && typeof batch.worktreeManager.dispose === 'function') {
        worktreeManagers += 1;
        try {
          batch.worktreeManager.dispose();
        } catch {
          // Worktree disposal only clears manager state; failures are contained.
        }
      }
    }

    for (const unregister of unregisters.splice(0)) {
      try {
        unregister();
      } catch {
        // Registration removal is best-effort.
      }
    }
    return { disposed: true, batches: batches.size, activations, worktreeManagers };
  }

  /**
   * @returns {object} Bounded numeric counts only.
   */
  function diagnostics() {
    const summary = {
      batches: 0,
      openBatches: 0,
      disposedBatches: 0,
      tasks: { total: 0, started: 0, rejected: 0, unscheduled: 0, pending: 0, settled: 0 },
      worktrees: { ...metrics.worktrees },
      reviewers: { ...metrics.reviewers },
    };
    for (const batch of batches.values()) {
      summary.batches += 1;
      if (batch.status === 'disposed') summary.disposedBatches += 1;
      else summary.openBatches += 1;
      for (const task of batch.tasks) {
        summary.tasks.total += 1;
        if (task.state === 'started') {
          summary.tasks.started += 1;
          if (task.outcome !== undefined) summary.tasks.settled += 1;
          else summary.tasks.pending += 1;
        } else if (task.state === 'rejected') {
          summary.tasks.rejected += 1;
        } else if (task.state === 'unscheduled') {
          summary.tasks.unscheduled += 1;
        }
      }
    }
    return summary;
  }

  return { dispose, diagnostics };
}

/**
 * Attach the activation result to a started worker task exactly once.
 * @param {object} task - Batch task record.
 * @param {object} activation - `startActivation` result.
 */
function markStarted(task, activation) {
  task.state = 'started';
  task.activation = activation;
  if (typeof activation?.name === 'string') task.name = activation.name;

  task.completion = Promise.resolve(activation?.result).then(
    result => {
      task.outcome = buildOutcome(task, result);
    },
    error => {
      task.outcome = rejectionOutcome(task, error, 'ACTIVATION_RESULT_REJECTED');
    },
  );
}

/**
 * Build one model-facing task outcome from a settled result.
 * @param {object} task - Batch task record.
 * @param {unknown} result - `SubagentResult`/reviewer-shaped value.
 * @param {{ reviewer?: boolean }} [options] - Reviewer results never expose structured.
 * @returns {object} Outcome without the `pending` flag.
 */
function buildOutcome(task, result, options = {}) {
  const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'error';
  const outcome = {
    index: task.index,
    description: task.description,
    ...(task.name === undefined ? {} : { name: task.name }),
    status: 'started',
    stopReason,
  };

  if (options.reviewer !== true && result !== null && typeof result === 'object' && result.structured !== undefined) {
    outcome.structured = result.structured;
  }
  const outputFallback = outputText(result?.output);
  if (outputFallback !== undefined) outcome.outputFallback = outputFallback;

  const schemaRequested = task.resultSchema !== undefined;
  const structuredMissing = schemaRequested
    && (result === null || typeof result !== 'object' || result.structured === undefined);
  if (structuredMissing) outcome.structuredMissing = true;

  if (stopReason !== 'completed') {
    outcome.error = {
      code: `STOP_${stopReason.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
      message: typeof result?.diagnostic === 'string' && result.diagnostic.trim() !== ''
        ? result.diagnostic
        : `subagent stopped with reason "${stopReason}"`,
    };
  } else if (structuredMissing) {
    outcome.error = {
      code: 'STRUCTURED_MISSING',
      message: 'the subagent completed without the structured result requested by resultSchema',
    };
  }

  if (task.worktree !== undefined) {
    outcome.path = task.worktree.path;
    outcome.branch = task.worktree.branch;
    outcome.baseCommit = task.worktree.baseCommit;
    outcome.integrationRequired = true;
    if (Array.isArray(task.writeScope)) outcome.writeScope = [...task.writeScope];
  }
  if (task.reviewerInfo !== undefined) outcome.reviewer = { ...task.reviewerInfo };
  return outcome;
}

/**
 * @param {object} task - Batch task record.
 * @param {unknown} error - Rejected result/start failure.
 * @param {string} fallbackCode - Code when the error has none.
 * @returns {object} Outcome with the original stable error code.
 */
function rejectionOutcome(task, error, fallbackCode) {
  return {
    index: task.index,
    description: task.description,
    ...(task.name === undefined ? {} : { name: task.name }),
    status: 'started',
    stopReason: 'error',
    error: { code: errorCodeOf(error) || fallbackCode, message: errorMessage(error) },
    ...(task.worktree === undefined ? {} : {
      path: task.worktree.path,
      branch: task.worktree.branch,
      baseCommit: task.worktree.baseCommit,
      integrationRequired: true,
    }),
    ...(task.reviewerInfo === undefined ? {} : { reviewer: { ...task.reviewerInfo } }),
  };
}

/**
 * Materialize one batch as the wait_children task list.
 * @param {object} batch - Batch record.
 * @returns {{ tasks: object[], pending: number, unfinished: Promise<void>[] }} Snapshot.
 */
function snapshotBatch(batch) {
  const unfinished = [];
  const tasks = batch.tasks.map(task => {
    if (task.state === 'started') {
      if (task.outcome !== undefined) return { ...task.outcome, pending: false };
      if (task.completion !== undefined) unfinished.push(task.completion);
      return {
        index: task.index,
        description: task.description,
        ...(task.name === undefined ? {} : { name: task.name }),
        status: 'started',
        pending: true,
        ...(task.worktree === undefined ? {} : {
          path: task.worktree.path,
          branch: task.worktree.branch,
          baseCommit: task.worktree.baseCommit,
          integrationRequired: true,
        }),
        ...(task.reviewerInfo === undefined ? {} : { reviewer: { ...task.reviewerInfo } }),
      };
    }
    return {
      index: task.index,
      description: task.description,
      ...(task.name === undefined ? {} : { name: task.name }),
      status: task.state,
      pending: false,
      ...(task.disposition === undefined ? {} : { error: { ...task.disposition } }),
    };
  });
  return { tasks, pending: unfinished.length, unfinished };
}

/**
 * Race every unfinished task against a deadline and the caller signal.
 * @param {Promise<void>[]} completions - Per-task completion promises.
 * @param {number} timeoutMs - Deadline in milliseconds.
 * @param {AbortSignal | undefined} signal - Caller cancellation.
 * @param {object} batch - Owning batch; its controller covers disposal.
 * @returns {Promise<'settled' | 'timeout' | 'aborted' | 'disposed'>} Wait outcome.
 */
function waitForSettlements(completions, timeoutMs, signal, batch) {
  return new Promise(resolve => {
    let done = false;
    let timer;
    const finish = status => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      batch.controller.signal.removeEventListener('abort', onAbort);
      resolve(status);
    };
    const onAbort = () => finish(batch.status === 'disposed' ? 'disposed' : 'aborted');

    timer = setTimeout(() => finish('timeout'), timeoutMs);
    Promise.all(completions.map(completion => completion.then(() => undefined, () => undefined)))
      .then(() => finish('settled'));

    // A caller abort stops this wait only. An already-aborted signal from an
    // earlier wait is ignored so a later call can still collect the children.
    if (typeof signal?.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    batch.controller.signal.addEventListener('abort', onAbort, { once: true });
    if (batch.controller.signal.aborted) {
      finish(batch.status === 'disposed' ? 'disposed' : 'aborted');
      return;
    }
    if (signal?.aborted === true) {
      finish('aborted');
    }
  });
}

/**
 * Normalize the wait deadline.
 * @param {unknown} value - Raw `timeoutMs`.
 * @returns {number} Validated deadline in milliseconds.
 */
function normalizeTimeoutMs(value) {
  if (value === undefined) return DEFAULT_WAIT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('wait_children: timeoutMs must be a non-negative finite number');
  }
  return Math.min(value, MAX_WAIT_TIMEOUT_MS);
}

/**
 * Validate one model-authored task before anything is created or started.
 * @param {unknown} raw - Raw task value.
 * @param {number} index - Position in the batch.
 * @returns {object} Validation verdict.
 */
function validateTask(raw, index) {
  const fallbackDescription = `task ${index}`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalidTask(fallbackDescription, 'INVALID_TASK', 'task must be an object');
  }

  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const display = description === '' ? fallbackDescription : description;
  if (description === '') {
    return invalidTask(fallbackDescription, 'INVALID_TASK', 'task.description must be a non-empty string');
  }
  if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') {
    return invalidTask(display, 'INVALID_TASK', 'task.prompt must be a non-empty string');
  }

  let name;
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !TASK_NAME_PATTERN.test(raw.name) || raw.name === 'lead') {
      return invalidTask(display, 'INVALID_TASK', 'task.name must match 1-32 lower-case letters, digits or hyphens, '
        + 'start with a letter, and must not be "lead"');
    }
    name = raw.name;
  }

  let cwd;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.trim() === '') {
      return invalidTask(display, 'INVALID_TASK', 'task.cwd must be a non-empty string when provided');
    }
    cwd = raw.cwd;
  }

  let writeScope;
  if (raw.writeScope !== undefined) {
    const verdict = validateWriteScope(raw.writeScope);
    if (!verdict.ok) return invalidTask(display, verdict.code, verdict.message);
    writeScope = verdict.value;
  }

  let acceptance;
  if (raw.acceptance !== undefined) {
    if (typeof raw.acceptance !== 'string' || raw.acceptance.trim() === '') {
      return invalidTask(display, 'INVALID_TASK', 'task.acceptance must be a non-empty string when provided');
    }
    acceptance = raw.acceptance;
  }

  let resultSchema;
  if (raw.resultSchema !== undefined) {
    if (raw.resultSchema === null || typeof raw.resultSchema !== 'object' || Array.isArray(raw.resultSchema)) {
      return invalidTask(display, 'INVALID_TASK', 'task.resultSchema must be an object-rooted JSON schema object');
    }
    resultSchema = raw.resultSchema;
  }

  let reviewer;
  if (raw.reviewer !== undefined) {
    const verdict = validateReviewer(raw.reviewer);
    if (!verdict.ok) return invalidTask(display, verdict.code, verdict.message);
    reviewer = verdict.value;
  }

  return {
    ok: true,
    description: display,
    value: {
      description,
      prompt: raw.prompt,
      readOnly: writeScope === undefined,
      ...(name === undefined ? {} : { name }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(writeScope === undefined ? {} : { writeScope }),
      ...(acceptance === undefined ? {} : { acceptance }),
      ...(resultSchema === undefined ? {} : { resultSchema }),
      ...(reviewer === undefined ? {} : { reviewer }),
    },
  };
}

/**
 * @param {unknown} value - Raw writeScope.
 * @returns {object} Validation verdict.
 */
function validateWriteScope(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, code: 'INVALID_TASK', message: 'task.writeScope must be a non-empty array of relative paths' };
  }
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || !isRelativeWritePath(entry)) {
      return {
        ok: false,
        code: 'INVALID_TASK',
        message: `task.writeScope entry ${JSON.stringify(entry)} must be a relative path without dot segments, `
          + 'backslashes, colons or absolute roots',
      };
    }
    if (seen.has(entry)) {
      return { ok: false, code: 'INVALID_TASK', message: `task.writeScope entry ${JSON.stringify(entry)} is duplicated` };
    }
    seen.add(entry);
  }
  return { ok: true, value: [...value] };
}

/**
 * @param {unknown} raw - Raw reviewer object.
 * @returns {object} Validation verdict.
 */
function validateReviewer(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_REVIEWER', message: 'task.reviewer must be an object' };
  }
  const value = {};
  for (const field of ['key', 'domain', 'goal', 'scope', 'acceptance', 'diff']) {
    if (typeof raw[field] !== 'string' || raw[field].trim() === '') {
      return { ok: false, code: 'INVALID_REVIEWER', message: `task.reviewer.${field} must be a non-empty string` };
    }
    value[field] = raw[field].trim();
  }
  if (raw.risk !== undefined) {
    if (!REVIEW_RISK_LEVELS.includes(raw.risk)) {
      return {
        ok: false,
        code: 'INVALID_REVIEWER',
        message: `task.reviewer.risk must be one of ${REVIEW_RISK_LEVELS.join(', ')}`,
      };
    }
    value.risk = raw.risk;
  }
  if (raw.fresh !== undefined) {
    if (typeof raw.fresh !== 'boolean') {
      return { ok: false, code: 'INVALID_REVIEWER', message: 'task.reviewer.fresh must be a boolean' };
    }
    value.fresh = raw.fresh;
  }
  if (raw.implementer !== undefined) {
    if (typeof raw.implementer !== 'string' || raw.implementer.trim() === '') {
      return {
        ok: false,
        code: 'INVALID_REVIEWER',
        message: 'task.reviewer.implementer must be a non-empty string when provided',
      };
    }
    value.implementer = raw.implementer.trim();
  }
  return { ok: true, value };
}

/**
 * Detect prefix-overlapping or identical write scopes across pending tasks.
 * @param {object[]} tasks - Parsed batch tasks.
 * @returns {Map<number, { code: string, message: string }>} Conflicts by task index.
 */
function sharedScopeConflicts(tasks) {
  const conflicts = new Map();
  const scoped = tasks.filter(task => task.state === 'pending' && Array.isArray(task.writeScope));
  for (let left = 0; left < scoped.length; left += 1) {
    for (let right = left + 1; right < scoped.length; right += 1) {
      for (const a of scoped[left].writeScope) {
        for (const b of scoped[right].writeScope) {
          if (!pathsOverlap(a, b)) continue;
          if (!conflicts.has(scoped[left].index)) {
            conflicts.set(scoped[left].index, {
              code: 'WRITE_SCOPE_CONFLICT',
              message: `write scope ${JSON.stringify(a)} overlaps ${JSON.stringify(b)} from task ${scoped[right].index}`,
            });
          }
          if (!conflicts.has(scoped[right].index)) {
            conflicts.set(scoped[right].index, {
              code: 'WRITE_SCOPE_CONFLICT',
              message: `write scope ${JSON.stringify(b)} overlaps ${JSON.stringify(a)} from task ${scoped[left].index}`,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

/**
 * @param {string} value - Candidate relative path.
 * @returns {boolean} Whether it is a safe relative write path.
 */
function isRelativeWritePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && !value.includes('\\')
    && !value.includes(':')
    && !value.includes('\0')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
}

/**
 * Directory/file prefix overlap.
 * @param {string} a - First relative path.
 * @param {string} b - Second relative path.
 * @returns {boolean} Whether either path contains the other.
 */
function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Task-level read-only contract. The shared-mode worker prompt carries this
 * exact sentence because an omitted `writeScope` is the read-only marker; the
 * stable WORKER_PROMPT cannot express a per-task contract.
 */
const READ_ONLY_CONTRACT = '只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED';

/**
 * Compose the worker prompt for one shared-mode task.
 * @param {object} task - Batch task.
 * @returns {string} Prompt with the read-only contract appended when applicable.
 */
function buildSharedPrompt(task) {
  if (task.readOnly !== true) return task.prompt;
  return withReadOnlyContract(task.prompt);
}

/**
 * Append the task-level read-only contract to a prompt.
 * @param {string} prompt - Base task prompt.
 * @returns {string} Prompt with the read-only contract.
 */
function withReadOnlyContract(prompt) {
  return [prompt, '', READ_ONLY_CONTRACT].join('\n');
}

/**
 * Compose the worker prompt for one retained worktree checkout.
 * @param {object} task - Batch task with `worktree` metadata.
 * @returns {string} Prompt with the isolation/integration contract appended.
 */
function buildWorktreePrompt(task) {
  const worktree = task.worktree;
  return [
    task.prompt,
    '',
    'Worktree isolation contract (follow exactly):',
    `- Work only in this retained checkout: ${worktree.path}`,
    `- Branch: ${worktree.branch}; base commit: ${worktree.baseCommit ?? 'unknown'}.`,
    `- Write only inside your writeScope: ${task.writeScope.join(', ')}.`,
    `- Acceptance criteria: ${task.acceptance}`,
    '- Commit your completed work as an independent commit on this branch. '
      + 'Do not merge, rebase onto, remove or delete other worktrees.',
    '- The root agent integrates the commits and owns shared integration files; '
      + 'do not modify files outside your writeScope or report success for uncommitted work.',
  ].join('\n');
}

/**
 * @param {object} task - Started batch task.
 * @returns {object} Admission entry for the delegate_many result.
 */
function admissionEntry(task) {
  const entry = {
    index: task.index,
    status: 'started',
    description: task.description,
    ...(task.name === undefined ? {} : { name: task.name }),
  };
  if (task.worktree !== undefined) {
    entry.path = task.worktree.path;
    entry.branch = task.worktree.branch;
    entry.baseCommit = task.worktree.baseCommit;
    entry.integrationRequired = true;
  }
  if (task.reviewerInfo !== undefined) entry.reviewer = { ...task.reviewerInfo };
  return entry;
}

/**
 * @param {string} description - Display label.
 * @param {string} code - Stable error code.
 * @param {string} message - Human-readable reason.
 * @returns {{ ok: false, description: string, code: string, message: string }} Validation failure.
 */
function invalidTask(description, code, message) {
  return { ok: false, description, code, message };
}

/**
 * @param {object} task - Batch task record.
 * @returns {object} Rejection/unscheduled entry for the delegate_many result.
 */
function rejectionEntry(task) {
  const disposition = task.disposition ?? { code: 'UNKNOWN', message: 'no disposition recorded' };
  return {
    index: task.index,
    status: task.state,
    description: task.description,
    ...(task.name === undefined ? {} : { name: task.name }),
    error: { code: disposition.code, message: disposition.message },
  };
}

/**
 * @param {object} task - Batch task record.
 * @param {string} code - Stable reason code.
 * @param {string} message - Human-readable reason.
 */
function rejectTask(task, code, message) {
  task.state = 'rejected';
  task.disposition = { code, message };
}

/**
 * @param {object} task - Batch task record.
 * @param {string} code - Stable reason code.
 * @param {string} message - Human-readable reason.
 */
function unscheduleTask(task, code, message) {
  task.state = 'unscheduled';
  task.disposition = { code, message };
}

/**
 * @param {unknown} error - Failure value.
 * @returns {string} Stable code when one is available.
 */
function errorCodeOf(error) {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
    return error.code;
  }
  if (isAbortError(error)) return 'ABORTED';
  return undefined;
}

/**
 * @param {unknown} error - Startup failure.
 * @returns {boolean} Whether capacity (not validation) rejected the start.
 */
function isCapacityError(error) {
  if (error !== null && typeof error === 'object' && error.code === 'ACTIVATION_LIMIT_REACHED') return true;
  return /subagent limit reached/i.test(errorMessage(error));
}

/**
 * @param {unknown} error - Startup failure.
 * @returns {boolean} Whether the failure is caller cancellation.
 */
function isAbortError(error) {
  return error !== null && typeof error === 'object'
    && (error.name === 'AbortError' || error.code === 'ABORTED' || error.code === 'ABORT_ERR');
}

/**
 * @param {AbortSignal | undefined} signal - Caller signal.
 */
function abortIfRequested(signal) {
  if (signal?.aborted === true) {
    const error = new Error('delegate_many: the caller aborted the batch');
    error.name = 'AbortError';
    throw error;
  }
}

/**
 * Combine the caller signal with the batch-owned dispose signal.
 * @param {AbortSignal | undefined} caller - Tool-call cancellation.
 * @param {AbortSignal} owned - Batch controller signal.
 * @returns {AbortSignal} Signal forwarded to every activation.
 */
function combineSignals(caller, owned) {
  if (caller === undefined || caller === null) return owned;
  try {
    return AbortSignal.any([caller, owned]);
  } catch {
    return caller;
  }
}

/**
 * @param {object} deps - Registration dependencies.
 * @param {object} scope - Agent scope.
 * @returns {string} A non-empty registered provider name.
 */
function resolveProviderName(deps, scope) {
  const configured = typeof deps.provider === 'function'
    ? deps.provider()
    : deps.provider ?? scope?.config?.provider;
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new Error(
      'delegate_many: no subagent provider is configured; pass deps.provider with the provider name used by the built-in subagent tool',
    );
  }
  return configured;
}

/**
 * Extract the complete assistant text from content blocks.
 *
 * `wait_children` is the only result-return path for the root, so clipping
 * here would make the child's closing output unrecoverable.
 * @param {unknown} output - `SubagentResult.output`.
 * @returns {string | undefined} Complete fallback text, or undefined when empty.
 */
function outputText(output) {
  if (!Array.isArray(output)) return undefined;
  const parts = [];
  for (const block of output) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      if (block.text.trim() !== '') parts.push(block.text);
    }
  }
  if (parts.length === 0) return undefined;
  return parts.join('\n');
}

/**
 * @param {unknown} error - Failure value.
 * @returns {string} Complete message.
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

/**
 * @returns {string} Process-local batch identity.
 */
function nextBatchId() {
  batchSequence += 1;
  return `batch-${Date.now().toString(36)}-${batchSequence.toString(36)}`;
}

/**
 * Stop one activation without letting a teardown failure escape.
 * @param {object | undefined} activation - Activation handle.
 */
function disposeActivation(activation) {
  if (activation === null || typeof activation !== 'object' || typeof activation.dispose !== 'function') return;
  try {
    void Promise.resolve(activation.dispose()).catch(() => undefined);
  } catch {
    // Disposal is best-effort; the batch still reports as disposed.
  }
}

/**
 * @param {object | undefined} activation - Activation handle.
 * @returns {Promise<void>} Resolves after teardown settles or fails.
 */
async function safeDisposeActivation(activation) {
  if (activation === null || typeof activation !== 'object' || typeof activation.dispose !== 'function') return;
  try {
    await activation.dispose();
  } catch {
    // A start that lost the disposal race must not fail the batch.
  }
}

/**
 * Render the delegate_many startup card.
 *
 * The card stays one line per task, but it never slices the admission lists
 * or truncates a rejection reason: every started, rejected and unscheduled
 * task must stay visible to the root.
 * @param {unknown} _args - Validated arguments.
 * @param {unknown} value - Canonical result.
 * @returns {Array<{ type: 'text', text: string }>} Model content.
 */
function renderDelegateResult(_args, value) {
  try {
    const started = Array.isArray(value?.started) ? value.started : [];
    const rejected = Array.isArray(value?.rejected) ? value.rejected : [];
    const unscheduled = Array.isArray(value?.unscheduled) ? value.unscheduled : [];
    const lines = [
      `delegate_many ${value?.batchId ?? '(no batch)'} [${value?.isolation ?? 'shared'}]: `
      + `started ${started.length}, rejected ${rejected.length}, unscheduled ${unscheduled.length} `
      + `of ${value?.total ?? started.length}`,
    ];
    for (const item of started) {
      const bits = [];
      if (item.name !== undefined) bits.push(String(item.name));
      if (item.branch !== undefined) bits.push(`branch ${item.branch} @ ${String(item.baseCommit ?? '')}`);
      if (item.reviewer !== undefined) bits.push(item.reviewer.reused === true ? 'reviewer reused' : 'reviewer');
      lines.push(`- started [${item.index}] ${bits.join('; ') || 'worker'}`);
    }
    for (const item of rejected) {
      lines.push(`- rejected [${item.index}] ${item.error?.code ?? 'ERROR'}: ${textOf(item.error?.message)}`);
    }
    for (const item of unscheduled) {
      lines.push(`- unscheduled [${item.index}] ${item.error?.code ?? 'ERROR'}: ${textOf(item.error?.message)}`);
    }
    lines.push('Results arrive only through wait_children; continue independent work or call wait_children, '
      + 'and do not end the turn waiting. Worktrees are retained for root integration and are never auto-merged '
      + 'or deleted.');
    return [{ type: 'text', text: lines.join('\n') }];
  } catch {
    return [{ type: 'text', text: 'delegate_many completed; call wait_children for the batch result.' }];
  }
}

/**
 * Serialize a structured result without dropping any value.
 * @param {unknown} value - Structured subagent result.
 * @returns {string} JSON text (or a string form for non-JSON values).
 */
function jsonText(value) {
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) return text;
  } catch {
    // Fall through to the lossless-enough String form.
  }
  try {
    return String(value);
  } catch {
    return '[unrenderable structured value]';
  }
}

/**
 * @param {unknown} value - Text-like value.
 * @returns {string} String form that never throws.
 */
function textOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '[unrenderable value]';
  }
}

/**
 * Render the complete wait_children result.
 *
 * Every task is rendered; structured results are emitted as their actual JSON
 * value and outputFallback/error/stopReason are copied verbatim. No list is
 * sliced and no text is clipped: the root can only see this render.
 * @param {unknown} _args - Validated arguments.
 * @param {unknown} value - Canonical result.
 * @returns {Array<{ type: 'text', text: string }>} Model content.
 */
function renderWaitResult(_args, value) {
  try {
    const tasks = Array.isArray(value?.tasks) ? value.tasks : [];
    const lines = [
      `wait_children ${value?.batchId ?? '?'}: ${value?.status ?? 'unknown'}, pending ${value?.pending ?? 0}, `
      + `tasks ${tasks.length}`,
    ];
    if (value?.error !== undefined) {
      lines.push(`- batch error ${value.error.code ?? 'ERROR'}: ${textOf(value.error.message)}`);
    }
    for (const task of tasks) {
      const label = task.name ?? task.description ?? `#${task.index}`;
      const bits = [String(task.status ?? 'task')];
      if (task.stopReason !== undefined) bits.push(`stopReason ${textOf(task.stopReason)}`);
      if (task.branch !== undefined) bits.push(`branch ${task.branch} @ ${String(task.baseCommit ?? '')}`);
      if (task.integrationRequired === true) bits.push('integration required');
      if (task.reviewer !== undefined) bits.push(task.reviewer.reused === true ? 'reviewer reused' : 'reviewer');
      if (task.structuredMissing === true) bits.push('structured missing');
      if (task.outputFallback !== undefined) bits.push('outputFallback follows');
      if (task.pending === true) bits.push('pending');
      lines.push(`- [${task.index}] ${textOf(label)} — ${bits.join('; ')}`);
      if (task.name !== undefined && task.description !== undefined) {
        lines.push(`  description: ${textOf(task.description)}`);
      }
      if (task.structured !== undefined) lines.push(`  structured: ${jsonText(task.structured)}`);
      if (task.outputFallback !== undefined) lines.push(`  outputFallback:\n${textOf(task.outputFallback)}`);
      if (task.error !== undefined) {
        lines.push(`  error ${task.error.code ?? 'ERROR'}: ${textOf(task.error.message)}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  } catch {
    return [{ type: 'text', text: 'wait_children returned a result that could not be rendered.' }];
  }
}
