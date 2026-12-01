/**
 * Internal Git worktree manager for the opt-in parallel delegation workflow.
 *
 * This is deliberately not a model tool and does not run a real integration.
 * It validates a batch contract, resolves one committed base, preflights branch
 * and path conflicts, and asks Git (through the injected `subprocess` service)
 * to create retained checkouts. It never calls `process.chdir()`, never fetches,
 * and never cherry-picks, merges, removes or deletes anything afterwards.
 *
 * Safety conventions are adapted from the DSH worktree plugin:
 * `@deepseek-ai/dsh-experimental-worktree/src/index.ts` (`relativePath`, the
 * `check-ref-format` / `rev-parse --verify` / `show-ref` preflight, and the
 * `worktree add --no-checkout` + `reset --hard` sequence) and
 * `@deepseek-ai/dsh-experimental-worktree/src/directory.ts` (the exclusive
 * directory-preparation child program). The checkout is Git isolation only;
 * it is not a sandbox and does not narrow the session write boundary.
 *
 * Only the POSIX path rules used by `darwin` and `linux` are supported; other
 * platforms are rejected with `unsupported-platform` before Git runs. The
 * directory child runs through the current runtime's `process.execPath`, and
 * an Electron runtime additionally requires an explicit `subprocessEnv: true`
 * capability so it can be launched with `ELECTRON_RUN_AS_NODE=1`.
 *
 * Every child command has a bounded timeout (`deps.timeoutMs`, 30s by default)
 * and accepts an optional `request.signal`. A timeout or abort terminates the
 * child and stops the batch with `timeout` or `aborted`; checkouts created
 * before the interruption are retained and later tasks are not started.
 */

const DEFAULT_DIRECTORY = '.agents/worktrees'
const DEFAULT_GIT = 'git'
const DEFAULT_GRACE_MS = 3000
const DEFAULT_TIMEOUT_MS = 30_000
const COLLECT_BYTES = 64 * 1024
const REASON_BYTES = 400

/** POSIX platforms whose absolute-path rules are the ones validated above. */
const SUPPORTED_PLATFORMS = new Set(['darwin', 'linux'])

/** Git filter attributes disabled for the checkout pass, matching the DSH plugin. */
const FILTER_ATTRIBUTES = ['clean', 'smudge', 'process', 'required']

/**
 * Repository integration files that every worktree would otherwise share.
 * Rejecting them keeps a parallel batch from producing conflicting metadata.
 */
const SHARED_BASENAMES = new Set([
  'index.js',
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
])

/** Directory names that are shared infrastructure or report output, never a task write scope. */
const SHARED_SEGMENTS = new Set(['reports', '.git', '.agents'])

/**
 * Copied from the DSH worktree plugin's `directory.ts` child program. Running it
 * through `subprocess` keeps directory allocation exclusive and lets the plugin
 * avoid importing `node:fs` or `node:child_process` itself. The pool is created
 * self-ignoring; an existing pool is reused and only the destination is created.
 */
const PREPARE_DIRECTORY = `
import fs from 'node:fs/promises';
import path from 'node:path';
async function main() {
  const [root, destination] = process.argv.slice(1);
  await fs.mkdir(path.dirname(root), { recursive: true });
  let created = false;
  try {
    await fs.mkdir(root);
    created = true;
  } catch (error) {
    if (error.code !== 'EEXIST' || !(await fs.stat(root)).isDirectory()) throw error;
  }
  if (created) await fs.writeFile(path.join(root, '.gitignore'), '*\\n', { flag: 'wx' });
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.mkdir(destination);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`

