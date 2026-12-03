#!/usr/bin/env node
// 独立 verifier：读取冻结后的 manifest，先校验当前树，再逐条执行命令，结束后再校验。
//
// 契约（NEXT-REFACTOR-PLAN.md §8.6）：
//   1. 命令执行前校验当前树与 manifest 一致；
//   2. 每条命令只执行一次，stdout/stderr/退出码落到 round 目录；
//   3. 结束后再次校验；
//   4. 任何受保护文件变化（含未跟踪文件、删除、符号链接越界）→ 非零 + round_invalid；
//   5. 不修改源码、不自动修复、不重试、不跳过失败。
//
// 只读是契约 + hash 证明，不是 OS 权限：verifier 仍在 workspace-write sandbox 中，
// 用前后树哈希、baseline commit/diff/untracked 对比、git status 与 diff --check 留证。
//
// 退出码：0 pass；1 command_failed；2 round_invalid；3 manifest 非法/用法/运行错误。
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  MANIFEST_FORMAT,
  MANIFEST_VERSION,
  UsageError,
  assertRoundLocation,
  buildEnvironment,
  collectProtected,
  gitSnapshot,
  hashFile,
  runGit,
  sha256Buffer,
  treeHash,
} from './acceptance-freeze.mjs'

const REPORT_FORMAT = 'dsh-acceptance-verify-report'
const REPORT_VERSION = 1
const EXIT = { pass: 0, command_failed: 1, round_invalid: 2 }
const TAIL_LIMIT = 4000
const SHA256 = /^[0-9a-f]{64}$/

function usage() {
  return [
    '用法：node scripts/verify-round.mjs --manifest <path/to/manifest.json>',
    '',
    '读取冻结 manifest，前后校验受保护树并逐条执行验收命令；',
    'stdout/stderr/退出码/报告写入 manifest 所在 round 目录的 runs/<run-id>/。',
  ].join('\n')
}

function parseArgv(argv) {
  const options = { help: false, positionals: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (!arg.startsWith('--')) {
      options.positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    const take = () => {
      if (inline !== undefined) return inline
      const next = argv[(index += 1)]
      if (next === undefined) throw new UsageError(`--${key} 缺少值`)
      return next
    }
    if (key === 'manifest') {
      options.manifest = take()
      continue
    }
    throw new UsageError(`未知参数 --${key}`)
  }
  return options
}

function failManifest(message) {
  throw new UsageError(`manifest 非法：${message}`)
}

/** 校验 manifest 的结构与自洽性（files 重新聚合必须等于 treeSha256）。 */
function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object') failManifest('不是对象')
  if (manifest.format !== MANIFEST_FORMAT) failManifest(`format 应为 ${MANIFEST_FORMAT}`)
  if (manifest.version !== MANIFEST_VERSION) failManifest(`version 应为 ${MANIFEST_VERSION}`)
  if (typeof manifest.round !== 'string' || manifest.round.trim() === '') failManifest('缺少 round')
  if (typeof manifest.root !== 'string' || !isAbsolute(manifest.root)) failManifest('root 必须是绝对路径')
  if (manifest.protected === null || typeof manifest.protected !== 'object') failManifest('缺少 protected')
  if (!SHA256.test(String(manifest.protected.treeSha256 ?? ''))) failManifest('protected.treeSha256 不是 sha256')
  if (!Array.isArray(manifest.protected.files) || manifest.protected.files.length === 0) {
    failManifest('protected.files 不能为空')
  }
  const seen = new Set()
  for (const entry of manifest.protected.files) {
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string' || entry.path === '') {
      failManifest('protected.files 存在非法条目')
    }
    if (entry.path.startsWith('/') || entry.path.includes('..')) failManifest(`protected.files 路径非法：${entry.path}`)
    if (seen.has(entry.path)) failManifest(`protected.files 重复路径：${entry.path}`)
    seen.add(entry.path)
    if (entry.sha256 !== null && !SHA256.test(String(entry.sha256 ?? ''))) {
      failManifest(`protected.files sha256 非法：${entry.path}`)
    }
  }
  if (treeHash(manifest.protected.files) !== manifest.protected.treeSha256) {
    failManifest('protected.treeSha256 与逐文件哈希不一致（manifest 被改写或生成器不一致）')
  }
  if (manifest.baseline === null || typeof manifest.baseline !== 'object') failManifest('缺少 baseline')
  if (manifest.baseline.available === true) {
    if (!/^[0-9a-f]{40}$/.test(String(manifest.baseline.commit ?? ''))) failManifest('baseline.commit 非法')
    if (manifest.baseline.diff?.sha256 !== null && !SHA256.test(String(manifest.baseline.diff?.sha256 ?? ''))) {
      failManifest('baseline.diff.sha256 非法')
    }
    if (!SHA256.test(String(manifest.baseline.untracked?.sha256 ?? ''))) failManifest('baseline.untracked.sha256 非法')
  }
  if (!Array.isArray(manifest.commands) || manifest.commands.length === 0) failManifest('commands 不能为空')
  const commands = manifest.commands.map((raw, index) => {
    const command = typeof raw === 'string' ? raw : raw?.command
    if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) {
      failManifest(`commands[${index}] 非法`)
    }
    const timeoutMs = typeof raw === 'object' && Number.isFinite(raw?.timeoutMs) && raw.timeoutMs > 0 ? raw.timeoutMs : null
    return { index: index + 1, command, timeoutMs, expect: raw?.expect ?? 'exit 0' }
  })
  if (manifest.environment !== undefined && typeof manifest.environment !== 'object') {
    failManifest('environment 必须是对象')
  }
  return commands
}

