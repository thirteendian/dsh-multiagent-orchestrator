#!/usr/bin/env node
// 语法检查：对 package.json files 展开出的 Host/Client/src 与 scripts 的 JS/MJS 跑 `node --check`。
//
// 为什么用子进程而不是 `import()`：语法检查必须只解析、不执行；`node --check` 正好如此，
// 也避免把插件源码里的副作用（注册 Host service、读环境变量）带进检查进程。
//
// 有界日志：每个文件只保留首段 stderr（含位置），累计详情有上限；失败清单另给计数，
// 避免一个大文件把 CI 日志刷爆。
//
// 退出码：0 全部可解析；1 有文件解析失败或必需入口缺失。
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  GENERATED_ARTIFACTS,
  collectPackageJsFiles,
  pathExists,
  readPackage,
} from './lib/package-contract.mjs'

const execFileAsync = promisify(execFile)
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 单文件 stderr 保留上限（字符）。 */
const PER_FILE_DETAIL = 400
/** 全部失败详情保留上限（字符）。 */
const TOTAL_DETAIL = 4_000
/** 子进程超时（毫秒）。 */
const CHECK_TIMEOUT_MS = 20_000
/** 子进程 stdout/stderr 缓冲上限（字节）。 */
const MAX_BUFFER = 64 * 1024

/** 必须存在的入口：exports "." 指向它，缺了包就装不上。 */
const REQUIRED_ENTRIES = ['index.js']
const JS_EXT = /\.(?:js|mjs|cjs)$/

function clip(text, limit) {
  const value = String(text ?? '').replace(/\r/g, '').trim()
  return value.length <= limit ? value : `${value.slice(0, limit)}…（已截断）`
}

function firstLine(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (lines.length === 0) return '（无输出）'
  // `node --check` 首行只有 `文件:行`，真正的原因在随后一行；两行一起才有诊断价值。
  const reason = lines.find((line) => /\b(?:Syntax|Reference|Type|Range|URI|Eval)Error\b/.test(line))
  return clip(reason && reason !== lines[0] ? `${lines[0]} ${reason}` : lines[0], PER_FILE_DETAIL)
}

async function checkOne(rel) {
  try {
    await execFileAsync(process.execPath, ['--check', join(ROOT, rel)], {
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    return { rel, ok: true }
  } catch (error) {
    return {
      rel,
      ok: false,
      detail: firstLine(error?.stderr ?? error?.message ?? error),
    }
  }
}

async function main() {
  const pkg = await readPackage(ROOT)
  const files = await collectPackageJsFiles(ROOT, pkg)

  const problems = []
  for (const entry of REQUIRED_ENTRIES) {
    if (!(await pathExists(join(ROOT, entry)))) {
      problems.push(`必需入口不存在：${entry}（package.json exports["."] 指向它）`)
    }
  }

  const generated = new Set(GENERATED_ARTIFACTS)
  // `files` 里显式声明的 JS/MJS 必须存在（目录/glob 条目无从逐个断言，由 check-docs 与测试兜底）。
  for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
    const norm = String(entry).replace(/\\/g, '/')
    if (!JS_EXT.test(norm) || generated.has(norm) || norm.includes('*')) continue
    if (norm === 'index.js') continue // 由 REQUIRED_ENTRIES 给出更具体的提示
    if (!(await pathExists(join(ROOT, norm)))) problems.push(`- package files 声明的源码不存在：${norm}`)
  }

  const targets = []
  const skippedGenerated = []
  for (const rel of files) {
    if (await pathExists(join(ROOT, rel))) targets.push(rel)
  }
  for (const rel of generated) {
    if (await pathExists(join(ROOT, rel))) {
      if (!targets.includes(rel)) targets.push(rel)
    } else {
      skippedGenerated.push(rel)
    }
  }

  if (targets.length === 0) {
    problems.push('没有可检查的 JS/MJS 文件（package.files 是否已失效？）')
  }

  let detailBudget = TOTAL_DETAIL
  let checked = 0
  for (const rel of targets) {
    const result = await checkOne(rel)
    if (result.ok) {
      checked += 1
      continue
    }
    const line = `- ${rel}：${result.detail}`
    if (detailBudget > 0) {
      const clipped = clip(line, Math.min(detailBudget, PER_FILE_DETAIL + 120))
      problems.push(clipped)
      detailBudget -= clipped.length
    } else {
      problems.push(`- ${rel}：解析失败（详情已省略，单文件上限 ${TOTAL_DETAIL} 字符）`)
    }
  }

  for (const rel of skippedGenerated) {
    console.log(`[check:syntax] 跳过生成产物 ${rel}（先运行 \`npm run build:client\` 再检查）`)
  }

  if (problems.length > 0) {
    console.error('[check:syntax] 未通过：')
    for (const problem of problems) console.error(problem)
    process.exitCode = 1
    return
  }
  console.log(`[check:syntax] 通过：${checked} 个文件（node --check）`)
}

if (process.argv[1] && process.argv[1].endsWith('check-syntax.mjs')) {
  await main()
}
