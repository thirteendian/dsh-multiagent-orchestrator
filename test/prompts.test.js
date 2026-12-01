import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ROOT_PROMPT,
  WORKER_PROMPT,
  PROMPT_BUDGETS,
  selectPromptForIdentity,
} from '../src/prompts.js';

const charLength = (text) => [...text].length;

const PROMPTS = [
  ['root', ROOT_PROMPT],
  ['worker', WORKER_PROMPT],
];

const SKILL = readFileSync(new URL('../skills/delegation/SKILL.md', import.meta.url), 'utf8');

test('exports stable prompt sections and frozen budgets', () => {
  assert.equal(typeof ROOT_PROMPT, 'string');
  assert.equal(typeof WORKER_PROMPT, 'string');
  assert.equal(typeof selectPromptForIdentity, 'function');

  assert.equal(Object.isFrozen(PROMPT_BUDGETS), true);
  assert.deepEqual({ ...PROMPT_BUDGETS }, { root: 1500, worker: 1000 });
});

test('root and worker prompts stay within their character budgets', () => {
  for (const [identity, text] of PROMPTS) {
    assert.ok(text.length > 0, `${identity} prompt must not be empty`);
    assert.ok(
      charLength(text) <= PROMPT_BUDGETS[identity],
      `${identity} prompt is ${charLength(text)} chars, budget is ${PROMPT_BUDGETS[identity]}`,
    );
    assert.equal(text, text.trim(), `${identity} prompt must not have outer whitespace`);
    assert.doesNotMatch(text, /\r/, `${identity} prompt must use LF newlines`);
    assert.doesNotMatch(text, /[ \t]+$/m, `${identity} prompt must not have trailing spaces`);
  }
});

