#!/usr/bin/env node
// 验收冻结：把「这一轮要验什么」固化成 reports/acceptance/<round>/manifest.json。
//
// 为什么需要它：实现和 review 完成前冻结最终验收资产没有意义；实现后冻结 manifest，
// 独立 verifier 才能只读地证明「我跑的命令」和「根看到的树」是同一份输入。冻结不要求
// clean tree：当前 dirty 工作树就是基线，commit、未提交 diff、未跟踪文件三者同时入证。
//
// 冻结内容：
//   - baseline（commit / 未提交 diff 哈希 / 未跟踪文件内容哈希 / git status）；
//   - 受保护树逐文件哈希 + 聚合树哈希（源码、测试、验收脚本、文档、未跟踪文件；
//     排除 .git、node_modules、dist、reports、coverage、test-output 与 .DS_Store）；
//   - 公共验收命令、超时、预期 pass 信号与失败处理；
//   - Node、OS、DSH Desktop（不可得写 unknown）、冻结时间/冻结人/round id。
//
// 安全边界：manifest 与日志只能写到仓库外或受保护树排除目录内；符号链接解析到仓库外
// 直接拒绝，避免 verifier 被一个链接读穿工作区。
//
// 退出码：0 成功；1 冻结失败（哈希/链接/git 证据不可得）；3 用法错误。
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MANIFEST_FORMAT = 'dsh-acceptance-manifest'
export const MANIFEST_VERSION = 1
export const EXCLUDED_DIRS = ['coverage', 'dist', 'node_modules', 'reports', 'test-output', '.git']
export const EXCLUDED_FILE_NAMES = ['.DS_Store']
export const DEFAULT_COMMANDS = ['npm test', 'npm run check']
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

const ROUND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SHA256 = /^[0-9a-f]{64}$/

export class UsageError extends Error {}

export function toPosix(value) {
  return String(value).split(sep).join('/')
}

export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sha256Buffer(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** 流式哈希一个普通文件；不把大文件整体读进内存。 */
export async function hashFile(abs) {
  const hash = createHash('sha256')
  let size = 0
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(abs)
    stream.on('data', (chunk) => {
      size += chunk.length
      hash.update(chunk)
    })
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })
  return { sha256: hash.digest('hex'), size }
}

/** 相对仓库根的路径是否位于受保护树之外。 */
export function isExcludedPath(relPath) {
  const parts = toPosix(relPath).split('/').filter(Boolean)
  if (parts.length === 0) return false
  if (parts.some((part) => EXCLUDED_DIRS.includes(part))) return true
  return EXCLUDED_FILE_NAMES.includes(parts[parts.length - 1])
}

/** 解析尚不存在的路径：对最近的存在祖先取 realpath，再拼回缺失段。 */
export async function canonicalize(abs) {
  const missing = []
  let current = abs
  for (;;) {
    try {
      const real = await realpath(current)
      return missing.length === 0 ? real : join(real, ...missing.slice().reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return abs
      missing.push(basename(current))
      current = parent
    }
  }
}

/** 聚合树哈希算法（docs/ACCEPTANCE.md 与测试按同一算法独立复算）。 */
export function treeHash(entries) {
  const hash = createHash('sha256')
  const sorted = entries.slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  for (const entry of sorted) {
    hash.update(`${entry.path}\0${entry.type ?? 'file'}\0${entry.sha256 ?? ''}\0${entry.link ?? ''}\n`)
  }
  return hash.digest('hex')
}

async function symlinkEntry(rootReal, abs, relPath) {
  let target
  try {
    target = await realpath(abs)
  } catch {
    throw new Error(`符号链接无法解析（可能悬空），拒绝冻结：${relPath}`)
  }
  const within = target === rootReal || target.startsWith(`${rootReal}${sep}`)
  if (!within) throw new Error(`符号链接指向仓库外，拒绝冻结：${relPath} → ${target}`)
  const targetStat = await stat(target)
  const link = toPosix(relative(rootReal, target))
  if (targetStat.isDirectory()) {
    return { path: toPosix(relPath), type: 'symlink', link, sha256: null, size: 0 }
  }
  if (targetStat.isFile()) {
    const { sha256, size } = await hashFile(target)
    return { path: toPosix(relPath), type: 'symlink', link, sha256, size }
  }
  throw new Error(`符号链接目标不是普通文件或目录，拒绝冻结：${relPath}`)
}

/**
 * 采集受保护树：默认覆盖仓库内源码、测试、验收脚本、文档及未跟踪文件；
 * 排除目录按任意层级匹配，符号链接不得指向仓库外。
 */
export async function collectProtected(rootDir) {
  const rootReal = await realpath(rootDir)
  const files = []

  async function walk(absDir, relDir) {
    const entries = await readdir(absDir, { withFileTypes: true })
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.includes(entry.name)) continue
        await walk(join(absDir, entry.name), relPath)
        continue
      }
      if (entry.isFile()) {
        if (EXCLUDED_FILE_NAMES.includes(entry.name)) continue
        const { sha256, size } = await hashFile(join(absDir, entry.name))
        files.push({ path: relPath, type: 'file', sha256, size })
        continue
      }
      if (entry.isSymbolicLink()) {
        files.push(await symlinkEntry(rootReal, join(absDir, entry.name), relPath))
        continue
      }
      throw new Error(`不支持的条目类型，拒绝冻结：${relPath}`)
    }
  }

  await walk(rootReal, '')
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return {
    root: rootReal,
    excludes: [...EXCLUDED_DIRS.map((dir) => `${dir}/`), ...EXCLUDED_FILE_NAMES],
    algorithm: 'sha256 of sorted lines `<path>\\0<type>\\0<sha256>\\0<link>\\n`',
    fileCount: files.length,
    treeSha256: treeHash(files),
    files,
  }
}