/** 逐文件比较；返回 added / removed / changed，供失败证据定位。 */
function compareProtected(expected, actual) {
  const expectedMap = new Map(expected.files.map((entry) => [entry.path, entry]))
  const actualMap = new Map(actual.files.map((entry) => [entry.path, entry]))
  const added = []
  const removed = []
  const changed = []
  for (const [path, entry] of actualMap) {
    const before = expectedMap.get(path)
    if (before === undefined) added.push({ path, sha256: entry.sha256 ?? null })
    else if ((before.sha256 ?? null) !== (entry.sha256 ?? null) || (before.link ?? null) !== (entry.link ?? null)) {
      changed.push({ path, expected: before.sha256 ?? null, actual: entry.sha256 ?? null })
    }
  }
  for (const path of expectedMap.keys()) {
    if (!actualMap.has(path)) removed.push({ path })
  }
  return { added, removed, changed, treeSha256: actual.treeSha256 }
}

function describePaths(entries, limit = 5) {
  const names = entries.slice(0, limit).map((entry) => entry.path)
  return entries.length > limit ? `${names.join(', ')} 等 ${entries.length} 个` : names.join(', ')
}

/**
 * 一次前后校验共用的检查：受保护树、baseline commit/diff/untracked。
 * 返回可序列化的证据对象；任何采集失败按 round_invalid 处理。
 */
async function inspect(rootReal, manifest) {
  const result = { ok: true, reasons: [], changes: null }
  try {
    const tree = await collectProtected(rootReal)
    const git = await gitSnapshot(rootReal)
    result.actual = {
      commit: git.commit,
      gitAvailable: git.available,
      diffSha256: git.diff.sha256,
      untrackedSha256: git.untracked.sha256,
      treeSha256: tree.treeSha256,
      fileCount: tree.fileCount,
      statusPorcelainSha256: git.statusPorcelainSha256,
    }
    const changes = compareProtected(manifest.protected, tree)
    result.changes = changes
    if (changes.added.length > 0) result.reasons.push(`受保护树新增文件：${describePaths(changes.added)}`)
    if (changes.removed.length > 0) result.reasons.push(`受保护树删除文件：${describePaths(changes.removed)}`)
    if (changes.changed.length > 0) result.reasons.push(`受保护文件内容变化：${describePaths(changes.changed)}`)
    if (
      changes.added.length === 0 &&
      changes.removed.length === 0 &&
      changes.changed.length === 0 &&
      tree.treeSha256 !== manifest.protected.treeSha256
    ) {
      result.reasons.push('受保护树聚合哈希变化（逐文件未见差异，可能算法/排序不一致）')
    }

    const baseline = manifest.baseline
    if (baseline.available === true) {
      if (!git.available) {
        result.reasons.push('baseline 冻结于 git 仓库，但当前目录已不是可读 git 仓库')
      } else {
        if (git.commit !== baseline.commit) {
          result.reasons.push(`baseline commit 变化：${baseline.commit} → ${git.commit}`)
        }
        if (baseline.diff?.sha256 !== null && git.diff.sha256 !== baseline.diff.sha256) {
          result.reasons.push('未提交 diff 哈希变化（tracked 文件被重新编辑或暂存状态改变）')
        }
        if (git.untracked.sha256 !== baseline.untracked?.sha256) {
          const expectedPaths = Array.isArray(baseline.untracked?.files)
            ? baseline.untracked.files.map((entry) => entry.path)
            : []
          const actualPaths = git.untracked.files.map((entry) => entry.path)
          const added = actualPaths.filter((path) => !expectedPaths.includes(path))
          const removed = expectedPaths.filter((path) => !actualPaths.includes(path))
          // 路径集合相同但内容变了：仍按内容哈希判 invalid。
          if (added.length === 0 && removed.length === 0) {
            result.reasons.push('未跟踪文件内容哈希变化')
          } else {
            if (added.length > 0) result.reasons.push(`新增未跟踪文件：${added.slice(0, 5).join(', ')}`)
            if (removed.length > 0) result.reasons.push(`未跟踪文件消失：${removed.slice(0, 5).join(', ')}`)
          }
        }
      }
    }
  } catch (error) {
    result.ok = false
    result.reasons.push(`受保护树采集失败：${error.message}`)
  }
  if (result.reasons.length > 0) result.ok = false
  return result
}

