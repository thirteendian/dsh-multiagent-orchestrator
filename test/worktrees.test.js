import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createWorktreeManager } from '../src/worktrees.js'

const REPO = '/repo/main'
const BASE = '0123456789abcdef0123456789abcdef01234567'
const POOL = `${REPO}/.agents/worktrees`

const TASKS = [
  { name: 'task-a', writeScope: ['src/a'] },
  { name: 'task-b', writeScope: ['src/b'] },
]

function reader(text) {
  return {
    readFrom: () => ({ text, nextOffset: Buffer.byteLength(text), lossy: false }),
  }
}

/** Strip the plugin's `git -c ... -c ... [--work-tree <root>]` prefix. */
function commandArgs(argv) {
  let rest = argv.slice(1)
  while (rest[0] === '-c') rest = rest.slice(2)
  if (rest[0] === '--work-tree') rest = rest.slice(2)
  return rest
}

function addCalls(calls) {
  return calls.filter((call) => {
    if (call.argv[0] !== 'git') return false
    const args = commandArgs(call.argv)
    return args[0] === 'worktree' && args[1] === 'add'
  })
}

function branchOfAdd(call) {
  const args = commandArgs(call.argv)
  return args[args.indexOf('-b') + 1]
}

/**
 * Fully mocked `subprocess` service. No directory is created and no Git process
 * runs; responses are routed from argv so tests do not depend on call order.
 */
function makeSubprocess(options = {}) {
  const calls = []
  const terminated = []
  const existingBranches = new Set(options.existingBranches ?? [])
  const config = {
    root: options.root ?? REPO,
    baseCommit: options.baseCommit ?? BASE,
    baseExit: options.baseExit ?? 0,
    baseStderr: options.baseStderr ?? '',
    dirty: options.dirty ?? '',
    refFormatExit: options.refFormatExit ?? 0,
    failAddFor: options.failAddFor ?? null,
    failAddStderr: options.failAddStderr ?? "fatal: '/repo/main/.agents/worktrees/task-b' already exists",
    failResetFor: options.failResetFor ?? null,
    failPrepare: options.failPrepare ?? null,
    filters: options.filters ?? undefined,
    worktreeList: options.worktreeList
      ?? `worktree ${REPO}\nHEAD ${BASE}\nbranch refs/heads/main\n`,
  }

  return {
    calls,
    terminated,
    spawn(spec) {
      calls.push(spec)
      if (typeof options.onSpawn === 'function') options.onSpawn(spec)
      let exitCode = 0
      let stdout = ''
      let stderr = ''

      if (spec.argv[0] !== 'git') {
        if (config.failPrepare !== null) {
          exitCode = 1
          stderr = config.failPrepare
        }
      } else {
        const args = commandArgs(spec.argv)
        const command = args[0]
        if (command === 'rev-parse' && args.includes('--show-toplevel')) {
          stdout = `${config.root}\n`
        } else if (command === 'rev-parse' && args.includes('--verify')) {
          exitCode = config.baseExit
          stdout = config.baseExit === 0 ? `${config.baseCommit}\n` : ''
          stderr = config.baseStderr
        } else if (command === 'status') {
          stdout = config.dirty
        } else if (command === 'worktree' && args[1] === 'list') {
          stdout = config.worktreeList
        } else if (command === 'check-ref-format') {
          exitCode = config.refFormatExit
        } else if (command === 'show-ref') {
          const branch = args[args.length - 1].replace('refs/heads/', '')
          exitCode = existingBranches.has(branch) ? 0 : 1
        } else if (command === 'worktree' && args[1] === 'add') {
          const branch = branchOfAdd(spec)
          if (config.failAddFor === branch) {
            exitCode = 1
            stderr = config.failAddStderr
          }
        } else if (command === 'config') {
          stdout = config.filters ?? ''
          exitCode = config.filters === undefined ? 1 : 0
        } else if (command === 'reset') {
          const branch = options.branchFromPath ?? null
          if (config.failResetFor !== null
            && (config.failResetFor === true || config.failResetFor === branch || spec.cwd.endsWith(`/${config.failResetFor}`))) {
            exitCode = 1
            stderr = 'fatal: could not reset'
          }
        }
      }

      const collected = { stdout: reader(stdout), stderr: reader(stderr) }
      if (typeof options.hang === 'function' && options.hang(spec)) {
        return {
          collected,
          done: new Promise(() => {}),
          terminate() {
            terminated.push(spec)
          },
        }
      }
      return { collected, done: Promise.resolve({ exitCode }) }
    },
  }
}