function runGitBuffer(rootDir, args) {
  const result = spawnSync('git', ['-C', rootDir, ...args], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) return { ok: false, status: null, stdout: Buffer.alloc(0), stderr: result.error.message }
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: (result.stderr ?? Buffer.alloc(0)).toString('utf8'),
  }
}

/** 供 verify 复用：文本模式的 git 调用，不抛异常。 */
export function runGit(rootDir, args) {
  const result = spawnSync('git', ['-C', rootDir, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) return { ok: false, status: null, stdout: '', stderr: result.error.message }
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

async function hashUntrackedEntry(rootReal, relPath) {
  const abs = join(rootReal, relPath)
  const info = await lstat(abs)
  if (info.isSymbolicLink()) return symlinkEntry(rootReal, abs, relPath)
  if (!info.isFile()) throw new Error(`未跟踪条目不是普通文件，拒绝冻结：${relPath}`)
  const { sha256, size } = await hashFile(abs)
  return { path: toPosix(relPath), type: 'file', sha256, size }
}

/**
 * git 证据：commit、未提交 diff 哈希（含 staged）、未跟踪文件（排除受保护树排除目录）。
 * 非 git 仓库时 available=false，树哈希仍可独立验收。
 */
export async function gitSnapshot(rootDir) {
  const rootReal = await realpath(rootDir)
  const head = runGitBuffer(rootReal, ['rev-parse', 'HEAD'])
  const available = head.ok
  if (!available) {
    return {
      available: false,
      reason: (head.stderr || 'not a git repository').split('\n')[0].trim(),
      commit: null,
      branch: null,
      dirty: null,
      statusPorcelainSha256: null,
      statusPorcelain: null,
      diff: { sha256: null, bytes: 0, algorithm: 'sha256(git diff HEAD --binary)' },
      untracked: { count: 0, sha256: sha256Text(''), files: [] },
    }
  }

  const branch = runGitBuffer(rootReal, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const status = runGitBuffer(rootReal, ['status', '--porcelain=v1', '-z'])
  const statusPorcelain = status.ok ? status.stdout.toString('utf8') : null
  const diff = runGitBuffer(rootReal, ['diff', 'HEAD', '--binary'])
  const untrackedList = runGitBuffer(rootReal, ['ls-files', '--others', '--exclude-standard', '-z'])
  const names = untrackedList.ok
    ? untrackedList.stdout
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .filter((name) => !isExcludedPath(name))
        .sort()
    : []

  const untrackedFiles = []
  for (const name of names) untrackedFiles.push(await hashUntrackedEntry(rootReal, name))
  const untrackedSha256 = sha256Text(
    untrackedFiles.map((entry) => `${entry.path}\0${entry.sha256 ?? ''}\0${entry.link ?? ''}\n`).join(''),
  )

  return {
    available: true,
    commit: head.stdout.toString('utf8').trim(),
    branch: branch.ok ? branch.stdout.toString('utf8').trim() : null,
    dirty: statusPorcelain !== null ? statusPorcelain.length > 0 : null,
    statusPorcelain,
    statusPorcelainSha256: statusPorcelain !== null ? sha256Text(statusPorcelain) : null,
    diff: {
      sha256: diff.ok ? sha256Buffer(diff.stdout) : null,
      bytes: diff.ok ? diff.stdout.length : 0,
      algorithm: 'sha256(git diff HEAD --binary)',
    },
    untracked: { count: untrackedFiles.length, sha256: untrackedSha256, files: untrackedFiles },
  }
}

export function buildEnvironment() {
  const dshDesktop =
    process.env.DSH_DESKTOP_VERSION ?? process.env.DSH_APP_VERSION ?? process.env.DSH_VERSION ?? 'unknown'
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    os: { type: os.type(), release: os.release() },
    dshDesktop,
    dshProfile: process.env.DSH_PROFILE ?? 'unknown',
  }
}

async function readPackageInfo(rootDir) {
  try {
    const parsed = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'))
    return { name: typeof parsed.name === 'string' ? parsed.name : null, version: parsed.version ?? null }
  } catch {
    return null
  }
}

/** manifest/日志目录只能落在仓库外或受保护树排除目录内，避免自己把自己算成变更。 */
export function assertRoundLocation(rootReal, targetAbs, label) {
  const rel = toPosix(relative(rootReal, targetAbs))
  if (rel === '') throw new UsageError(`${label} 不能是仓库根目录`)
  const outside = rel === '..' || rel.startsWith('../') || isAbsolute(rel)
  if (!outside && !isExcludedPath(rel)) {
    throw new UsageError(
      `${label} 位于受保护树内（${rel}）：请放在仓库外，或放在 reports/ 等排除目录，避免冻结/日志本身触发 round_invalid`,
    )
  }
}

export function parseFreezeArgv(argv) {
  const options = { help: false, commands: [], positionals: [] }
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
    switch (key) {
      case 'round':
        options.round = take()
        break
      case 'out':
        options.out = take()
        break
      case 'root':
        options.root = take()
        break
      case 'frozen-by':
        options.frozenBy = take()
        break
      case 'timeout-ms':
        options.timeoutMs = Number(take())
        break
      case 'command':
        options.commands.push(take())
        break
      default:
        throw new UsageError(`未知参数 --${key}`)
    }
  }
  return options
}

function usage() {
  return [
    '用法：node scripts/acceptance-freeze.mjs --round <round-id> [--out <dir>] [选项]',
    '',
    '  --round <id>        必填，本轮验收 id（只允许字母、数字、点、下划线、连字符）',
    '  --out <dir>         输出目录，默认 reports/acceptance/<round>',
    '  --root <dir>        仓库根，默认 git toplevel 或当前目录',
    '  --frozen-by <who>   冻结人，默认 $USER 或 unknown',
    '  --command <cmd>     覆盖默认公共命令，可重复；默认 npm test、npm run check',
    '  --timeout-ms <n>    每条命令超时，默认 30 分钟',
  ].join('\n')
}

function gitTopLevel(dir) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

async function main() {
  const options = parseFreezeArgv(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return 0
  }
  if (!options.round) throw new UsageError('缺少 --round <round-id>')
  if (!ROUND_ID.test(options.round) || options.round.includes('..')) {
    throw new UsageError(`--round 非法：${options.round}（只允许字母、数字、点、下划线、连字符，且不能含 ..）`)
  }
  if (options.positionals.length > 0) throw new UsageError(`未知位置参数：${options.positionals.join(' ')}`)

  const rootInput = options.root ? resolve(options.root) : resolve(gitTopLevel(process.cwd()) ?? process.cwd())
  let rootReal
  try {
    rootReal = await realpath(rootInput)
  } catch {
    throw new UsageError(`--root 不存在：${rootInput}`)
  }

  const outAbs = await canonicalize(options.out ? resolve(options.out) : join(rootReal, 'reports/acceptance', options.round))
  assertRoundLocation(rootReal, outAbs, '--out')

  const rawCommands = options.commands.length > 0 ? options.commands : DEFAULT_COMMANDS
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  const commands = rawCommands.map((command, index) => {
    if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) {
      throw new UsageError('--command 不能为空字符串')
    }
    return { index: index + 1, command, expect: 'exit 0', timeoutMs }
  })

  const protectedTree = await collectProtected(rootReal)
  const baseline = await gitSnapshot(rootReal)
  const pkg = await readPackageInfo(rootReal)
  const frozenAt = new Date().toISOString()
  const frozenBy = options.frozenBy ?? process.env.USER ?? 'unknown'

  const manifest = {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    round: options.round,
    frozenAt,
    frozenBy,
    root: rootReal,
    tool: { name: 'scripts/acceptance-freeze.mjs', argv: process.argv.slice(2) },
    package: pkg,
    baseline,
    protected: {
      excludes: protectedTree.excludes,
      algorithm: protectedTree.algorithm,
      fileCount: protectedTree.fileCount,
      treeSha256: protectedTree.treeSha256,
      files: protectedTree.files,
    },
    commands,
    environment: buildEnvironment(),
    expected: {
      passSignal: '每条命令 exitCode=0，且验收前后受保护树、baseline commit/diff/untracked 与 manifest 一致',
      failureHandling:
        '命令非零记 command_failed；受保护文件变化、未跟踪文件变化或 baseline 变化记 round_invalid；不重试、不自动修复、不跳过失败',
    },
  }

  await mkdir(outAbs, { recursive: true })
  const manifestPath = join(outAbs, 'manifest.json')
  const tmpPath = `${manifestPath}.tmp-${process.pid}`
  await writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`)
  await rename(tmpPath, manifestPath)

  console.log(
    `[acceptance-freeze] round=${options.round} files=${manifest.protected.fileCount} tree=${manifest.protected.treeSha256.slice(0, 12)}… baseline=${baseline.commit ? baseline.commit.slice(0, 12) : 'none'} dirty=${String(baseline.dirty)}`,
  )
  console.log(`[acceptance-freeze] manifest=${manifestPath}`)
  return 0
}

const isMain = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url : false
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[acceptance-freeze] ${error.message}`)
      process.exitCode = error instanceof UsageError ? 3 : 1
    })
}