/**
 * Create a stateful worktree manager.
 *
 * @param {object} [scope] - optional context; its `subprocess` service is used
 *   unless `deps.subprocess` is provided.
 * @param {object} [deps] - test/integration seams: `subprocess`, `gitCommand`,
 *   `nodeCommand`, `directory`, `platform`, `electron`, `subprocessEnv`.
 *   Without `nodeCommand` the preparation child runs through `process.execPath`
 *   instead of assuming a `node` executable on PATH. Under an Electron runtime
 *   this also requires `subprocessEnv: true`, because the child must be launched
 *   with `ELECTRON_RUN_AS_NODE=1`; otherwise the batch is rejected with
 *   `subprocess-env-unsupported` before any directory or Git command runs.
 * @returns {{ createBatch: Function, diagnostics: Function, dispose: Function }}
 */
export function createWorktreeManager(scope, deps = {}) {
  const directory = deps.directory ?? DEFAULT_DIRECTORY
  if (!isRelativePath(directory)) {
    throw new Error('worktree manager: directory must be a relative path without dot segments')
  }
  const gitCommand = deps.gitCommand ?? DEFAULT_GIT
  if (typeof gitCommand !== 'string' || gitCommand.trim() === '') {
    throw new Error('worktree manager: gitCommand must be a non-empty string')
  }
  const platform = deps.platform ?? process.platform
  const nodeRuntime = resolveNodeRuntime(deps)
  const nodeCommand = nodeRuntime.command
  const nodeEnv = nodeRuntime.env
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('worktree manager: timeoutMs must be a positive integer number of milliseconds')
  }

  const batches = new Map()
  let sequence = 0
  let disposed = false

  async function createBatch(request) {
    const batchId = `worktree-batch-${++sequence}`
    const signal = request?.signal

    if (disposed) {
      const tasks = Array.isArray(request?.tasks) ? request.tasks : []
      return {
        batchId,
        status: 'rejected',
        ok: false,
        code: 'disposed',
        reason: 'worktree manager has been disposed',
        repoRoot: typeof request?.repoRoot === 'string' ? request.repoRoot : null,
        baseCommit: null,
        results: tasks.map((task, index) => rejectedItem(task, index, 'disposed', 'worktree manager has been disposed')),
      }
    }

    if (signal !== undefined && signal !== null && !isAbortSignal(signal)) {
      return remember(rejectedBatch(batchId, request?.repoRoot, null, 'invalid-signal',
        'request.signal must be an AbortSignal',
        Array.isArray(request?.tasks) ? request.tasks : []))
    }

    const validation = validateRequest(request)
    if (!validation.ok) {
      return remember({
        batchId,
        status: 'rejected',
        ok: false,
        code: validation.code,
        reason: validation.reason,
        repoRoot: typeof request?.repoRoot === 'string' ? request.repoRoot : null,
        baseCommit: null,
        results: rejectedResults(validation.tasks, validation),
      })
    }

    const tasks = validation.tasks
    if (signal?.aborted === true) {
      return remember(rejectedBatch(batchId, request.repoRoot, null, 'aborted',
        'request was aborted before any worktree command ran', tasks))
    }
    if (!SUPPORTED_PLATFORMS.has(platform)) {
      return remember(rejectedBatch(batchId, request.repoRoot, null, 'unsupported-platform',
        `worktree creation supports only POSIX platforms (${[...SUPPORTED_PLATFORMS].join(', ')}); received ${JSON.stringify(platform)}`,
        tasks))
    }
    if (nodeRuntime.error !== null) {
      return remember(rejectedBatch(batchId, request.repoRoot, null, nodeRuntime.error.code,
        nodeRuntime.error.reason, tasks))
    }
    const repoRoot = request.repoRoot
    const baseRef = request.baseRef ?? 'HEAD'
    const subprocess = resolveSubprocess(scope, deps)
    if (subprocess === null) {
      return remember(rejectedBatch(batchId, repoRoot, null, 'subprocess-unavailable',
        'createWorktreeManager requires the "subprocess" service: pass scope.subprocess or deps.subprocess', tasks))
    }

    const commandOptions = { signal, timeoutMs }
    let canonicalRoot
    let baseCommit
    try {
      const top = await requireGit(subprocess, gitCommand, repoRoot, ['rev-parse', '--show-toplevel'],
        'invalid-repo', 'could not resolve the repository root', commandOptions)
      canonicalRoot = normalizeRepoRoot(top.stdout.trim())
      if (!isAbsoluteRepoRoot(canonicalRoot)) {
        throw new GitCommandError('invalid-repo', `repository root is not an absolute path: ${JSON.stringify(canonicalRoot)}`)
      }
      const base = await requireGit(subprocess, gitCommand, canonicalRoot,
        ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
        'invalid-base', `baseRef ${JSON.stringify(baseRef)} does not resolve to a committed revision`,
        commandOptions)
      baseCommit = base.stdout.trim()
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseCommit)) {
        throw new GitCommandError('invalid-base', `baseRef ${JSON.stringify(baseRef)} did not resolve to a full commit object name`)
      }
    } catch (error) {
      const code = error.code ?? 'git-error'
      return remember(rejectedBatch(batchId, canonicalRoot ?? repoRoot, null, code,
        error instanceof Error ? error.message : String(error), tasks))
    }

    const status = await runProcess(subprocess, gitArgv(gitCommand, ['status', '--porcelain', '--untracked-files=no']),
      canonicalRoot, undefined, commandOptions)
    if (isInterrupted(status)) {
      return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, interruptionCode(status),
        interruptedReason(status, 'baseline inspection was interrupted'), tasks))
    }
    if (status.exitCode !== 0) {
      return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, 'git-error',
        `could not inspect the baseline: ${failureDetail(status) || 'git status failed'}`, tasks))
    }
    if (status.stdout.trim() !== '') {
      return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, 'dirty-baseline',
        'baseline has uncommitted tracked changes; commit or stash them before creating worktrees', tasks))
    }

    const listed = await runProcess(subprocess, gitArgv(gitCommand, ['worktree', 'list', '--porcelain']),
      canonicalRoot, undefined, commandOptions)
    if (isInterrupted(listed)) {
      return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, interruptionCode(listed),
        interruptedReason(listed, 'worktree registry inspection was interrupted'), tasks))
    }
    if (listed.exitCode !== 0) {
      return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, 'git-error',
        `could not inspect registered worktrees: ${failureDetail(listed) || 'git worktree list failed'}`, tasks))
    }
    const existingCheckouts = parseWorktreeList(listed.stdout)
    const poolPath = `${canonicalRoot}/${directory}`
    const conflicts = new Map()

    for (let index = 0; index < tasks.length; index++) {
      const branch = tasks[index].name
      const formatted = await runProcess(subprocess, gitArgv(gitCommand,
        ['check-ref-format', `refs/heads/${branch}`]), canonicalRoot, undefined, commandOptions)
      if (isInterrupted(formatted)) {
        return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, interruptionCode(formatted),
          interruptedReason(formatted, `branch preflight for ${JSON.stringify(branch)} was interrupted`), tasks))
      }
      if (formatted.exitCode !== 0) {
        conflicts.set(index, {
          code: 'invalid-branch',
          reason: `task.name ${JSON.stringify(branch)} is not a valid Git branch name`,
        })
        continue
      }
      const ref = await runProcess(subprocess, gitArgv(gitCommand,
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]), canonicalRoot, undefined, commandOptions)
      if (isInterrupted(ref)) {
        return remember(rejectedBatch(batchId, canonicalRoot, baseCommit, interruptionCode(ref),
          interruptedReason(ref, `branch preflight for ${JSON.stringify(branch)} was interrupted`), tasks))
      }
      if (ref.exitCode === 0) {
        conflicts.set(index, { code: 'branch-conflict', reason: `branch already exists: ${branch}` })
      } else if (ref.exitCode !== 1) {
        conflicts.set(index, {
          code: 'git-error',
          reason: `could not test branch ${JSON.stringify(branch)}: ${failureDetail(ref) || 'git show-ref failed'}`,
        })
      }
      const path = `${poolPath}/${branch}`
      if (!path.startsWith(`${poolPath}/`)) {
        conflicts.set(index, { code: 'path-conflict', reason: `refusing unsafe worktree path: ${path}` })
      } else if (existingCheckouts.some((entry) => samePath(entry.path, path))) {
        conflicts.set(index, { code: 'path-conflict', reason: `worktree path already exists or is registered: ${path}` })
      }
    }

    if (conflicts.size > 0) {
      const first = conflicts.values().next().value
      const summary = [...conflicts.values()].map((conflict) => conflict.reason).join('; ')
      const results = tasks.map((task, index) => {
        const conflict = conflicts.get(index)
        return conflict === undefined
          ? rejectedItem(task, index, 'batch-rejected', `batch rejected before creation: ${summary}`)
          : rejectedItem(task, index, conflict.code, conflict.reason)
      })
      return remember({
        batchId,
        status: 'rejected',
        ok: false,
        code: first.code,
        reason: summary,
        repoRoot: canonicalRoot,
        baseCommit,
        results,
      })
    }

    const results = []
    let failure = null
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index]
      const branch = task.name
      const path = `${poolPath}/${branch}`
      let added = false
      try {
        const prepared = await runProcess(subprocess,
          [nodeCommand, '--input-type=module', '-e', PREPARE_DIRECTORY, poolPath, path],
          canonicalRoot, nodeEnv, commandOptions)
        if (prepared.exitCode !== 0) {
          throw processFailure('prepare-failed', `could not prepare worktree directory ${path}`, prepared,
            { path, branch, baseCommit })
        }
        const add = await runProcess(subprocess, gitArgv(gitCommand, [
          '--work-tree', canonicalRoot, 'worktree', 'add', '--no-checkout', '-b', branch, '--', path, baseCommit,
        ]), canonicalRoot, undefined, commandOptions)
        if (add.exitCode !== 0) {
          throw processFailure('create-failed', `git worktree add failed for ${branch}`, add,
            { path, branch, baseCommit, retained: true })
        }
        added = true
        // Match the DSH plugin: disable clean/smudge/process filters for this
        // checkout only, through git's command-scoped configuration environment.
        const filterEnv = await filterOverrides(subprocess, gitCommand, path, commandOptions)
        const reset = await runProcess(subprocess, gitArgv(gitCommand, [
          '--work-tree', path, 'reset', '--hard', '--no-recurse-submodules', baseCommit,
        ]), path, filterEnv, commandOptions)
        if (reset.exitCode !== 0) {
          throw processFailure('checkout-failed', `git reset failed in ${path}`, reset,
            { path, branch, baseCommit, retained: true })
        }
        results.push({
          index,
          name: branch,
          status: 'created',
          path,
          branch,
          baseCommit,
          writeScope: [...task.writeScope],
        })
      } catch (error) {
        const extra = error.extra ?? {}
        results.push(rejectedItem(task, index, error.code ?? 'create-failed', error.message, {
          ...(added === true && extra.retained === undefined ? { retained: true } : {}),
          ...extra,
        }))
        for (let remaining = index + 1; remaining < tasks.length; remaining++) {
          results.push(rejectedItem(tasks[remaining], remaining, 'not-started-after-failure',
            `batch stopped after task ${JSON.stringify(branch)} failed; no worktree was created for this task`))
        }
        failure = error
        break
      }
    }

    return remember({
      batchId,
      status: failure === null ? 'created' : 'partial',
      ok: failure === null,
      code: failure === null ? null : (failure.code ?? 'create-failed'),
      reason: failure === null ? null : failure.message,
      repoRoot: canonicalRoot,
      baseCommit,
      results,
    })
  }

  function diagnostics() {
    return {
      disposed,
      batchCount: batches.size,
      batches: [...batches.values()].map(cloneBatch),
    }
  }

  function dispose() {
    disposed = true
    batches.clear()
  }

  function remember(entry) {
    batches.set(entry.batchId, entry)
    return entry
  }

  return { createBatch, diagnostics, dispose }
}