function setup(options = {}, deps = {}) {
  const subprocess = makeSubprocess(options)
  const manager = createWorktreeManager(null, { subprocess, ...deps })
  return { manager, subprocess }
}

test('creates one worktree per task from the same committed base and keeps the root cwd', async () => {
  const { manager, subprocess } = setup()
  const before = process.cwd()

  const value = await manager.createBatch({ repoRoot: REPO, baseRef: 'HEAD', tasks: TASKS })

  assert.equal(process.cwd(), before)
  assert.equal(value.ok, true)
  assert.equal(value.status, 'created')
  assert.equal(value.baseCommit, BASE)
  assert.deepEqual(value.results.map((result) => result.status), ['created', 'created'])
  assert.deepEqual(value.results.map((result) => result.branch), ['task-a', 'task-b'])
  assert.deepEqual(value.results.map((result) => result.path), [
    `${POOL}/task-a`,
    `${POOL}/task-b`,
  ])
  assert.ok(value.results.every((result) => result.baseCommit === BASE))

  assert.equal(subprocess.calls.filter((call) => (
    call.argv.includes('--verify') && commandArgs(call.argv)[0] === 'rev-parse'
  )).length, 1)
  const adds = addCalls(subprocess.calls)
  assert.equal(adds.length, 2)
  assert.ok(adds.every((call) => call.argv[call.argv.length - 1] === BASE))
  assert.ok(subprocess.calls.every((call) => typeof call.cwd === 'string' && call.cwd.length > 0))
  assert.ok(subprocess.calls.every((call) => call.cwd !== before))

  const resets = subprocess.calls.filter((call) => commandArgs(call.argv)[0] === 'reset')
  assert.deepEqual(resets.map((call) => call.cwd).sort(), [`${POOL}/task-a`, `${POOL}/task-b`].sort())

  const commandLog = subprocess.calls.map((call) => call.argv.join(' ')).join('\n')
  assert.doesNotMatch(commandLog, /(^|\s)fetch(\s|$)/m)
  assert.doesNotMatch(commandLog, /(^|\s)merge(\s|$)/m)
  assert.doesNotMatch(commandLog, /cherry-pick/)
  assert.doesNotMatch(commandLog, /worktree remove/)
  assert.doesNotMatch(commandLog, /branch -D/)

  const diagnostics = manager.diagnostics()
  assert.equal(diagnostics.batchCount, 1)
  assert.equal(diagnostics.batches[0].status, 'created')
  assert.equal(diagnostics.batches[0].results.length, 2)
})

test('requires at least two independent tasks and issues no git command otherwise', async () => {
  const { manager, subprocess } = setup()

  const value = await manager.createBatch({
    repoRoot: REPO,
    tasks: [{ name: 'only-task', writeScope: ['src/only'] }],
  })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'insufficient-tasks')
  assert.equal(subprocess.calls.length, 0)
  assert.equal(value.results.length, 1)
  assert.equal(value.results[0].status, 'rejected')
  assert.equal(value.results[0].code, 'insufficient-tasks')
})

test('rejects overlapping write scopes and the same file owned by two tasks', async () => {
  const { manager, subprocess } = setup()

  const nested = await manager.createBatch({
    repoRoot: REPO,
    tasks: [
      { name: 'task-a', writeScope: ['src/shared'] },
      { name: 'task-b', writeScope: ['src/shared/inner.js'] },
    ],
  })
  assert.equal(nested.ok, false)
  assert.equal(nested.code, 'write-scope-conflict')
  assert.ok(nested.results.every((result) => result.code === 'write-scope-conflict'))

  const sameFile = await manager.createBatch({
    repoRoot: REPO,
    tasks: [
      { name: 'task-a', writeScope: ['src/file.js'] },
      { name: 'task-b', writeScope: ['src/file.js'] },
    ],
  })
  assert.equal(sameFile.code, 'write-scope-conflict')
  assert.equal(subprocess.calls.length, 0)
})

test('rejects empty, absolute, traversal and dot-segment write scopes', async () => {
  const { manager, subprocess } = setup()
  const invalidScopes = ['', '/etc/passwd', '../escape', 'src/../escape', 'a//b', 'src/./x', 'src\\x', 'a:b']

  for (const scope of invalidScopes) {
    const value = await manager.createBatch({
      repoRoot: REPO,
      tasks: [
        { name: 'task-a', writeScope: [scope] },
        { name: 'task-b', writeScope: ['src/b'] },
      ],
    })
    assert.equal(value.ok, false, `scope ${JSON.stringify(scope)} must be rejected`)
    assert.equal(value.code, 'invalid-write-scope', `scope ${JSON.stringify(scope)}`)
  }

  const duplicate = await manager.createBatch({
    repoRoot: REPO,
    tasks: [
      { name: 'task-a', writeScope: ['src/a', 'src/a'] },
      { name: 'task-b', writeScope: ['src/b'] },
    ],
  })
  assert.equal(duplicate.code, 'invalid-write-scope')

  const empty = await manager.createBatch({
    repoRoot: REPO,
    tasks: [
      { name: 'task-a', writeScope: [] },
      { name: 'task-b', writeScope: ['src/b'] },
    ],
  })
  assert.equal(empty.code, 'invalid-write-scope')
  assert.equal(subprocess.calls.length, 0)
})

