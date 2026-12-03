// P2 drift-recovery 独立契约测试。
//
// 刻意不 import scripts/check-docs.mjs：check-docs 是门禁实现，这里是另一份
// 「预言机」，只读文件系统。两边同时被改坏时才不会互相掩盖。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (rel) => existsSync(join(ROOT, rel))
const DRIFT = 'skills/drift-recovery/SKILL.md'
const CONTEXT = 'skills/context-discipline/SKILL.md'

test('drift-recovery skill：frontmatter 合法且可懒加载', () => {
  assert.ok(has(DRIFT), `缺少 ${DRIFT}`)
  const text = read(DRIFT)
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  assert.ok(frontmatter, '缺 YAML frontmatter')
  assert.match(frontmatter[1], /^name:\s*drift-recovery\s*$/m, 'frontmatter name 必须是 drift-recovery')
  const description = /^description:\s*(.+)$/m.exec(frontmatter[1])
  assert.ok(description, 'frontmatter description 必填')
  assert.ok(description[1].trim().length >= 80, 'description 应说明跑偏触发场景与恢复边界')
  assert.match(text, /懒加载/, 'skill 必须声明懒加载，不默认注入每一轮')
})

test('drift-recovery skill：覆盖 §6 检测信号与停止/检查点/分叉边界', () => {
  const text = read(DRIFT)
  for (const [label, pattern] of [
    ['目标偏移', /目标偏移/],
    ['越域', /越域/],
    ['无新证据重复', /无新证据重复/],
    ['验收持续失败', /验收持续失败|持续验收失败/],
    ['假完成', /假完成/],
    ['上下文污染', /上下文污染/],
    ['立即停止编辑', /立即停止编辑/],
    ['保留 dirty diff', /保留[^\n]*dirty\s*diff|dirty\s*diff[^\n]*保留/],
    ['progress 记录', /progress\.md/],
    ['最后可信检查点', /最后可信检查点/],
    ['旧会话只读', /旧会话[^\n]*只读/],
    ['Harness 原生分叉', /Harness[^\n]*原生[^\n]*分叉/],
    ['无能力则 BLOCKED', /BLOCKED/],
    ['工作区备份', /备份/],
    ['破坏性回滚需用户显式授权', /破坏性回滚[^\n]*显式授权/],
    ['恢复后重跑', /重跑/],
    ['独立 verifier', /独立 verifier/],
    ['不依赖 dsh-chat-rewind', /不(?:使用|依赖)[^\n]*dsh-chat-rewind/],
    ['不重写历史', /不重写历史/],
    ['不自动创建根 Session', /不自动创建根\s*Session|不擅自创建根\s*Session/],
    ['不自动注入摘要', /不自动注入摘要/],
    ['不自动分叉', /不自动分叉/],
  ]) {
    assert.match(text, pattern, `${DRIFT} 缺少关键条款：${label}`)
  }
})

test('drift-recovery skill：不做真实分叉/自动恢复声明', () => {
  const text = read(DRIFT)
  assert.match(text, /不得假装已自动恢复/, '必须明确禁止假装已自动恢复')
  assert.match(text, /不得声称[^\n]*分叉/, '必须明确禁止声称已自动分叉成功')
  // 技能可以在否定语境里提「已自动分叉成功」，但不能把它当成已发生的事实。
  const claims = [...text.matchAll(/已自动(?:分叉|恢复)成功|已从检查点重开|自动创建了新会话/g)]
  for (const claim of claims) {
    const before = text.slice(Math.max(0, claim.index - 10), claim.index)
    assert.match(before, /不得|不能|禁止|不/, `分叉/恢复声明缺少否定语境：${claim[0]}`)
  }
  assert.doesNotMatch(text, /\bnot_run\b[^\n]*已(?:通过|完成)/, '不得把 not_run 写成已完成')
})

test('两个 skill 索引可发现：context-discipline ↔ drift-recovery', () => {
  assert.ok(has(CONTEXT), `缺少 ${CONTEXT}`)
  const context = read(CONTEXT)
  const drift = read(DRIFT)
  assert.ok(context.includes(DRIFT), `${CONTEXT} 缺少 drift-recovery 索引`)
  assert.ok(drift.includes(CONTEXT), `${DRIFT} 缺少 context-discipline 索引`)
  assert.ok(context.includes('触发条件'), 'context-discipline 必须保留 handoff 触发条件')
  assert.match(context, /读取顺序/, 'context-discipline 必须保留新会话读取顺序')
  assert.match(context, /当前阶段与状态：[\s\S]*风险与权限边界：/, 'context-discipline 必须保留 handoff 完整模板')
  assert.match(context, /不自动注入摘要|不自动(?:生成|注入)摘要/, 'context-discipline 必须说明不自动注入摘要')
  assert.match(context, /不自动创建根\s*Session|不擅自创建根\s*Session/, 'context-discipline 必须说明不自动创建根 Session')
})

test('README 文档索引包含 drift skill', () => {
  const readme = read('README.md')
  assert.ok(readme.includes(DRIFT), `README.md 文档索引缺少 ${DRIFT}`)
  assert.ok(readme.includes('skills/context-discipline/SKILL.md'), 'README.md 文档索引缺少 context-discipline skill')
})