function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

function slug(value) {
  const text = String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return text.slice(0, 60) === '' ? 'command' : text.slice(0, 60)
}

function createTail(limit = TAIL_LIMIT) {
  let text = ''
  return {
    push(chunk) {
      if (text.length >= limit) return
      text += chunk.toString('utf8').slice(0, limit - text.length)
    },
    value() {
      return text
    },
  }
}

function streamClosed(stream) {
  if (stream.closed) return Promise.resolve()
  return new Promise((resolvePromise) => stream.once('close', resolvePromise))
}

function killTree(child) {
  if (!child.pid) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
  } catch {
    // 进程组可能已退出；下面对单进程再补一次 SIGKILL。
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已退出。
  }
}

/** 执行一条命令一次；stdout/stderr 直接落盘，返回退出码、日志路径与哈希。 */
async function runCommand(entry, { rootReal, runDir }) {
  const startedAt = new Date()
  const prefix = `${String(entry.index).padStart(2, '0')}-${slug(entry.command)}`
  const stdoutPath = join(runDir, `${prefix}.stdout.log`)
  const stderrPath = join(runDir, `${prefix}.stderr.log`)
  const stdoutStream = createWriteStream(stdoutPath)
  const stderrStream = createWriteStream(stderrPath)
  const stdoutTail = createTail()
  const stderrTail = createTail()

  const outcome = await new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(entry.command, {
        cwd: rootReal,
        shell: true,
        detached: process.platform !== 'win32',
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      try {
        stdoutStream.end()
        stderrStream.end()
      } catch {
        // 流可能已关闭。
      }
      resolvePromise({ exitCode: null, signal: null, timedOut: false, spawnError: error.message })
      return
    }

    let settled = false
    let timedOut = false
    const timer =
      entry.timeoutMs && Number.isFinite(entry.timeoutMs)
        ? setTimeout(() => {
            timedOut = true
            killTree(child)
          }, entry.timeoutMs)
        : null

    if (child.stdout) {
      child.stdout.on('data', (chunk) => stdoutTail.push(chunk))
      child.stdout.pipe(stdoutStream)
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => stderrTail.push(chunk))
      child.stderr.pipe(stderrStream)
    }

    const settle = async (exitCode, signal, spawnError) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      await Promise.all([streamClosed(stdoutStream), streamClosed(stderrStream)])
      resolvePromise({ exitCode, signal, timedOut, spawnError })
    }

    child.on('error', (error) => {
      try {
        stdoutStream.end()
        stderrStream.end()
      } catch {
        // 流可能已关闭。
      }
      void settle(null, null, error.message)
    })
    child.on('close', (exitCode, signal) => {
      void settle(exitCode, signal, null)
    })
  })

  const stdoutHash = await hashFile(stdoutPath).catch(() => ({ sha256: null, size: 0 }))
  const stderrHash = await hashFile(stderrPath).catch(() => ({ sha256: null, size: 0 }))
  const durationMs = Date.now() - startedAt.getTime()
  const ok = !outcome.timedOut && !outcome.spawnError && outcome.exitCode === 0
  return {
    index: entry.index,
    command: entry.command,
    expect: entry.expect,
    timeoutMs: entry.timeoutMs,
    startedAt: startedAt.toISOString(),
    durationMs,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    spawnError: outcome.spawnError ?? null,
    ok,
    stdoutPath,
    stdoutSha256: stdoutHash.sha256,
    stdoutBytes: stdoutHash.size,
    stdoutTail: stdoutTail.value(),
    stderrPath,
    stderrSha256: stderrHash.sha256,
    stderrBytes: stderrHash.size,
    stderrTail: stderrTail.value(),
  }
}

async function writeReport(reportPath, report) {
  const tmpPath = `${reportPath}.tmp-${process.pid}`
  await writeFile(tmpPath, `${JSON.stringify(report, null, 2)}\n`)
  await rename(tmpPath, reportPath)
}