test('rejects shared integration files and report directories', async () => {
  const { manager, subprocess } = setup()
  const sharedScopes = ['index.js', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'reports/E2E.md', '.git/config']

  for (const scope of sharedScopes) {
    const value = await manager.createBatch({
      repoRoot: REPO,
      tasks: [
        { name: 'task-a', writeScope: [scope] },
        { name: 'task-b', writeScope: ['src/b'] },
      ],
    })
    assert.equal(value.ok, false, `scope ${JSON.stringify(scope)} must be rejected`)
    assert.equal(value.code, 'shared-write-scope', `scope ${JSON.stringify(scope)}`)
  }
  assert.equal(subprocess.calls.length, 0)
})

test('rejects unsafe task names and duplicate task names before running git', async () => {
  const { manager, subprocess } = setup()

  for (const name of ['../escape', '-danger']) {
    const value = await manager.createBatch({
      repoRoot: REPO,
      tasks: [
        { name, writeScope: ['src/a'] },
        { name: 'task-b', writeScope: ['src/b'] },
      ],
    })
    assert.equal(value.code, 'invalid-task', `name ${JSON.stringify(name)}`)
  }

  const duplicated = await manager.createBatch({
    repoRoot: REPO,
    tasks: [
      { name: 'task-a', writeScope: ['src/a'] },
      { name: 'task-a', writeScope: ['src/b'] },
    ],
  })
  assert.equal(duplicated.code, 'duplicate-task-name')
  assert.equal(subprocess.calls.length, 0)
})

test('rejects a task name that Git itself rejects', async () => {
  const { manager, subprocess } = setup({ refFormatExit: 1 })

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'invalid-branch')
  assert.ok(value.results.every((result) => result.code === 'invalid-branch'))
  assert.equal(addCalls(subprocess.calls).length, 0)
})

test('rejects a baseline with uncommitted tracked changes', async () => {
  const { manager, subprocess } = setup({ dirty: ' M src/a.js\n' })

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'dirty-baseline')
  assert.equal(value.baseCommit, BASE)
  assert.ok(value.results.every((result) => result.code === 'dirty-baseline'))
  assert.equal(addCalls(subprocess.calls).length, 0)
})

test('rejects an invalid base ref instead of creating from an unknown commit', async () => {
  const { manager, subprocess } = setup({
    baseExit: 128,
    baseStderr: 'fatal: Needed a single revision\n',
  })

  const value = await manager.createBatch({ repoRoot: REPO, baseRef: 'missing-ref', tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'invalid-base')
  assert.match(value.reason, /missing-ref/)
  assert.equal(addCalls(subprocess.calls).length, 0)
})

test('rejects an existing branch and a registered worktree path before creating anything', async () => {
  const branchConflict = setup({ existingBranches: ['task-b'] })
  const branchValue = await branchConflict.manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  assert.equal(branchValue.ok, false)
  assert.equal(branchValue.code, 'branch-conflict')
  assert.equal(branchValue.results[1].code, 'branch-conflict')
  assert.equal(branchValue.results[0].code, 'batch-rejected')
  assert.equal(addCalls(branchConflict.subprocess.calls).length, 0)

  const pathConflict = setup({
    worktreeList: [
      `worktree ${REPO}`,
      `HEAD ${BASE}`,
      'branch refs/heads/main',
      '',
      `worktree ${POOL}/task-a`,
      `HEAD ${BASE}`,
      'branch refs/heads/someone-else',
      '',
    ].join('\n'),
  })
  const pathValue = await pathConflict.manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  assert.equal(pathValue.ok, false)
  assert.equal(pathValue.code, 'path-conflict')
  assert.equal(pathValue.results[0].code, 'path-conflict')
  assert.equal(addCalls(pathConflict.subprocess.calls).length, 0)
})

test('keeps partial worktrees when a later task fails and never cleans up or retries', async () => {
  const tasks = [
    { name: 'task-a', writeScope: ['src/a'] },
    { name: 'task-b', writeScope: ['src/b'] },
    { name: 'task-c', writeScope: ['src/c'] },
  ]
  const { manager, subprocess } = setup({
    failAddFor: 'task-b',
    failAddStderr: 'fatal: could not create work tree dir: No such file or directory',
  })

  const value = await manager.createBatch({ repoRoot: REPO, tasks })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'create-failed')
  assert.deepEqual(value.results.map((result) => result.status), ['created', 'rejected', 'rejected'])
  assert.equal(value.results[0].path, `${POOL}/task-a`)
  assert.equal(value.results[1].code, 'create-failed')
  assert.equal(value.results[1].retained, true)
  assert.equal(value.results[1].branch, 'task-b')
  assert.equal(value.results[2].code, 'not-started-after-failure')

  const addedBranches = addCalls(subprocess.calls).map(branchOfAdd)
  assert.deepEqual(addedBranches, ['task-a', 'task-b'])
  const commandLog = subprocess.calls.map((call) => call.argv.join(' ')).join('\n')
  assert.doesNotMatch(commandLog, /worktree remove/)
  assert.doesNotMatch(commandLog, /branch -D/)
  assert.doesNotMatch(commandLog, /rm -/)

  assert.equal(manager.diagnostics().batches[0].status, 'partial')
  assert.equal(manager.diagnostics().batches[0].results[0].status, 'created')
})

