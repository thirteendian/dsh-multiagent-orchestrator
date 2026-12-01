#!/usr/bin/env node
// 文档与包契约闸门（PLAN P5 / P1「文档、代码同源」）。
//
// 检查分三层，全部是**可复核的结构断言**，不要求文档写任何未发生的完成声明：
//   1. README 必备主题：安装 / setup / 回滚 / 已知限制 / engines 兼容版本 / 实验状态 /
//      prompts 是软约束。缺哪个就点名哪个（当前 README 是桩，预期先失败）。
//   2. docs 必要文件与内容：COMPAT（engines、能力检测、降级、未测标记）、TESTING（命令、
//      隔离环境、回滚）、TOKEN-METRICS（四类 token、A/B、not_run 口径）。
//   3. package/文档同源：exports、files、cordis.patch.yml、dsh.client、scripts 目标存在，
//      engines.dsh 原文出现在 README 或 COMPAT；并且「首版模型工具 0」既有文档声明，
//      也有静态证据（src 里没有工具注册调用）。
//
// 退出码：0 通过；1 有缺失/不一致。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REQUIRED_DOCS,
  REQUIRED_EXPORTS,
  REQUIRED_FILES,
  REQUIRED_SCRIPTS,
  collectPackageJsFiles,
  pathExists,
  readPackage,
  scanModelToolRegistrations,
} from './lib/package-contract.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** README 至少要有这么多非空字符，避免「一行标题」骗过章节检查。 */
const README_MIN_CHARS = 400

/** README 必备主题：每组至少命中一个模式。 */
const README_REQUIREMENTS = [
  { label: '安装（install）', patterns: [/安装/, /\binstall(?:ation|ing)?\b/i] },
  { label: 'setup / 设置向导', patterns: [/\bsetup\b/i, /设置向导/, /配置向导/, /首次设置/] },
  { label: '回滚（rollback）', patterns: [/回滚/, /\brollback\b/i] },
  { label: '已知限制（limits）', patterns: [/已知限制/, /限制/, /\blimits?\b/i, /已知风险/, /\brisks?\b/i] },
  {
    label: 'engines / 兼容版本',
    // README 常把范围写在「环境要求」表里而不写 engines 字样：认范围原文，不认标题。
    patterns: [/\bengines\b/i, /版本要求/, /兼容版本/, /22\.15\.0/, /0\.2\.2-rc\.5/],
  },
  { label: '实验状态（experimental）', patterns: [/\bexperimental\b/i, /实验状态/, /实验性/] },
  { label: 'prompts 是软约束（不保证行为）', patterns: [/软约束/, /不保证/, /soft\s+constraint/i] },
]

/** docs 内容必须覆盖的要点（每组至少命中一个模式）。 */
const DOC_CONTENT_REQUIREMENTS = [
  {
    file: 'docs/COMPAT.md',
    items: [
      { label: 'engines.dsh 兼容范围', patterns: [/\bengines\b/i, /engines\.dsh/] },
      { label: '能力检测', patterns: [/能力检测/, /\bcapabilit/i] },
      { label: '降级 / fail closed', patterns: [/降级/, /\bdegrad/i, /fail\s*closed/i] },
      { label: '未测标记（not_run / 未测）', patterns: [/not_run/, /未测/, /未验证/] },
    ],
  },
  {
    file: 'docs/TESTING.md',
    items: [
      { label: '测试命令', patterns: [/node --test/, /npm test/, /npm run check/] },
      { label: '隔离环境', patterns: [/隔离/, /\bisolat/i] },
      { label: '回滚步骤', patterns: [/回滚/, /\brollback\b/i] },
    ],
  },
  {
    file: 'docs/TOKEN-METRICS.md',
    items: [
      { label: '四类 token 口径', patterns: [/四类/, /4\s*类/, /\bfour\b/i] },
      { label: 'A/B 方法', patterns: [/A\/B/, /A\s*\/\s*A2?\s*\/\s*B/i, /\bAB\b/, /对照/, /实验组/] },
      { label: 'not_run / 未测口径', patterns: [/not_run/, /未测/] },
    ],
  },
]