async function main() {
  const options = parseArgv(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return 0
  }
  if (options.positionals.length > 0) throw new UsageError(`未知位置参数：${options.positionals.join(' ')}`)
  if (!options.manifest) throw new UsageError('缺少 --manifest <path/to/manifest.json>')

  const manifestAbs = resolve(options.manifest)
  let manifestBytes
  try {
    manifestBytes = await readFile(manifestAbs)
  } catch {
    throw new UsageError(`manifest 不存在：${manifestAbs}`)
  }
  const manifestSha256 = sha256Buffer(manifestBytes)
  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new UsageError('manifest 不是合法 JSON')
  }
  const commands = validateManifest(manifest)

  const rootReal = await realpathOrThrow(manifest.root)
  const roundDir = await realpathOrThrow(dirname(manifestAbs))
  assertRoundLocation(rootReal, roundDir, 'manifest 所在目录')

  const startedAt = new Date()
  const runId = `${compactStamp(startedAt)}-${process.pid}`
  const runDir = join(roundDir, 'runs', runId)
  await mkdir(runDir, { recursive: true })
  const reportPath = join(runDir, 'report.json')

  const precheck = await inspect(rootReal, manifest)
  const gitBefore = await gitSnapshot(rootReal).catch((error) => ({ error: error.message }))

  const baseReport = {
    format: REPORT_FORMAT,
    version: REPORT_VERSION,
    round: manifest.round,
    manifest: { path: manifestAbs, sha256: manifestSha256 },
    root: rootReal,
    environment: buildEnvironment(),
    startedAt: startedAt.toISOString(),
  }

  if (!precheck.ok) {
    const finishedAt = new Date()
    const report = {
      ...baseReport,
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      status: 'round_invalid',
      exitCode: EXIT.round_invalid,
      reasons: precheck.reasons,
      precheck,
      postcheck: null,
      commands: [],
      git: { before: gitBefore, after: null, diffCheck: null },
      writes: [reportPath],
    }
    await writeReport(reportPath, report)
    console.error(`[verify-round] round=${manifest.round} status=round_invalid exit=${EXIT.round_invalid}`)
    for (const reason of precheck.reasons) console.error(`[verify-round] ${reason}`)
    console.error(`[verify-round] 报告=${reportPath}`)
    return EXIT.round_invalid
  }

  const commandRecords = []
  for (const entry of commands) {
    const record = await runCommand(entry, { rootReal, runDir })
    commandRecords.push(record)
    console.log(
      `[verify-round] command[${entry.index}] exit=${String(record.exitCode)} timedOut=${String(record.timedOut)} ${entry.command}`,
    )
  }

  const postcheck = await inspect(rootReal, manifest)
  const gitAfter = await gitSnapshot(rootReal).catch((error) => ({ error: error.message }))
  const diffCheck = runGit(rootReal, ['diff', '--check'])
  const diffCheckRecord = {
    exitCode: diffCheck.status,
    ok: diffCheck.ok,
    outputTail: `${diffCheck.stdout}${diffCheck.stderr}`.slice(-2000),
  }

  let manifestChanged = false
  try {
    manifestChanged = sha256Buffer(await readFile(manifestAbs)) !== manifestSha256
  } catch {
    manifestChanged = true
  }

  const reasons = [...postcheck.reasons]
  if (manifestChanged) reasons.push('验收期间 manifest 本身发生变化（冻结输入被改写）')
  const invalid = reasons.length > 0
  const failed = commandRecords.filter((record) => !record.ok)
  if (!invalid) {
    for (const record of failed) {
      reasons.push(
        `验收命令失败：${record.command}（exit=${String(record.exitCode)}${record.timedOut ? '，timeout' : ''}${record.spawnError ? `，${record.spawnError}` : ''}）`,
      )
    }
    if (!diffCheck.ok) reasons.push('git diff --check 非零：存在空白错误或不可解析 diff')
  }
  const status = invalid ? 'round_invalid' : failed.length > 0 || !diffCheck.ok ? 'command_failed' : 'pass'
  const exitCode = EXIT[status]
  const finishedAt = new Date()

  const writes = [reportPath]
  for (const record of commandRecords) writes.push(record.stdoutPath, record.stderrPath)

  const report = {
    ...baseReport,
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status,
    exitCode,
    reasons,
    precheck,
    postcheck,
    commands: commandRecords,
    git: {
      before: gitBefore,
      after: gitAfter,
      diffCheck: diffCheckRecord,
    },
    writes,
  }
  await writeReport(reportPath, report)

  console.log(`[verify-round] round=${manifest.round} status=${status} exit=${exitCode} report=${reportPath}`)
  if (reasons.length > 0) for (const reason of reasons) console.error(`[verify-round] ${reason}`)
  return exitCode
}

async function realpathOrThrow(target) {
  try {
    return await realpath(target)
  } catch {
    throw new UsageError(`路径不存在：${target}`)
  }
}

const isMain = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url : false
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[verify-round] ${error.message}`)
      process.exitCode = 3
    })
}

export { compareProtected, validateManifest }
