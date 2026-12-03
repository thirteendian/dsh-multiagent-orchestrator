// 验收冻结/复核机制测试：用临时 git fixture 演练 freezecript 与独立 verifier。
//
// 覆盖：
//   - freeze exit 0，manifest 哈希可由测试独立复算；
//   - verify pass 且不修改受保护树、不改写 manifest；
//   - 源码、测试、验收脚本、未跟踪文件、删除文件篡改 → round_invalid 非零；
//   - 命令失败 → command_failed，与 round_invalid 区分；
//   - 命令执行中修改受保护树 → 结束后校验捕获；
//   - 符号链接指向仓库外 → 拒绝冻结 / 复核作废；
//   - stdout/stderr/退出码落盘；受保护树排除 reports/dist 等。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FREEZE = join(ROOT, 'scripts/acceptance-freeze.mjs')
const VERIFY = join(ROOT, 'scripts/verify-round.mjs')

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'reports', 'coverage', 'test-output'])
const IGNORED_FILES = new Set(['.DS_Store'])

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

async function runNode(script, args, options = {}) {
  try {
    const result = await execFileAsync(process.execPath, [script, ...args], {
      cwd: options.cwd ?? ROOT,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...options.env },
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      signal: error.signal ?? null,
    }
  }
}

async function git(dir, args) {
  return execFileAsync('git', ['-C', dir, ...args], { maxBuffer: 16 * 1024 * 1024 })
}

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dma-acceptance-test-'))
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, 'test'), { recursive: true })
  await mkdir(join(dir, 'scripts'), { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '0.0.0', private: true }, null, 2)}\n`)
  await writeFile(join(dir, 'src/a.js'), 'export const value = 1\n')
  await writeFile(join(dir, 'test/a.test.js'), '// fixture test placeholder\n')
  await writeFile(join(dir, 'scripts/echo.mjs'), "process.stdout.write('stdout-ok\\n')\nprocess.stderr.write('stderr-ok\\n')\n")
  await writeFile(
    join(dir, 'scripts/fail.mjs'),
    "process.stdout.write('fail-stdout\\n')\nprocess.stderr.write('fail-stderr\\n')\nprocess.exitCode = 3\n",
  )
  await writeFile(
    join(dir, 'scripts/mutate.mjs'),
    "import { writeFileSync } from 'node:fs'\nwriteFileSync('src/a.js', 'export const value = 999\\n')\n",
  )
  await git(dir, ['init', '-q'])
  await git(dir, ['add', '-A'])
  await git(dir, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init'])
  // dirty baseline：一个 tracked 修改 + 一个未跟踪文件（冻结必须接受 dirty 树）。
  await writeFile(join(dir, 'src/a.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'notes.txt'), 'untracked baseline\n')
  return dir
}

async function freeze(fixture, { round = 'fixture-round', commands = [], frozenBy = 'fixture-runner' } = {}) {
  const out = join(fixture, 'reports/acceptance', round)
  const args = ['--round', round, '--out', out, '--root', fixture, '--frozen-by', frozenBy]
  for (const command of commands) args.push('--command', command)
  const result = await runNode(FREEZE, args)
  return { result, out, manifestPath: join(out, 'manifest.json') }
}

async function verify(manifestPath) {
  return runNode(VERIFY, ['--manifest', manifestPath])
}

async function readManifest(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

/** 与 manifest 相同的聚合算法，但由测试独立实现（不导入脚本的期望）。 */
async function snapshotTree(root) {
  const files = []
  async function walk(dir, rel) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        await walk(join(dir, entry.name), relPath)
        continue
      }
      if (entry.isFile()) {
        if (IGNORED_FILES.has(entry.name)) continue
        files.push({ path: relPath, type: 'file', sha256: sha256(await readFile(join(dir, entry.name))), link: '' })
        continue
      }
      throw new Error(`fixture 意外出现非普通文件：${relPath}`)
    }
  }
  await walk(root, '')
  files.sort((left, right) => (left.path < right.path ? -1 : 1))
  const aggregate = createHash('sha256')
  for (const entry of files) aggregate.update(`${entry.path}\0${entry.type}\0${entry.sha256}\0${entry.link}\n`)
  return { files, treeSha256: aggregate.digest('hex') }
}

async function latestReport(out) {
  const runsDir = join(out, 'runs')
  const runs = (await readdir(runsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  const reports = []
  for (const run of runs) {
    try {
      reports.push(JSON.parse(await readFile(join(runsDir, run.name, 'report.json'), 'utf8')))
    } catch {
      // 未完成的 run 没有 report。
    }
  }
  reports.sort((left, right) => (String(left.finishedAt) < String(right.finishedAt) ? -1 : 1))
  return reports.at(-1)
}

function cleanup(t, dir) {
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
}

test('freeze 输出可独立复算的 manifest（dirty 基线 + commit + diff + untracked）', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result, manifestPath } = await freeze(fixture)
  assert.equal(result.code, 0, result.stderr)
  const manifest = await readManifest(manifestPath)

  assert.equal(manifest.format, 'dsh-acceptance-manifest')
  assert.equal(manifest.version, 1)
  assert.equal(manifest.round, 'fixture-round')
  assert.equal(manifest.frozenBy, 'fixture-runner')
  assert.match(manifest.frozenAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(manifest.baseline.commit, /^[0-9a-f]{40}$/)
  assert.equal(manifest.baseline.available, true)
  assert.equal(manifest.baseline.dirty, true)
  assert.match(manifest.baseline.diff.sha256, /^[0-9a-f]{64}$/)
  assert.match(manifest.environment.node, /^v\d+/)
  assert.ok(['unknown', 'string'].includes(typeof manifest.environment.dshDesktop))
  assert.deepEqual(
    manifest.commands.map((entry) => entry.command),
    ['npm test', 'npm run check'],
  )
  assert.equal(manifest.commands[0].expect, 'exit 0')
  assert.match(manifest.expected.passSignal, /exitCode=0/)

  const untrackedPaths = manifest.baseline.untracked.files.map((entry) => entry.path)
  assert.ok(untrackedPaths.includes('notes.txt'), `untracked 应含 notes.txt，实际 ${untrackedPaths.join(',')}`)
  const notesSha = sha256(await readFile(join(fixture, 'notes.txt')))
  assert.equal(
    manifest.baseline.untracked.files.find((entry) => entry.path === 'notes.txt').sha256,
    notesSha,
  )

  const independent = await snapshotTree(fixture)
  assert.equal(manifest.protected.treeSha256, independent.treeSha256, 'manifest 树哈希应可由测试独立复算')
  assert.equal(manifest.protected.fileCount, independent.files.length)
  const manifestPairs = manifest.protected.files.map((entry) => `${entry.path}:${entry.sha256}`).sort()
  const independentPairs = independent.files.map((entry) => `${entry.path}:${entry.sha256}`).sort()
  assert.deepEqual(manifestPairs, independentPairs)

  const recomputed = createHash('sha256')
  for (const entry of manifest.protected.files.slice().sort((left, right) => (left.path < right.path ? -1 : 1))) {
    recomputed.update(`${entry.path}\0${entry.type}\0${entry.sha256}\0${entry.link ?? ''}\n`)
  }
  assert.equal(recomputed.digest('hex'), manifest.protected.treeSha256)
})

test('verify pass：命令只跑一次、日志落盘、不改受保护树与 manifest', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/echo.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)

  // 排除目录里的产物（dist/coverage/test-output/reports）不得影响判定。
  await mkdir(join(fixture, 'dist'), { recursive: true })
  await writeFile(join(fixture, 'dist/generated.js'), '// build artifact\n')
  await mkdir(join(fixture, 'coverage'), { recursive: true })
  await writeFile(join(fixture, 'coverage/lcov.info'), 'coverage\n')

  const manifestBytes = await readFile(manifestPath)
  const before = await snapshotTree(fixture)
  const verifyResult = await verify(manifestPath)
  assert.equal(verifyResult.code, 0, verifyResult.stderr)
  const report = await latestReport(out)
  assert.equal(report.status, 'pass')
  assert.equal(report.exitCode, 0)
  assert.equal(report.commands.length, 1)
  assert.equal(report.commands[0].exitCode, 0)
  assert.equal(report.commands[0].timedOut, false)
  assert.equal(report.precheck.ok, true)
  assert.equal(report.postcheck.ok, true)
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBytes.toString('utf8'), 'verify 不得改写 manifest')
  assert.deepEqual(await snapshotTree(fixture), before, 'verify 不得修改受保护树')

  const stdout = await readFile(report.commands[0].stdoutPath, 'utf8')
  const stderr = await readFile(report.commands[0].stderrPath, 'utf8')
  assert.equal(stdout, 'stdout-ok\n')
  assert.equal(stderr, 'stderr-ok\n')
  assert.equal(report.commands[0].stdoutSha256, sha256(stdout))
  assert.equal(report.commands[0].stderrSha256, sha256(stderr))
})

test('源码被篡改 → round_invalid 非零，且命令不再执行', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/echo.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)
  await writeFile(join(fixture, 'src/a.js'), 'export const value = 3\n')

  const verifyResult = await verify(manifestPath)
  assert.equal(verifyResult.code, 2, verifyResult.stderr)
  const report = await latestReport(out)
  assert.equal(report.status, 'round_invalid')
  assert.equal(report.exitCode, 2)
  assert.equal(report.commands.length, 0, '预检失败不应执行任何验收命令')
  assert.ok(report.reasons.join('\n').includes('src/a.js'), report.reasons.join('\n'))
})

test('测试文件或验收脚本被篡改同样作废', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/echo.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)
  const originalTest = await readFile(join(fixture, 'test/a.test.js'))

  await writeFile(join(fixture, 'test/a.test.js'), '// tampered test\n')
  assert.equal((await verify(manifestPath)).code, 2)
  assert.ok((await latestReport(out)).reasons.join('\n').includes('test/a.test.js'))

  await writeFile(join(fixture, 'test/a.test.js'), originalTest)
  await writeFile(join(fixture, 'scripts/echo.mjs'), "process.stdout.write('tampered\\n')\n")
  assert.equal((await verify(manifestPath)).code, 2)
  assert.ok((await latestReport(out)).reasons.join('\n').includes('scripts/echo.mjs'))
})

test('新增未跟踪文件、删除受保护文件均作废', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/echo.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)

  await writeFile(join(fixture, 'src/new-module.js'), 'export const injected = true\n')
  assert.equal((await verify(manifestPath)).code, 2)
  let reasons = (await latestReport(out)).reasons.join('\n')
  assert.ok(reasons.includes('新增未跟踪文件'), reasons)
  assert.ok(reasons.includes('src/new-module.js'), reasons)

  await rm(join(fixture, 'src/new-module.js'))
  await rm(join(fixture, 'src/a.js'))
  assert.equal((await verify(manifestPath)).code, 2)
  reasons = (await latestReport(out)).reasons.join('\n')
  assert.ok(reasons.includes('删除'), reasons)
  assert.ok(reasons.includes('src/a.js'), reasons)
})

test('命令失败是 command_failed（exit 1），与 round_invalid 区分', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, {
    commands: ['node scripts/fail.mjs', 'node scripts/echo.mjs'],
  })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)

  const verifyResult = await verify(manifestPath)
  assert.equal(verifyResult.code, 1, verifyResult.stderr)
  const report = await latestReport(out)
  assert.equal(report.status, 'command_failed')
  assert.equal(report.exitCode, 1)
  assert.equal(report.precheck.ok, true)
  assert.equal(report.postcheck.ok, true)
  assert.equal(report.commands.length, 2, '失败后不跳过后续命令，也不重试')
  assert.equal(report.commands[0].exitCode, 3)
  assert.equal(report.commands[1].exitCode, 0)
  assert.ok(report.commands[0].stderrTail.includes('fail-stderr'))
  assert.ok((await readFile(report.commands[0].stdoutPath, 'utf8')).includes('fail-stdout'))
  assert.ok(report.reasons.join('\n').includes('验收命令失败'))
})

test('命令执行期间修改受保护树 → 结束后校验捕获 round_invalid', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/mutate.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)

  const verifyResult = await verify(manifestPath)
  assert.equal(verifyResult.code, 2, verifyResult.stderr)
  const report = await latestReport(out)
  assert.equal(report.status, 'round_invalid')
  assert.equal(report.commands[0].exitCode, 0)
  assert.ok(report.postcheck.changes.changed.some((entry) => entry.path === 'src/a.js'), JSON.stringify(report.postcheck))
})

test('符号链接指向仓库外：冻结拒绝，复核作废', async (t) => {
  const fixture = await makeFixture()
  cleanup(t, fixture)
  const outside = await mkdtemp(join(tmpdir(), 'dma-acceptance-outside-'))
  cleanup(t, outside)
  await writeFile(join(outside, 'secret.txt'), 'outside secret\n')

  const { result: freezeResult, out, manifestPath } = await freeze(fixture, { commands: ['node scripts/echo.mjs'] })
  assert.equal(freezeResult.code, 0, freezeResult.stderr)

  await symlink(join(outside, 'secret.txt'), join(fixture, 'src/escape.txt'))
  const verifyResult = await verify(manifestPath)
  assert.equal(verifyResult.code, 2, verifyResult.stderr)
  const report = await latestReport(out)
  assert.equal(report.status, 'round_invalid')
  assert.ok(report.reasons.join('\n').includes('符号链接'), report.reasons.join('\n'))

  const rejected = await freeze(fixture, { round: 'escape-round' })
  assert.notEqual(rejected.result.code, 0)
  assert.ok(rejected.result.stderr.includes('符号链接'), rejected.result.stderr)
  await assert.rejects(readFile(join(rejected.out, 'manifest.json')), '越界链接不应产出 manifest')
})