test('prompts contain no dynamic time, ID, count, or task-table data', () => {
  const stableLiteral = 'timeout_ms=600000';
  const dynamicPatterns = [
    ['ASCII digit (dates, IDs, counters)', /\d/],
    ['interpolation', /\$\{|\{\{/],
    ['runtime clock or randomness', /\b(?:Date|Math\.random|process\.)\b/],
    ['task/session/agent id', /\b(?:task|session|agent)[-_ ]?id\b/i],
  ];

  for (const [identity, text] of PROMPTS) {
    const withoutStableLiteral = text.replaceAll(stableLiteral, '');
    for (const [label, pattern] of dynamicPatterns) {
      assert.doesNotMatch(
        withoutStableLiteral,
        pattern,
        `${identity} prompt contains dynamic ${label}`,
      );
    }
    assert.ok(
      text.split(stableLiteral).length - 1 <= 1,
      `${identity} prompt must use the single fixed ${stableLiteral} literal`,
    );
    for (const line of text.split('\n')) {
      assert.doesNotMatch(line, /^\s*\|.*\|\s*$/, `${identity} prompt contains a task table row`);
    }
  }
});

test('selectPromptForIdentity is pure and deterministic', () => {
  for (let i = 0; i < 5; i += 1) {
    assert.equal(selectPromptForIdentity('root'), ROOT_PROMPT);
    assert.equal(selectPromptForIdentity('worker'), WORKER_PROMPT);
  }
});

test('only the exact root identity receives the root section', () => {
  assert.equal(selectPromptForIdentity('root'), ROOT_PROMPT);

  const nonRootIdentities = [
    'worker',
    'child',
    'grandchild',
    'subagent',
    'Root',
    'ROOT',
    ' root ',
    '',
    null,
    undefined,
  ];
  for (const identity of nonRootIdentities) {
    assert.equal(
      selectPromptForIdentity(identity),
      WORKER_PROMPT,
      `identity ${String(identity)} must not receive the root section`,
    );
  }
});

test('root prompt states the two-level delegation decision and batch default', () => {
  const required = [
    '两级委派判断',
    '先判是否委派',
    '再判单 worker 还是多 worker',
    '已审定的多个独立可验收任务默认 delegate_many',
    '单个小任务不为摊薄调用而拆',
    'fan-out 优先 workflow',
    '计划首行',
    '委派切片',
    '文件→worker',
    '不委派理由',
    '独立交付、可验收、写域不重叠',
    '同一缺陷族',
    '两个及以上文件',
    '顺序负责',
    '写域 worker',
    '只派 reviewer',
    '依赖',
    '波次',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
});

test('root prompt keeps uncertainty, risk grading, integration, and final review', () => {
  const required = [
    '不确定性',
    '综合多来源证据',
    '风险分级',
    '共享接口',
    '跨模块整合',
    '终审',
    '不等于根重写',
    '已知决定',
    '入口',
    '基线',
    '逐文件细节',
    '自读',
    '预先通读全部交付文件',
    '写范围',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
  assert.match(ROOT_PROMPT, /整合只指[^\n]*契约决定[^\n]*最终 diff[^\n]*不等于根重写/);
  assert.match(ROOT_PROMPT, /共享接口[^\n]*需要整合[^\n]*避免并发[^\n]*不能单独/);
});

test('root prompt separates native wait_agent from caller wait_children semantics', () => {
  const required = [
    'worker 运行中',
    '不读取其 brief',
    '不重复取证',
    '不跑同一验收',
    '递进等待',
    '只做独立工作或结束回合',
    '原生 subagent 只剩等待时结束回合',
    '由完成通知唤醒',
    'wait_agent(timeout_ms=600000)',
    '确需本回合等待才一次 wait_agent(timeout_ms=600000)',
    '自定义 caller 批次',
    'wait_children',
    '不能结束回合等通知',
    'Host watchdog 默认只 log',
    '根不轮询',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
  assert.match(
    ROOT_PROMPT,
    /原生 subagent 只剩等待时结束回合[^\n]*完成通知唤醒[^\n]*确需本回合等待才一次 wait_agent\(timeout_ms=600000\)/,
  );
  assert.doesNotMatch(ROOT_PROMPT, /原生 subagent[^\n]*不得结束回合/);
});

test('root prompt accepts with diff and exit codes, not structured claims', () => {
  const required = [
    'git diff',
    '改动行',
    '退出码',
    '不整文件重读',
    '只读相关行',
    'structured 输出只约束交付形状',
    '不等于事实',
    'schema 通过不替代可观察证据',
    '不以“已完成”当证据',
    '失败保留退出码',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
});

test('root prompt scopes worktrees as opt-in and keeps reviewer lifecycle explicit', () => {
  const required = [
    '返工回原 worker',
    '独立 reviewer',
    '同领域小审查',
    'continuable reviewer',
    '换域、高风险或漂移才重开',
    'worktree 仅 opt-in',
    '独立模块且不同文件',
    '不承诺同文件并行或沙箱隔离',
    '不做 token/价格实验',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
});

test('root prompt distinguishes the five failure classes from drift', () => {
  const required = ['区分五类故障', '截断', '协议错误', '假完成', '漂移'];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
  assert.match(ROOT_PROMPT, /不把截断、协议错误或假完成都归为漂移/);
});

test('root prompt delegates build/test and root-owned docs without duplicate iteration', () => {
  const required = [
    'build/test',
    '根自有文档',
    '机械迭代',
    'exit/pass-fail/体积',
    '不重复迭代',
    '不重复取证',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
});

test('worker prompt states short delivery, write scope, evidence, stop conditions, and BLOCKED', () => {
  const required = [
    '短交付',
    '写域',
    '验收证据',
    '停止条件',
    'BLOCKED',
    '不发送例行 progress',
    'brief 缺时间或步骤预算',
    'structured 或 schema 交付只约束返回形状',
    '未运行的检查不得写成已通过',
  ];
  for (const phrase of required) {
    assert.ok(WORKER_PROMPT.includes(phrase), `worker prompt must mention ${phrase}`);
  }
});

test('quality protection lines are not dropped for brevity', () => {
  const rootQuality = [
    '不得静默扩大写范围、修改共享接口或降低测试标准',
    '路由、设置与能力失败必须显式报错',
    '控制根回合数',
    '根不另建模型心跳/看门狗',
  ];
  for (const phrase of rootQuality) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must retain quality line: ${phrase}`);
  }

  const workerQuality = [
    '不得先改后说',
    '说明已尝试、卡点',
    '改动尽量最小且充分',
    '不猜测继续',
  ];
  for (const phrase of workerQuality) {
    assert.ok(WORKER_PROMPT.includes(phrase), `worker prompt must retain quality line: ${phrase}`);
  }
});

test('the same rule is not duplicated across the two stable sections', () => {
  assert.ok(ROOT_PROMPT.includes('独立 reviewer'));
  assert.equal(WORKER_PROMPT.includes('reviewer'), false);

  assert.ok(WORKER_PROMPT.includes('例行 progress'));
  assert.equal(ROOT_PROMPT.includes('例行 progress'), false);

  assert.ok(ROOT_PROMPT.includes('返工回原 worker'));
  assert.equal(WORKER_PROMPT.includes('返工回原 worker'), false);

  assert.equal(ROOT_PROMPT.includes('你是 worker'), false);
  assert.equal(WORKER_PROMPT.includes('你是根 Agent'), false);

  const rootLines = new Set(ROOT_PROMPT.split('\n').filter((line) => line.length > 0));
  for (const line of WORKER_PROMPT.split('\n').filter((entry) => entry.length > 0)) {
    assert.equal(rootLines.has(line), false, `duplicated stable line: ${line}`);
  }
});

test('low-frequency templates live in the delegation skill, not the stable prompts', () => {
  const required = [
    '两级委派判断',
    'delegate_many',
    'wait_agent(timeout_ms=600000)',
    'wait_children',
    '不能结束回合',
    'outputSchema',
    '只约束交付形状',
    'worktree',
    'opt-in',
    '独立模块',
    '不同文件',
    'continuable reviewer',
    '换域',
    '重开',
    '五类故障',
    '截断',
    '协议',
    '完成通知唤醒',
    '不做 token',
  ];
  for (const phrase of required) {
    assert.ok(SKILL.includes(phrase), `SKILL.md must mention ${phrase}`);
  }

  assert.ok(ROOT_PROMPT.includes('wait_children'));
  assert.ok(ROOT_PROMPT.includes('worktree'));
  assert.equal(ROOT_PROMPT.includes('outputSchema'), false);
  assert.equal(WORKER_PROMPT.includes('outputSchema'), false);
  assert.ok(SKILL.includes('```json'), 'skill must keep the structured-delivery template');
  assert.ok(SKILL.includes('```text'), 'skill must keep the brief/worktree/handoff templates');
});