/**
 * Reject path traversal independently of Git's branch-name grammar.
 * Adapted from `dsh-experimental-worktree/src/index.ts` (`relativePath`).
 */
function isRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && !value.includes('\\')
    && !value.includes(':')
    && value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

/** A task name must be usable both as a Git branch and as one relative path component. */
function isSafeBranch(value) {
  return isRelativePath(value)
    && !value.startsWith('-')
    && !value.endsWith('.lock')
    && value.length <= 200
}

function isAbsoluteRepoRoot(value) {
  return typeof value === 'string'
    && value.startsWith('/')
    && value.length > 1
    && !/[\0\r\n]/.test(value)
}

function normalizeRepoRoot(value) {
  let root = value
  while (root.length > 1 && root.endsWith('/')) root = root.slice(0, -1)
  return root
}

/**
 * Choose the executable for the directory-preparation child. The product must
 * not assume a `node` command on the desktop PATH: the current runtime's own
 * executable is authoritative. Electron's executable only behaves as Node when
 * `ELECTRON_RUN_AS_NODE=1` is inherited, so that case needs an explicit signal
 * that the injected subprocess service applies spawn environments.
 */
function resolveNodeRuntime(deps) {
  if (deps.nodeCommand !== undefined) {
    if (typeof deps.nodeCommand !== 'string' || deps.nodeCommand.trim() === '') {
      throw new Error('worktree manager: nodeCommand must be a non-empty string')
    }
    return { command: deps.nodeCommand, env: {}, error: null }
  }
  const electron = deps.electron ?? Boolean(process.versions?.electron)
  const executable = typeof process.execPath === 'string' ? process.execPath : ''
  if (executable === '') {
    return {
      command: null,
      env: {},
      error: {
        code: 'node-runtime-unavailable',
        reason: 'the current runtime has no process.execPath; pass deps.nodeCommand explicitly',
      },
    }
  }
  if (!electron) return { command: executable, env: {}, error: null }
  if (deps.subprocessEnv !== true) {
    return {
      command: executable,
      env: {},
      error: {
        code: 'subprocess-env-unsupported',
        reason: 'the Electron runtime needs ELECTRON_RUN_AS_NODE=1 for the directory-preparation child; '
          + 'pass deps.subprocessEnv: true only when scope.subprocess applies spawn environments, '
          + 'or pass deps.nodeCommand explicitly',
      },
    }
  }
  return { command: executable, env: { ELECTRON_RUN_AS_NODE: '1' }, error: null }
}

