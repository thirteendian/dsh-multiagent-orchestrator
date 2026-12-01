import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createWorktreeManager } from '../src/worktrees.js'

const FIXTURE_PREFIX = 'dsh-worktrees-real-'
const COLLECT_BYTES = 64 * 1024

/**
 * Real `scope.subprocess` adapter over `node:child_process`, matching the
 * service shape used by the product code: `spawn({ argv, cwd })` returns
 * `{ done, collected, terminate }`, and `done` resolves to `{ exitCode }`.
 * Only this test file is allowed to import `node:child_process`/`node:fs`.
 */
function makeRealSubprocess() {
  const calls = []
  return {
    calls,
    spawn({ argv, cwd, env, signal }) {
      calls.push({
        argv: [...argv],
        cwd,
        env: env === undefined ? undefined : { ...env },
        signal,
      })
      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: env === undefined ? process.env : { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      })
      const capture = { stdout: '', stderr: '', outBytes: 0, errBytes: 0, lossy: { stdout: false, stderr: false } }
      child.stdout.on('data', (chunk) => {
        capture.outBytes += chunk.length
        const room = COLLECT_BYTES - Buffer.byteLength(capture.stdout)
        if (room <= 0) {
          capture.lossy.stdout = true
          return
        }
        capture.stdout += chunk.toString('utf8', 0, Math.min(chunk.length, room))
        if (chunk.length > room) capture.lossy.stdout = true
      })
      child.stderr.on('data', (chunk) => {
        capture.errBytes += chunk.length
        const room = COLLECT_BYTES - Buffer.byteLength(capture.stderr)
        if (room <= 0) {
          capture.lossy.stderr = true
          return
        }
        capture.stderr += chunk.toString('utf8', 0, Math.min(chunk.length, room))
        if (chunk.length > room) capture.lossy.stderr = true
      })
      const done = new Promise((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
      })
      return {
        done,
        collected: {
          stdout: {
            readFrom: () => ({ text: capture.stdout, nextOffset: capture.outBytes, lossy: capture.lossy.stdout }),
          },
          stderr: {
            readFrom: () => ({ text: capture.stderr, nextOffset: capture.errBytes, lossy: capture.lossy.stderr }),
          },
        },
        terminate: () => child.kill('SIGTERM'),
      }
    },
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function createFixture(t) {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), FIXTURE_PREFIX))
  t.after(async () => {
    // Only remove this test's own mkdtemp directory under os.tmpdir().
    const real = fs.realpathSync(fixtureRoot)
    const tmpRoot = fs.realpathSync(os.tmpdir())
    assert.equal(path.dirname(real), tmpRoot, 'fixture must be a direct child of the real os.tmpdir()')
    assert.ok(path.basename(real).startsWith(FIXTURE_PREFIX), 'fixture must carry this test\'s unique prefix')
    assert.ok(real.startsWith(`${tmpRoot}${path.sep}`), 'fixture must stay under os.tmpdir()')
    await fs.promises.rm(real, { recursive: true, force: true })
    assert.equal(fs.existsSync(real), false, 'fixture cleanup must remove the temporary repository')
  })

  const repo = path.join(fixtureRoot, 'repo')
  fs.mkdirSync(path.join(repo, 'src/a'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'src/b'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src/a/module.js'), "export const a = 'base'\n")
  fs.writeFileSync(path.join(repo, 'src/b/module.js'), "export const b = 'base'\n")
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=probe\n')
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'worktree-test@example.invalid'])
  git(repo, ['config', 'user.name', 'Worktree Test'])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'base commit'])
  // A configured smudge filter would rewrite every checkout unless the reset
  // pass disables clean/smudge/process filters through the command environment.
  git(repo, ['config', 'filter.probe.clean', 'cat'])
  git(repo, ['config', 'filter.probe.smudge', "sed 's/^/SMUDGED /'"])
  git(repo, ['config', 'filter.probe.required', 'true'])
  return { fixtureRoot, repo, base: git(repo, ['rev-parse', 'HEAD']) }
}

