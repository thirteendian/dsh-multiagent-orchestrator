#!/usr/bin/env node
// 版本一致性：package.json ↔ src/version.js 运行时 ↔ index.js wiring ↔ CHANGELOG ↔ COMPAT。
//
// 为什么需要它：engines.dsh（`>=0.2.2-rc.5 <0.3.0-0`）把「能装到哪个 DSH」钉在包版本上；
// 文档里写的验证/兼容版本一旦与 package 版本脱节，用户就会按错版本安装。更糟的是运行时
// 自己硬编码一个旧版本，界面/诊断显示的和包根本不是一回事。这里做**同源**断言：
// - src/version.js 必须导出 PLUGIN_VERSION，且启动期导入值等于 package.version；
// - index.js 必须从 src/version.js 导入 PLUGIN_VERSION 并用于 `version:`，不得硬编码 semver；
// - CHANGELOG.md 存在时，第一条版本标题必须等于 package.version；
// - docs/COMPAT.md 存在时，必须有一行机器可读的 `插件版本：x.y.z`（或 Plugin version: x.y.z）；
// - CHANGELOG/COMPAT 至少存在一个；两个都在时都必须匹配（不允许「CHANGELOG 写 0.2.0、COMPAT 写 0.1.0」）。
//
// 退出码：0 一致；1 缺版本来源 / 不一致 / 版本号不是 semver / engines 缺字段 / 运行时硬编码。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathExists, readPackage } from './lib/package-contract.mjs'
import { PLUGIN_VERSION } from '../src/version.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const CHANGELOG_HEADING =
  /^\s*#{1,3}\s*(?:\[)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\])?/m
const COMPAT_MARKER =
  /(?:插件版本|plugin\s+version|package\s+version)\s*[:：]\s*`?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)`?/i

/** 从 CHANGELOG 文本取第一条版本标题（含行号，便于定位）。 */
export function firstChangelogVersion(text) {
  const match = CHANGELOG_HEADING.exec(text)
  if (!match) return null
  const line = text.slice(0, match.index).split('\n').length
  return { version: match[1], line }
}

/** 从 COMPAT 文本取机器可读版本标记。 */
export function compatVersionMarker(text) {
  const match = COMPAT_MARKER.exec(text)
  if (!match) return null
  const line = text.slice(0, match.index).split('\n').length
  return { version: match[1], line }
}

