// P1-A 文档/技能独立契约测试。
//
// 刻意不 import scripts/check-docs.mjs：check-docs 是门禁实现，这里是另一份
// 「预言机」，只读文件系统。两边同时被改坏时才不会互相掩盖。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (rel) => existsSync(join(ROOT, rel))
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PROGRESS_STATES = ['not_started', 'in_progress', 'verified', 'blocked', 'not_run']

function parseTableRows(text) {
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue
    const cells = trimmed.slice(1, -1).split('|').map((cell) => cell.trim())
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    rows.push(cells)
  }
  return rows
}

function listJs(relDir, out = []) {
  const dir = join(ROOT, relDir)
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', 'coverage', 'test-output'].includes(entry.name)) continue
    if (entry.isSymbolicLink()) continue
    const rel = join(relDir, entry.name).replace(/\\/g, '/')
    if (entry.isDirectory()) listJs(rel, out)
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(rel)
  }
  return out
}

test('AGENTS.md：稳定字段齐全、无动态状态、行数 ≤ 120', () => {
  assert.ok(has('AGENTS.md'), '缺少 AGENTS.md')
  const text = read('AGENTS.md')
  const lineCount = text.replace(/\r?\n$/, '').split(/\r?\n/).length
  assert.ok(lineCount <= 120, `AGENTS.md 共 ${lineCount} 行，超过 120 行稳定文档上限`)

  const required = [
    '项目目标',
    '不变量',
    'npm ci',
    'npm run build:client',
    'npm test',
    'npm run check:docs',
    'npm run check:version',
    'npm run check',
    '写域',
    '公共验收入口',
    '文档索引',
    '计划唯一入口',
    '已知限制',
    'not_run',
    '需要根决策',
    'skills/context-discipline/SKILL.md',
  ]
  for (const needle of required) assert.ok(text.includes(needle), `AGENTS.md 缺少稳定内容：${needle}`)

  assert.doesNotMatch(text, /\b20\d{2}-\d{2}-\d{2}\b/, 'AGENTS.md 不得写日期')
  assert.doesNotMatch(text, /当前分支|所在分支|git branch/, 'AGENTS.md 不得写当前分支')
  assert.doesNotMatch(text, /当前进度|实时进度/, 'AGENTS.md 不得写任务进度')
  assert.doesNotMatch(text, /\b(?:in_progress|verified|blocked|not_started)\b/, 'AGENTS.md 不得写动态状态词')
  assert.doesNotMatch(text, /\b(?:TODO|FIXME|TBD)\b/, 'AGENTS.md 不得写临时 TODO')
  assert.doesNotMatch(text, /\b\d[\d,.]*\s*tokens?\b/i, 'AGENTS.md 不得写 token 统计')
  assert.doesNotMatch(text, /token\s*(?:消耗|成本|统计)/i, 'AGENTS.md 不得写 token 统计')
  assert.doesNotMatch(text, /\bsession[_ -]?id\b/i, 'AGENTS.md 不得写 session id')
  assert.doesNotMatch(text, /会话\s*ID/i, 'AGENTS.md 不得写会话 ID')
})

test('唯一 plan 入口：AGENTS.md 指向 docs/plans/0.5.0/plan.md，根目录没有 plan.md', () => {
  const agents = read('AGENTS.md')
  assert.equal((agents.match(/计划唯一入口/g) ?? []).length, 1, 'AGENTS.md 必须恰有一处「计划唯一入口」标记')
  assert.match(agents, /计划唯一入口[^\n]*`docs\/plans\/0\.5\.0\/plan\.md`/, '唯一入口必须指向 docs/plans/0.5.0/plan.md')
  assert.doesNotMatch(agents, /`plan\.md`[^\n]*当前计划入口/, '不得把裸 plan.md 声明为当前计划入口')

  const rootEntries = readdirSync(ROOT)
  assert.ok(!rootEntries.includes('plan.md'), '仓库根不得出现 plan.md；唯一入口必须在 docs/plans/0.5.0/ 下')

  assert.ok(has('docs/plans/0.5.0/plan.md'), '缺少 docs/plans/0.5.0/plan.md')
  const plan = read('docs/plans/0.5.0/plan.md')
  for (const section of ['目标与非目标', '基线与新鲜度', '波次、依赖与写域', '文档 owner 与更新时机', '验收与开放项']) {
    assert.match(plan, new RegExp(escapeRe(section)), `计划缺少段落：${section}`)
  }
})