/** 「首版新增模型工具为 0」的文档声明（README 或 COMPAT 任一命中即可）。 */
const ZERO_TOOLS_CLAIM =
  /(?:新增)?\s*模型(?:可见)?工具\s*(?:为|是)?\s*[:：]?\s*[*_`\s]*0(?![0-9])|0\s*个\s*模型(?:可见)?工具|no\s+new\s+model(?:-visible)?\s+tools|zero\s+model\s+tools/i

function matchesAny(text, patterns) {
  return patterns.some((pattern) => pattern.test(text))
}

function findMissingThemes(text, requirements) {
  return requirements.filter((item) => !matchesAny(text, item.patterns)).map((item) => item.label)
}

async function readIfExists(abs) {
  try {
    return await readFile(abs, 'utf8')
  } catch {
    return null
  }
}

async function main() {
  const pkg = await readPackage(ROOT)
  const problems = []

  // ── 1. README 必备主题 ────────────────────────────────────────────────
  const readme = await readIfExists(join(ROOT, 'README.md'))
  if (readme === null) {
    problems.push('README.md 不存在')
  } else {
    const trimmed = readme.trim()
    if (trimmed.length < README_MIN_CHARS) {
      problems.push(
        `README.md 过短（${trimmed.length} 字符 < ${README_MIN_CHARS}）：首屏必须覆盖安装、设置、回滚、已知限制、engines、实验状态与 prompts 软约束`,
      )
    }
    const missing = findMissingThemes(readme, README_REQUIREMENTS)
    if (missing.length > 0) problems.push(`README.md 缺少主题：${missing.join('、')}`)
  }

  // ── 2. docs 必要文件与内容 ────────────────────────────────────────────
  for (const rel of REQUIRED_DOCS) {
    const text = await readIfExists(join(ROOT, rel))
    if (text === null) {
      problems.push(`缺少 ${rel}`)
      continue
    }
    if (text.trim().length < 200) {
      problems.push(`${rel} 内容过短（${text.trim().length} 字符）：不能只放标题`)
      continue
    }
    const missing = findMissingThemes(text, DOC_CONTENT_REQUIREMENTS.find((item) => item.file === rel).items)
    if (missing.length > 0) problems.push(`${rel} 缺少内容：${missing.join('、')}`)
  }

  // ── 3. engines 同源：package.json 的 dsh 范围必须原文出现在 README 或 COMPAT ──
  const dshRange = pkg.engines?.dsh
  if (typeof dshRange !== 'string' || dshRange === '') {
    problems.push('package.json 缺少 engines.dsh（无法表达已验证的 DSH 范围）')
  } else {
    const normalize = (value) => value.replace(/\s+/g, ' ').trim()
    const scopeText = normalize(`${readme ?? ''}\n${(await readIfExists(join(ROOT, 'docs/COMPAT.md'))) ?? ''}`)
    if (!scopeText.includes(normalize(dshRange))) {
      problems.push(`README/COMPAT 没有出现 package.json engines.dsh 原文：${dshRange}`)
    }
  }

  // ── 4. package 静态契约：exports / files / patch / dsh.client / scripts ──
  for (const [key, target] of Object.entries(REQUIRED_EXPORTS)) {
    if (pkg.exports?.[key] !== target) {
      problems.push(`package.json exports["${key}"] 应为 "${target}"，实际 ${JSON.stringify(pkg.exports?.[key])}`)
    }
  }
  const files = Array.isArray(pkg.files) ? pkg.files : []
  for (const entry of REQUIRED_FILES) {
    if (!files.includes(entry)) problems.push(`package.json files 缺少 "${entry}"（npm pack 会漏文件）`)
  }

  const patchPath = pkg.dsh?.bundle?.patch
  if (patchPath !== './cordis.patch.yml') {
    problems.push(`package.json dsh.bundle.patch 应为 "./cordis.patch.yml"，实际 ${JSON.stringify(patchPath)}`)
  } else {
    const patch = await readIfExists(join(ROOT, 'cordis.patch.yml'))
    if (patch === null) problems.push('cordis.patch.yml 不存在（dsh.bundle.patch 指向它）')
    else if (!patch.includes(pkg.name)) problems.push(`cordis.patch.yml 没有引用包名 ${pkg.name}`)
  }

  const client = pkg.dsh?.client
  if (client?.platform !== 'web') {
    problems.push('package.json dsh.client.platform 必须为 "web"（首版是 Web 单页 Client）')
  }
  if (client?.immediately !== true) {
    problems.push('package.json dsh.client.immediately 必须为 true（client.js 立即注入）')
  }
  if (!Array.isArray(client?.inject) || !client.inject.includes('@deepseek-ai/dsh-client-ui-conversation')) {
    problems.push('package.json dsh.client.inject 必须包含 "@deepseek-ai/dsh-client-ui-conversation"')
  }

  for (const [name, command] of Object.entries(REQUIRED_SCRIPTS)) {
    if (pkg.scripts?.[name] !== command) {
      problems.push(`package.json scripts["${name}"] 应为 "${command}"，实际 ${JSON.stringify(pkg.scripts?.[name])}`)
      continue
    }
    const target = command.match(/^node\s+(\S+)$/)
    // `node --test` 用内置 runner，没有本地脚本文件。
    if (target && !target[1].startsWith('-') && !(await pathExists(join(ROOT, target[1])))) {
      problems.push(`scripts["${name}"] 指向的脚本不存在：${target[1]}`)
    }
  }

  // ── 5. 首版模型工具 0：文档声明 + 源码静态证据 ────────────────────────
  const claimText = `${readme ?? ''}\n${(await readIfExists(join(ROOT, 'docs/COMPAT.md'))) ?? ''}`
  if (!ZERO_TOOLS_CLAIM.test(claimText)) {
    problems.push('README/COMPAT 没有声明「首版新增模型工具为 0」（工具 schema 是每次都付费的固定 token）')
  }
  if (pkg.exports && Object.hasOwn(pkg.exports, './tools')) {
    problems.push('package.json exports 不应导出 ./tools（首版不新增模型工具）')
  }
  const jsFiles = await collectPackageJsFiles(ROOT, pkg)
  const toolHits = await scanModelToolRegistrations(ROOT, jsFiles)
  if (toolHits.length > 0) {
    problems.push(`源码出现模型工具注册（首版应为 0）：\n  ${toolHits.slice(0, 5).join('\n  ')}`)
  }

  if (problems.length > 0) {
    console.error('[check:docs] 未通过：')
    for (const problem of problems) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`[check:docs] 通过：README 主题齐全，${REQUIRED_DOCS.length} 份 docs 与包契约一致，模型工具 0`)
}

if (process.argv[1] && process.argv[1].endsWith('check-docs.mjs')) {
  await main()
}
