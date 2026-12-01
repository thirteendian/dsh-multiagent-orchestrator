#!/usr/bin/env node
// 版本一致性：package.json version ↔ CHANGELOG.md / docs/COMPAT.md。
//
// 为什么需要它：engines.dsh（`>=0.2.2-rc.5 <0.3.0-0`）把「能装到哪个 DSH」钉在包版本上；
// 文档里写的验证/兼容版本一旦与 package 版本脱节，用户就会按错版本安装。这里只做**同源**断言：
// - CHANGELOG.md 存在时，第一条版本标题必须等于 package.version；
// - docs/COMPAT.md 存在时，必须有一行机器可读的 `插件版本：x.y.z`（或 Plugin version: x.y.z）；
// - 两者至少存在一个；两个都在时都必须匹配（不允许「CHANGELOG 写 0.2.0、COMPAT 写 0.1.0」）。
//
// 退出码：0 一致；1 缺版本来源 / 不一致 / 版本号不是 semver / engines 缺字段。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathExists, readPackage } from './lib/package-contract.mjs'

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

async function main() {
  const pkg = await readPackage(ROOT)
  const problems = []

  if (typeof pkg.version !== 'string' || !SEMVER.test(pkg.version)) {
    problems.push(`package.json version 不是合法 semver：${JSON.stringify(pkg.version)}`)
  }
  if (typeof pkg.engines?.node !== 'string' || typeof pkg.engines?.dsh !== 'string') {
    problems.push('package.json engines 必须同时声明 node 与 dsh（安装前的兼容门禁依赖它们）')
  }

  const sources = []
  const changelogPath = join(ROOT, 'CHANGELOG.md')
  if (await pathExists(changelogPath)) {
    const found = firstChangelogVersion(await readFile(changelogPath, 'utf8'))
    if (!found) problems.push('CHANGELOG.md 找不到版本标题（期望 `## [x.y.z]`）')
    else sources.push({ file: 'CHANGELOG.md', ...found })
  }

  const compatPath = join(ROOT, 'docs/COMPAT.md')
  const changelogSource = sources.find((source) => source.file === 'CHANGELOG.md')
  if (await pathExists(compatPath)) {
    const found = compatVersionMarker(await readFile(compatPath, 'utf8'))
    if (!found) {
      // CHANGELOG 已提供版本来源时，COMPAT 的标记只是「文档同源」的加分项，不阻塞；
      // 两个来源都缺时才算失败（任务书：package ↔ CHANGELOG **或** COMPAT）。
      if (changelogSource) {
        console.log('[check:version] 提示：docs/COMPAT.md 没有机器可读版本标记（可选：`插件版本：x.y.z`）')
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

  if (problems.length > 0) {
    console.error('[check:version] 未通过：')
    for (const problem of problems) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }
  const where = sources.map((source) => `${source.file}:${source.line}`).join('、')
  console.log(`[check:version] 通过：package.json ${pkg.version} 与 ${where} 一致`)
}

if (process.argv[1] && process.argv[1].endsWith('check-version.mjs')) {
  await main()
}