/** index.js 必须从运行时版本模块导入 PLUGIN_VERSION。 */
export const RUNTIME_VERSION_IMPORT =
  /import\s*\{[^}]*\bPLUGIN_VERSION\b[^}]*\}\s*from\s*['"]\.\/src\/version\.js['"]/

/** index.js 必须用 PLUGIN_VERSION 填 setup 版本字段。 */
export const RUNTIME_VERSION_USE = /\bversion\s*:\s*PLUGIN_VERSION\b/

/** 匹配被引号包住的硬编码 semver（如 `version: '0.3.0'`）。 */
const QUOTED_SEMVER = /(['"`])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\1/g

/** 从 index.js 文本取硬编码 semver 字面量，返回 `{ version, line }[]`。 */
export function quotedSemverLiterals(text) {
  return [...text.matchAll(QUOTED_SEMVER)].map((match) => ({
    version: match[2],
    line: text.slice(0, match.index).split('\n').length,
  }))
}

/**
 * 纯函数：汇总 package/runtime/index/CHANGELOG/COMPAT 的同源问题。
 *
 * @param {{ pkg: object, runtimeVersion?: string, changelogText?: string | null,
 *   compatText?: string | null, indexText?: string | null }} input
 * @returns {string[]} 问题列表；空数组表示同源。
 */
export function collectVersionProblems(input) {
  const { pkg, runtimeVersion, changelogText = null, compatText = null, indexText = null } = input
  const problems = []

  if (typeof pkg.version !== 'string' || !SEMVER.test(pkg.version)) {
    problems.push(`package.json version 不是合法 semver：${JSON.stringify(pkg.version)}`)
  }
  if (typeof pkg.engines?.node !== 'string' || typeof pkg.engines?.dsh !== 'string') {
    problems.push('package.json engines 必须同时声明 node 与 dsh（安装前的兼容门禁依赖它们）')
  }

  if (typeof runtimeVersion !== 'string' || runtimeVersion.length === 0) {
    problems.push('src/version.js 未导出运行时 PLUGIN_VERSION')
  } else if (typeof pkg.version === 'string' && runtimeVersion !== pkg.version) {
    problems.push(
      `src/version.js 运行时版本 ${runtimeVersion} ≠ package.json ${pkg.version}（运行时必须直接读取 package.json）`,
    )
  }

  const sources = []
  if (changelogText !== null) {
    const found = firstChangelogVersion(changelogText)
    if (!found) problems.push('CHANGELOG.md 找不到版本标题（期望 `## [x.y.z]`）')
    else sources.push({ file: 'CHANGELOG.md', ...found })
  }

  const changelogSource = sources.find((source) => source.file === 'CHANGELOG.md')
  if (compatText !== null) {
    const found = compatVersionMarker(compatText)
    if (!found) {
      // CHANGELOG 已提供版本来源时，COMPAT 的标记只是「文档同源」的加分项，不阻塞；
      // 两个来源都缺时才算失败（任务书：package ↔ CHANGELOG **或** COMPAT）。
      if (changelogSource) {
        problems.push(
          'INFO:docs/COMPAT.md 没有机器可读版本标记（可选：`插件版本：x.y.z`）',
        )
      } else {
        problems.push('docs/COMPAT.md 缺少机器可读版本标记（期望 `插件版本：x.y.z` 或 `Plugin version: x.y.z`）')
      }
    } else sources.push({ file: 'docs/COMPAT.md', ...found })
  }

  if (sources.length === 0 && problems.length === 0) {
    problems.push('缺少版本来源：需要 CHANGELOG.md（`## [x.y.z]`）或 docs/COMPAT.md（`插件版本：x.y.z`）')
  }
  for (const source of sources) {
    if (source.version !== pkg.version) {
      problems.push(
        `${source.file}:${source.line} 版本 ${source.version} ≠ package.json ${pkg.version}（包版本是唯一事实来源）`,
      )
    }
  }

  if (indexText !== null) {
    if (!RUNTIME_VERSION_IMPORT.test(indexText)) {
      problems.push("index.js 未从 './src/version.js' 导入 PLUGIN_VERSION（运行时版本必须同源）")
    }
    const hardcoded = quotedSemverLiterals(indexText)
    if (hardcoded.length > 0) {
      const where = hardcoded.map((entry) => `index.js:${entry.line}=${entry.version}`).join('、')
      problems.push(`index.js 仍硬编码版本字面量：${where}（改用 PLUGIN_VERSION）`)
    } else if (!RUNTIME_VERSION_USE.test(indexText)) {
      problems.push('index.js 未把 version: 字段接到 PLUGIN_VERSION')
    }
  }

  return problems
}

async function readIfPresent(path) {
  return (await pathExists(path)) ? readFile(path, 'utf8') : null
}

async function main() {
  const pkg = await readPackage(ROOT)
  const changelogText = await readIfPresent(join(ROOT, 'CHANGELOG.md'))
  const compatText = await readIfPresent(join(ROOT, 'docs/COMPAT.md'))
  const indexText = await readFile(join(ROOT, 'index.js'), 'utf8')

  const problems = collectVersionProblems({
    pkg,
    runtimeVersion: PLUGIN_VERSION,
    changelogText,
    compatText,
    indexText,
  })

  // COMPAT 缺标记不阻塞，但必须在日志里可见。
  for (const problem of problems.filter((entry) => entry.startsWith('INFO:'))) {
    console.log(`[check:version] 提示：${problem.slice('INFO:'.length)}`)
  }
  const blocking = problems.filter((entry) => !entry.startsWith('INFO:'))

  const sources = []
  if (changelogText !== null) {
    const found = firstChangelogVersion(changelogText)
    if (found) sources.push(`CHANGELOG.md:${found.line}`)
  }
  if (compatText !== null) {
    const found = compatVersionMarker(compatText)
    if (found) sources.push(`docs/COMPAT.md:${found.line}`)
  }

  if (blocking.length > 0) {
    console.error('[check:version] 未通过：')
    for (const problem of blocking) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(
    `[check:version] 通过：package.json ${pkg.version} = src/version.js PLUGIN_VERSION = ` +
      `index.js version wiring，且 ${sources.join('、')} 一致`,
  )
}

if (process.argv[1] && process.argv[1].endsWith('check-version.mjs')) {
  await main()
}