function samePath(a, b) {
  return normalizeRepoRoot(String(a)) === normalizeRepoRoot(String(b))
}

/** Directory-prefix overlap: a scope is a file or a directory subtree. */
function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function isSharedPath(value) {
  const parts = value.split('/')
  const basename = parts[parts.length - 1]
  return SHARED_BASENAMES.has(basename) || parts.some((part) => SHARED_SEGMENTS.has(part))
}

function validateRequest(request) {
  const problems = []
  const add = (index, code, reason) => problems.push({ index, code, reason })

  if (request === null || typeof request !== 'object') {
    return {
      ok: false,
      code: 'invalid-batch',
      reason: 'createBatch expects an object with repoRoot and tasks',
      problems: [{ index: null, code: 'invalid-batch', reason: 'createBatch expects an object with repoRoot and tasks' }],
      tasks: [],
    }
  }

  const tasks = Array.isArray(request.tasks) ? request.tasks : []
  if (!isAbsoluteRepoRoot(request.repoRoot)) {
    add(null, 'invalid-batch', 'repoRoot must be an absolute single-line path')
  }
  const baseRef = request.baseRef ?? 'HEAD'
  if (typeof baseRef !== 'string' || baseRef.trim() === '' || /[\0\r\n]/.test(baseRef)) {
    add(null, 'invalid-base', 'baseRef must be a non-empty single-line local ref')
  }
  if (tasks.length < 2) {
    add(null, 'insufficient-tasks',
      `worktree isolation requires at least two independent tasks; received ${tasks.length}`)
  }

  const names = new Map()
  const scopes = []
  tasks.forEach((task, index) => {
    const name = task?.name
    if (typeof name !== 'string' || !isSafeBranch(name)) {
      add(index, 'invalid-task', 'task.name must be a relative Git branch name that does not start with "-"')
    } else if (names.has(name)) {
      add(index, 'duplicate-task-name', `task.name ${JSON.stringify(name)} is duplicated`)
    } else {
      names.set(name, index)
    }

    const writeScope = task?.writeScope
    if (!Array.isArray(writeScope) || writeScope.length === 0) {
      add(index, 'invalid-write-scope', 'task.writeScope must be a non-empty array of relative paths')
      return
    }
    const seen = new Set()
    writeScope.forEach((value) => {
      if (!isRelativePath(value)) {
        add(index, 'invalid-write-scope',
          `writeScope entry ${JSON.stringify(value)} must be relative, without dot segments, backslashes, colons, or absolute roots`)
        return
      }
      if (seen.has(value)) {
        add(index, 'invalid-write-scope', `writeScope entry ${JSON.stringify(value)} is duplicated inside the task`)
      }
      seen.add(value)
      if (isSharedPath(value)) {
        add(index, 'shared-write-scope',
          `writeScope entry ${JSON.stringify(value)} names a shared integration path and cannot be isolated`)
      }
      scopes.push({ index, value })
    })
  })

  for (let left = 0; left < scopes.length; left++) {
    for (let right = left + 1; right < scopes.length; right++) {
      const a = scopes[left]
      const b = scopes[right]
      if (a.index === b.index || !pathsOverlap(a.value, b.value)) continue
      add(a.index, 'write-scope-conflict', `write scope ${JSON.stringify(a.value)} overlaps ${JSON.stringify(b.value)} from another task`)
      add(b.index, 'write-scope-conflict', `write scope ${JSON.stringify(b.value)} overlaps ${JSON.stringify(a.value)} from another task`)
    }
  }

  if (problems.length === 0) return { ok: true, tasks }
  const first = problems[0]
  return { ok: false, code: first.code, reason: first.reason, problems, tasks }
}