test('classifies a reset failure as checkout-failed and retains the new checkout', async () => {
  const { manager, subprocess } = setup({ failResetFor: 'task-b' })

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'checkout-failed')
  assert.equal(value.results[0].status, 'created')
  assert.equal(value.results[1].code, 'checkout-failed')
  assert.equal(value.results[1].retained, true)
  assert.equal(value.results[1].path, `${POOL}/task-b`)
  assert.doesNotMatch(subprocess.calls.map((call) => call.argv.join(' ')).join('\n'), /worktree remove|branch -D/)
})

test('reports a missing subprocess service as an explicit rejection', async () => {
  const manager = createWorktreeManager(null, {})

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'subprocess-unavailable')
  assert.ok(value.results.every((result) => result.code === 'subprocess-unavailable'))
})

test('accepts the subprocess service through scope and validates the worktree directory', async () => {
  const subprocess = makeSubprocess()
  const manager = createWorktreeManager({ subprocess })

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  assert.equal(value.ok, true)

  assert.throws(
    () => createWorktreeManager(null, { subprocess, directory: '../outside' }),
    /relative path/,
  )
})

test('dispose clears memory and never deletes a created worktree', async () => {
  const { manager, subprocess } = setup()
  await manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  const callsBeforeDispose = subprocess.calls.length

  assert.equal(manager.diagnostics().batchCount, 1)
  manager.dispose()

  assert.deepEqual(manager.diagnostics(), { disposed: true, batchCount: 0, batches: [] })
  const afterDispose = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  assert.equal(afterDispose.code, 'disposed')
  assert.equal(subprocess.calls.length, callsBeforeDispose)
  assert.deepEqual(manager.diagnostics(), { disposed: true, batchCount: 0, batches: [] })

  const commandLog = subprocess.calls.map((call) => call.argv.join(' ')).join('\n')
  assert.doesNotMatch(commandLog, /worktree remove/)
  assert.doesNotMatch(commandLog, /branch -D/)
})

test('uses the current runtime executable instead of assuming a PATH "node"', async () => {
  const { manager, subprocess } = setup()
  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, true)
  const prepare = subprocess.calls.find((call) => call.argv[0] !== 'git')
  assert.ok(prepare, 'the directory-preparation child must run through subprocess')
  assert.equal(prepare.argv[0], process.execPath)
  assert.notEqual(prepare.argv[0], 'node')
})

test('requires an explicit env capability to launch Electron as Node', async () => {
  const capable = setup({}, { electron: true, subprocessEnv: true })
  const value = await capable.manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, true)
  const prepare = capable.subprocess.calls.find((call) => call.argv[0] !== 'git')
  assert.equal(prepare.argv[0], process.execPath)
  assert.deepEqual(prepare.env, { ELECTRON_RUN_AS_NODE: '1' })

  const incapable = setup({}, { electron: true })
  const rejected = await incapable.manager.createBatch({ repoRoot: REPO, tasks: TASKS })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'subprocess-env-unsupported')
  assert.match(rejected.reason, /ELECTRON_RUN_AS_NODE/)
  assert.equal(incapable.subprocess.calls.length, 0)
})