test('progress.md：状态词合法，verified 必须带证据指针', () => {
  assert.ok(has('progress.md'), '缺少 progress.md')
  const text = read('progress.md')
  assert.ok(text.includes('已排除方向'), 'progress.md 缺少「已排除方向」')
  assert.ok(text.includes('下一步'), 'progress.md 缺少「下一步」')

  const rows = parseTableRows(text).filter((cells) => cells.length >= 3 && cells[1] !== '状态')
  assert.ok(rows.length > 0, 'progress.md 没有可解析的状态表行')
  for (const [item, state, evidence = ''] of rows) {
    assert.ok(PROGRESS_STATES.includes(state), `${item} 状态词非法：${JSON.stringify(state)}`)
    if (state === 'verified') {
      assert.match(
        evidence,
        /(?:node --test|npm (?:test|run)|exit(?:\s*code)?\s*[:=]?\s*0|reports\/|test\/|manifest|SHA-?256|\.json\b|\.log\b)/i,
        `${item} 标 verified 但缺少证据指针`,
      )
    }
  }
})

test('handoff.md：§5.2 必填字段完整', () => {
  assert.ok(has('handoff.md'), '缺少 handoff.md')
  const text = read('handoff.md')
  for (const label of [
    '目标：',
    '当前阶段与状态：',
    '已验收：',
    '当前 diff / commit：',
    '未决问题：',
    '已排除方向：',
    '下一步：',
    '工件路径：',
    '风险与权限边界：',
  ]) {
    assert.ok(text.includes(label), `handoff.md 缺少必填字段：${label}`)
  }
})

test('context-discipline skill：frontmatter 可懒加载且覆盖关键协议', () => {
  const rel = 'skills/context-discipline/SKILL.md'
  assert.ok(has(rel), `缺少 ${rel}`)
  const text = read(rel)
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  assert.ok(frontmatter, '缺 YAML frontmatter')
  assert.match(frontmatter[1], /^name:\s*context-discipline\s*$/m, 'frontmatter name 必须是 context-discipline')
  const description = /^description:\s*(.+)$/m.exec(frontmatter[1])
  assert.ok(description, 'frontmatter description 必填')
  assert.ok(description[1].trim().length >= 60, 'description 应说明懒加载触发场景')

  for (const [label, pattern] of [
    ['不运行时压缩', /不实现.*运行时.*压缩/],
    ['原始证据', /原始证据/],
    ['JIT/按需读取', /JIT|按需读取/],
    ['文档 owner', /owner/i],
    ['写域', /写域/],
    ['新鲜度/过期', /新鲜度|过期/],
    ['handoff 触发条件', /触发条件/],
    ['handoff 完整模板', /当前阶段与状态：[\s\S]*风险与权限边界：/],
    ['新会话读取顺序', /读取顺序/],
    ['插件不创建根 Session', /不(?:自动创建根|能擅自创建根)\s*Session/],
    ['摘要不替代原文', /摘要不替代原文/],
    ['基线不一致 BLOCKED', /不一致.*BLOCKED/],
  ]) {
    assert.match(text, pattern, `${rel} 缺少关键协议：${label}`)
  }
})

test('delegation skill：P1-A 文档索引/等待/handoff 已同步', () => {
  const rel = 'skills/delegation/SKILL.md'
  const text = read(rel)
  for (const needle of ['handoff.md', 'skills/context-discipline/SKILL.md', 'AGENTS.md', 'docs/plans/0.5.0/plan.md', 'root-owned']) {
    assert.ok(text.includes(needle), `${rel} 未同步 P1-A 文档/交接索引：缺 ${needle}`)
  }
  assert.match(text, /wait_children/, 'delegation skill 必须保留等待语义')
})

test('文档不会被源码自动整篇注入', () => {
  const docRead = /(?:readFile|readFileSync)\s*\([^)]*(?:AGENTS\.md|progress\.md|handoff\.md|docs\/plans\/0\.5\.0\/plan\.md)/
  const files = new Set(['index.js', 'src/prompts.js', ...listJs('src')])
  for (const rel of files) {
    if (!has(rel)) continue
    assert.doesNotMatch(read(rel), docRead, `${rel} 直接读取整篇稳定文档，违反按需读取约束`)
  }
  assert.match(read('AGENTS.md'), /不会.*整篇注入/, 'AGENTS.md 必须说明文档不会被自动整篇注入')
  assert.match(read('skills/context-discipline/SKILL.md'), /不默认注入每一轮/, 'context skill 必须说明懒加载')
})

test('docs/TESTING.md：记录 0.5.0 新文档验收命令与 not_run 口径', () => {
  const text = read('docs/TESTING.md')
  for (const needle of [
    '0.5.0',
    'node --check scripts/check-docs.mjs',
    'node --test test/docs-0-5.test.js',
    'npm run check:docs',
    'not_run',
  ]) {
    assert.ok(text.includes(needle), `docs/TESTING.md 缺少 0.5.0 文档验收内容：${needle}`)
  }
})