function rejectedResults(tasks, validation) {
  const byIndex = new Map()
  for (const problem of validation.problems ?? []) {
    if (problem.index === null || byIndex.has(problem.index)) continue
    byIndex.set(problem.index, problem)
  }
  const fallback = validation.problems?.find((problem) => problem.index === null) ?? validation
  return tasks.map((task, index) => {
    const problem = byIndex.get(index)
    return rejectedItem(task, index, problem?.code ?? fallback.code, problem?.reason ?? fallback.reason)
  })
}

function rejectedItem(task, index, code, reason, extra = {}) {
  const item = {
    index,
    name: typeof task?.name === 'string' ? task.name : null,
    status: 'rejected',
    code,
    reason,
  }
  if (Array.isArray(task?.writeScope)) item.writeScope = [...task.writeScope]
  return { ...item, ...extra }
}

function rejectedBatch(batchId, repoRoot, baseCommit, code, reason, tasks) {
  return {
    batchId,
    status: 'rejected',
    ok: false,
    code,
    reason,
    repoRoot,
    baseCommit,
    results: tasks.map((task, index) => rejectedItem(task, index, code, reason)),
  }
}

function cloneBatch(batch) {
  return {
    batchId: batch.batchId,
    status: batch.status,
    ok: batch.ok,
    code: batch.code,
    reason: batch.reason,
    repoRoot: batch.repoRoot,
    baseCommit: batch.baseCommit,
    results: batch.results.map((result) => ({
      ...result,
      ...(Array.isArray(result.writeScope) ? { writeScope: [...result.writeScope] } : {}),
    })),
  }
}