test('rejects unsupported platforms before running any command', async () => {
  const { manager, subprocess } = setup({}, { platform: 'win32' })
  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'unsupported-platform')
  assert.match(value.reason, /POSIX/)
  assert.equal(subprocess.calls.length, 0)
})

test('disables configured clean, smudge, and process filters for the reset pass', async () => {
  const { manager, subprocess } = setup({ filters: 'filter.probe.smudge\0filter.probe.required\0' })
  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS })

  assert.equal(value.ok, true)
  const query = subprocess.calls.find((call) => (
    call.argv[0] === 'git' && commandArgs(call.argv)[0] === 'config'
  ))
  assert.ok(query)
  assert.ok(query.argv.includes('--get-regexp'))
  const resets = subprocess.calls.filter((call) => (
    call.argv[0] === 'git' && commandArgs(call.argv)[0] === 'reset'
  ))
  assert.equal(resets.length, 2)
  for (const call of resets) {
    assert.equal(call.env.GIT_CONFIG_COUNT, '4')
    assert.equal(call.env.GIT_CONFIG_KEY_0, 'filter.probe.clean')
    assert.equal(call.env.GIT_CONFIG_VALUE_0, '')
    assert.equal(call.env.GIT_CONFIG_KEY_1, 'filter.probe.smudge')
    assert.equal(call.env.GIT_CONFIG_VALUE_1, '')
    assert.equal(call.env.GIT_CONFIG_KEY_2, 'filter.probe.process')
    assert.equal(call.env.GIT_CONFIG_VALUE_2, '')
    assert.equal(call.env.GIT_CONFIG_KEY_3, 'filter.probe.required')
    assert.equal(call.env.GIT_CONFIG_VALUE_3, 'false')
  }
})

test('times out a hung command, keeps created worktrees, and starts nothing later', async () => {
  const { manager, subprocess } = setup({
    hang: (spec) => spec.argv[0] === 'git'
      && commandArgs(spec.argv)[0] === 'worktree'
      && commandArgs(spec.argv)[1] === 'add'
      && commandArgs(spec.argv).includes('task-b'),
  }, { timeoutMs: 25 })
  const tasks = [...TASKS, { name: 'task-c', writeScope: ['src/c'] }]

  const value = await manager.createBatch({ repoRoot: REPO, tasks })

  assert.equal(value.ok, false)
  assert.equal(value.status, 'partial')
  assert.equal(value.code, 'timeout')
  assert.match(value.reason, /25ms/)
  assert.deepEqual(value.results.map((result) => result.status), ['created', 'rejected', 'rejected'])
  assert.equal(value.results[0].path, `${POOL}/task-a`)
  assert.equal(value.results[1].code, 'timeout')
  assert.equal(value.results[2].code, 'not-started-after-failure')

  assert.equal(subprocess.terminated.length, 1)
  assert.ok(subprocess.terminated[0].argv.includes('task-b'))
  assert.equal(addCalls(subprocess.calls).length, 2)
  const commandLog = subprocess.calls.map((call) => call.argv.join(' ')).join('\n')
  assert.doesNotMatch(commandLog, /worktree remove|(^|\s)merge(\s|$)|cherry-pick|branch -D|(^|\s)fetch(\s|$)/m)
})

test('rejects an already-aborted request before spawning anything', async () => {
  const { manager, subprocess } = setup({}, { timeoutMs: 1000 })
  const controller = new AbortController()
  controller.abort()

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS, signal: controller.signal })

  assert.equal(value.status, 'rejected')
  assert.equal(value.code, 'aborted')
  assert.ok(value.results.every((result) => result.code === 'aborted'))
  assert.equal(subprocess.calls.length, 0)
})

test('terminates a running command when the request signal aborts', async () => {
  const controller = new AbortController()
  const { manager, subprocess } = setup({
    onSpawn: (spec) => {
      if (spec.argv[0] === 'git' && commandArgs(spec.argv)[0] === 'status') controller.abort()
    },
    hang: (spec) => spec.argv[0] === 'git' && commandArgs(spec.argv)[0] === 'status',
  }, { timeoutMs: 1000 })

  const value = await manager.createBatch({ repoRoot: REPO, tasks: TASKS, signal: controller.signal })

  assert.equal(value.status, 'rejected')
  assert.equal(value.code, 'aborted')
  assert.ok(value.results.every((result) => result.code === 'aborted'))
  assert.equal(subprocess.terminated.length, 1)
  assert.ok(subprocess.calls.length >= 3)
  assert.ok(subprocess.calls.every((call) => call.signal === controller.signal))
  assert.equal(addCalls(subprocess.calls).length, 0)
})