test('real createBatch isolates two worktrees on one base commit without touching the main checkout', async (t) => {
  const { fixtureRoot, repo, base } = createFixture(t)
  assert.ok(fixtureRoot.startsWith(os.tmpdir()))
  const subprocess = makeRealSubprocess()
  const manager = createWorktreeManager(null, { subprocess })
  const rootCwd = process.cwd()
  const mainHeadBefore = git(repo, ['rev-parse', 'HEAD'])
  assert.equal(mainHeadBefore, base)

  const value = await manager.createBatch({
    repoRoot: repo,
    baseRef: 'HEAD',
    tasks: [
      { name: 'task-a', writeScope: ['src/a'] },
      { name: 'task-b', writeScope: ['src/b'] },
    ],
  })

  assert.equal(value.ok, true, value.reason ?? 'createBatch should succeed on a clean committed base')
  assert.equal(value.baseCommit, base)
  assert.deepEqual(value.results.map((result) => result.status), ['created', 'created'])
  assert.equal(process.cwd(), rootCwd, 'the root process cwd must not change')

  const [a, b] = value.results
  for (const result of [a, b]) {
    assert.equal(result.baseCommit, base)
    assert.ok(fs.statSync(result.path).isDirectory(), `${result.path} must exist`)
    assert.equal(git(result.path, ['rev-parse', 'HEAD']), base)
    assert.equal(git(repo, ['rev-parse', '--verify', `refs/heads/${result.branch}`]), base)
    assert.equal(git(result.path, ['rev-parse', '--abbrev-ref', 'HEAD']), result.branch)
    assert.equal(fs.readFileSync(path.join(result.path, 'shared.txt'), 'utf8'), 'base\n',
      'the configured smudge filter must not rewrite the checkout')
  }
  assert.ok(subprocess.calls.some((call) => (
    call.argv[0] === process.execPath && call.argv.includes('--input-type=module')
  )), 'the directory child must run through the current runtime executable')
  assert.ok(subprocess.calls.every((call) => call.argv[0] !== 'node'),
    'the manager must not depend on a node command in PATH')
  const resets = subprocess.calls.filter((call) => call.argv.includes('reset'))
  assert.equal(resets.length, 2)
  assert.ok(resets.every((call) => call.env?.GIT_CONFIG_COUNT === '4'),
    'each reset must disable the configured filter driver through its environment')
  assert.equal(git(repo, ['rev-parse', 'HEAD']), base, 'main branch must stay on the base commit')
  assert.equal(git(repo, ['branch', '--show-current']), 'main')

  // Each worktree writes and commits independently.
  fs.appendFileSync(path.join(a.path, 'src/a/module.js'), "export const a2 = 'changed in a'\n")
  git(a.path, ['add', 'src/a/module.js'])
  git(a.path, ['commit', '-m', 'change a'])
  const shaA = git(a.path, ['rev-parse', 'HEAD'])
  assert.notEqual(shaA, base)

  fs.appendFileSync(path.join(b.path, 'src/b/module.js'), "export const b2 = 'changed in b'\n")
  git(b.path, ['add', 'src/b/module.js'])
  git(b.path, ['commit', '-m', 'change b'])
  const shaB = git(b.path, ['rev-parse', 'HEAD'])
  assert.notEqual(shaB, base)
  assert.notEqual(shaA, shaB)

  // The main checkout is not auto-merged/cherry-picked into.
  assert.equal(git(repo, ['rev-parse', 'HEAD']), base, 'main HEAD must not include worktree commits')
  assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/task-a']), shaA)
  assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/task-b']), shaB)
  assert.equal(fs.readFileSync(path.join(repo, 'src/a/module.js'), 'utf8'), "export const a = 'base'\n")
  assert.equal(fs.readFileSync(path.join(repo, 'src/b/module.js'), 'utf8'), "export const b = 'base'\n")
  const notAncestor = spawnSync('git', ['merge-base', '--is-ancestor', shaA, 'HEAD'], { cwd: repo })
  assert.notEqual(notAncestor.status, 0, 'main must not contain the task-a commit')
  assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']), '')

  // dispose only drops memory: the real checkouts and branches stay on disk.
  manager.dispose()
  assert.deepEqual(manager.diagnostics(), { disposed: true, batchCount: 0, batches: [] })
  assert.ok(fs.existsSync(a.path), 'dispose must not delete worktree a')
  assert.ok(fs.existsSync(b.path), 'dispose must not delete worktree b')
  assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/task-a']), shaA)
  assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/task-b']), shaB)
  assert.equal(git(repo, ['rev-parse', 'HEAD']), base)
})