function resolveSubprocess(scope, deps) {
  const service = deps?.subprocess ?? scope?.subprocess
  return service !== null && service !== undefined && typeof service.spawn === 'function' ? service : null
}

function gitArgv(gitCommand, args) {
  return [gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]
}

async function requireGit(subprocess, gitCommand, cwd, args, code, reason, options) {
  const result = await runProcess(subprocess, gitArgv(gitCommand, args), cwd, undefined, options)
  if (result.exitCode !== 0) {
    const detail = failureDetail(result)
    const failureCode = result.timedOut === true ? 'timeout' : result.aborted === true ? 'aborted' : code
    throw new GitCommandError(failureCode, detail === '' ? reason : `${reason}: ${detail}`, result)
  }
  return result
}

/**
 * Build the command-local environment that disables every configured clean,
 * smudge, and process filter without changing Git config. Copied from the DSH
 * worktree plugin's `filterOverrides`, so a real repository's filters cannot
 * rewrite a worktree checkout. `git config` exits 1 when nothing matches.
 */
async function filterOverrides(subprocess, gitCommand, cwd, options) {
  const configured = await runProcess(subprocess, gitArgv(gitCommand, [
    'config', '--null', '--name-only', '--get-regexp', '^filter\\.',
  ]), cwd, undefined, options)
  if (configured.exitCode !== 0 && configured.exitCode !== 1) {
    throw processFailure('checkout-failed', 'could not inspect configured checkout filters', configured,
      { retained: true })
  }
  const drivers = new Set()
  if (configured.exitCode === 0) {
    for (const key of configured.stdout.split('\0')) {
      const separator = key.lastIndexOf('.')
      if (separator > 'filter.'.length && FILTER_ATTRIBUTES.includes(key.slice(separator + 1))) {
        drivers.add(key.slice('filter.'.length, separator))
      }
    }
  }
  const overrides = { GIT_CONFIG_COUNT: String(drivers.size * FILTER_ATTRIBUTES.length) }
  let index = 0
  for (const driver of drivers) {
    for (const attribute of FILTER_ATTRIBUTES) {
      overrides[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
      overrides[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
      index++
    }
  }
  return overrides
}

/**
 * Run one command through the injected subprocess service. The service shape is
 * the one used elsewhere in this plugin: `spawn({ argv, cwd, env, stdio, graceMs })`
 * returns `{ done, collected }` where `done` resolves to `{ exitCode }` and the
 * collected readers expose `readFrom(0).text`. `env` is an override map merged
 * by the service into the child environment; it is omitted when empty so an
 * adapter that only knows the base shape keeps working for plain Node runs.
 */
async function runProcess(subprocess, argv, cwd, env, options = {}) {
  const { signal, timeoutMs } = options
  const budget = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS

  if (signal?.aborted === true) {
    return { exitCode: null, stdout: '', stderr: '', aborted: true, error: abortError() }
  }

  let handle
  try {
    const spec = {
      argv,
      cwd,
      signal,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: COLLECT_BYTES },
        stderr: { maxBytes: COLLECT_BYTES },
      },
      graceMs: DEFAULT_GRACE_MS,
    }
    if (env !== undefined && env !== null && Object.keys(env).length > 0) spec.env = { ...env }
    handle = subprocess.spawn(spec)
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: '', error }
  }

  if (signal?.aborted === true) {
    terminate(handle)
    return {
      exitCode: null,
      stdout: readCollected(handle?.collected?.stdout),
      stderr: readCollected(handle?.collected?.stderr),
      aborted: true,
      error: abortError(),
    }
  }

  const race = await waitForExit(handle, budget, signal)
  if (race.kind === 'abort' || race.kind === 'timeout') {
    terminate(handle)
    return {
      exitCode: null,
      stdout: readCollected(handle?.collected?.stdout),
      stderr: readCollected(handle?.collected?.stderr),
      ...(race.kind === 'timeout' ? { timedOut: true } : { aborted: true }),
      error: race.value,
    }
  }

  if (race.kind === 'error') {
    return {
      exitCode: null,
      stdout: readCollected(handle?.collected?.stdout),
      stderr: readCollected(handle?.collected?.stderr),
      error: race.value,
    }
  }

  const outcome = race.value

  return {
    exitCode: Number.isInteger(outcome?.exitCode) ? outcome.exitCode : null,
    signal: typeof outcome?.signal === 'string' ? outcome.signal : null,
    stdout: readCollected(handle?.collected?.stdout),
    stderr: readCollected(handle?.collected?.stderr),
    error: undefined,
  }
}

/**
 * Wait for a child's `done` handle, the timeout budget, or an abort, whichever
 * comes first. A timeout or abort terminates the child, so a hung Git command
 * cannot block the delegation worker forever. Late settlement is ignored.
 */
function waitForExit(handle, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = (kind, value) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (signal !== null && signal !== undefined && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
      resolve({ kind, value })
    }
    const onAbort = () => {
      finish('abort', abortError())
    }
    const done = typeof handle?.done === 'function' ? handle.done() : handle?.done
    Promise.resolve(done).then((value) => finish('done', value), (error) => finish('error', error))
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => {
      finish('timeout', timeoutError(timeoutMs))
    }, timeoutMs)
  })
}

function terminate(handle) {
  if (handle === null || handle === undefined || typeof handle.terminate !== 'function') return
  try {
    handle.terminate()
  } catch {
    // The child is already gone; retention of created worktrees is unchanged.
  }
}

function timeoutError(timeoutMs) {
  const error = new Error(`worktree command did not finish within ${timeoutMs}ms`)
  error.code = 'timeout'
  return error
}

function abortError() {
  const error = new Error('worktree command was aborted')
  error.code = 'aborted'
  return error
}

function isAbortSignal(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
}

function isInterrupted(result) {
  return result?.timedOut === true || result?.aborted === true
}

function interruptionCode(result) {
  return result?.timedOut === true ? 'timeout' : 'aborted'
}

function interruptedReason(result, prefix) {
  const detail = failureDetail(result)
  return detail === '' ? prefix : `${prefix}: ${detail}`
}

function readCollected(reader) {
  if (reader === null || reader === undefined || typeof reader.readFrom !== 'function') return ''
  try {
    const read = reader.readFrom(0)
    return typeof read?.text === 'string' ? read.text : ''
  } catch {
    return ''
  }
}

function processFailure(fallbackCode, reason, result, extra = {}) {
  const detail = failureDetail(result)
  const message = detail === '' ? reason : `${reason}: ${detail}`
  const error = new Error(message)
  error.code = classifyFailure(fallbackCode, result)
  error.extra = {
    ...extra,
    ...(Number.isInteger(result?.exitCode) ? { exitCode: result.exitCode } : {}),
  }
  return error
}

function classifyFailure(fallbackCode, result) {
  if (result?.timedOut === true) return 'timeout'
  if (result?.aborted === true) return 'aborted'
  const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
  if (/a branch named .* already exists/i.test(text)) return 'branch-conflict'
  if (/already exists|already registered|already checked out/i.test(text)) return 'path-conflict'
  if (result?.error !== undefined) return 'git-error'
  return fallbackCode
}

function failureDetail(result) {
  if (result === null || result === undefined) return ''
  if (result.error !== undefined) return describeError(result.error)
  const text = result.stderr.trim() !== '' ? result.stderr.trim() : result.stdout.trim()
  return text === '' ? '' : truncate(text, REASON_BYTES)
}

function describeError(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function truncate(value, limit) {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function parseWorktreeList(text) {
  const entries = []
  let current = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line === '') {
      if (current !== null) entries.push(current)
      current = null
    } else if (line.startsWith('worktree ')) {
      if (current !== null) entries.push(current)
      current = { path: line.slice('worktree '.length) }
    } else if (current !== null && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length)
    }
  }
  if (current !== null) entries.push(current)
  return entries
}

class GitCommandError extends Error {
  constructor(code, message, result) {
    super(message)
    this.name = 'GitCommandError'
    this.code = code
    this.result = result
  }
}
