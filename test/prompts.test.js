import { test } from 'node:test';
import assert from 'node:assert/strict';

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
  }
});

test('prompts contain no dynamic time, ID, count, or task-table data', () => {
  const dynamicPatterns = [
    ['ASCII digit (dates, IDs, counters)', /\d/],
    ['ISO date', /\d{4}[-/]\d{1,2}[-/]\d{1,2}/],
    ['clock time', /\d{1,2}:\d{2}/],
    ['UUID', /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i],
    ['interpolation', /\$\{|\{\{/],
    ['runtime clock or randomness', /\b(?:Date|Math\.random|process\.)\b/],
    ['task/session/agent id', /\b(?:task|session|agent)[-_ ]?id\b/i],
  ];

  for (const [identity, text] of PROMPTS) {
    for (const [label, pattern] of dynamicPatterns) {
      assert.doesNotMatch(text, pattern, `${identity} prompt contains dynamic ${label}`);
    }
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

test('root prompt retains placement, uncertainty, decomposition, dependencies, integration, and final review', () => {
  const required = [
    '不确定性',
    '综合多来源证据',
    '拆解',
    '依赖',
    '风险分级',
    '共享接口',
    '跨模块整合',
    '终审',
    '返工回原 worker',
    '独立 reviewer',
    '验收',
    '写范围',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }
});

test('root prompt plans file-to-worker slices instead of exempting implementation', () => {
  const required = [
    '计划首行',
    '委派切片',
    '文件→worker',
    '不委派理由',
    '同一缺陷族',
    '两个及以上文件',
    '顺序负责',
    '写域 worker',
    '只派 reviewer',
    '共享接口',
    '需要整合',
    '避免并发',
    '不能单独',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }

  assert.match(ROOT_PROMPT, /委派切片[^\n]*文件→worker/);
  assert.match(ROOT_PROMPT, /同一缺陷族[^\n]*两个及以上文件/);
  assert.match(ROOT_PROMPT, /至少[^\n]*写域 worker/);
  assert.match(ROOT_PROMPT, /不得只派 reviewer[^\n]*根亲自实现/);
  assert.match(ROOT_PROMPT, /共享接口[^\n]*需要整合[^\n]*避免并发[^\n]*不能单独/);
});

test('root prompt defines integration as contract, diff, and final review, not rewriting', () => {
  const required = [
    '整合',
    '契约决定',
    '最终 diff',
    '终审',
    '不等于根重写',
    '已知决定',
    '入口',
    '基线',
    '逐文件细节',
    '自读',
    '预先通读全部交付文件',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }

  assert.match(ROOT_PROMPT, /整合只指[^\n]*不等于根重写/);
  assert.match(ROOT_PROMPT, /已知决定[^\n]*契约、入口与基线/);
  assert.match(ROOT_PROMPT, /逐文件细节由 worker 自读/);
  assert.match(ROOT_PROMPT, /不得为了写 brief 预先通读全部交付文件/);
});

test('root prompt stays out of a running worker and uses diff-based acceptance', () => {
  const required = [
    'worker 运行中',
    '不读取其 brief 文件',
    '不跑同一验收',
    '递进等待',
    '独立工作',
    '结束回合',
    '一次 wait',
    '六十秒',
    'git diff',
    '改动行',
    '退出码',
    '不整文件重读',
    '只读相关行',
  ];
  for (const phrase of required) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must mention ${phrase}`);
  }

  assert.match(ROOT_PROMPT, /worker 运行中[^\n]*不读取其 brief 文件[^\n]*不跑同一验收/);
  assert.match(ROOT_PROMPT, /只做独立工作或结束回合/);
  assert.match(ROOT_PROMPT, /一次 wait 不少于六十秒/);
  assert.match(ROOT_PROMPT, /根验收优先 git diff、改动行与 worker 退出码/);
  assert.match(ROOT_PROMPT, /不整文件重读[^\n]*只读相关行/);
});

test('root prompt delegates build/test and root-owned docs without duplicate iteration', () => {
  const required = [
    'build/test',
    '根自有文档',
    '机械迭代',
    'exit/pass-fail/体积',
    '不重复迭代',
    '不得重复做正在运行 worker 的取证',
    '写域独立实现应派 worker',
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
  ];
  for (const phrase of required) {
    assert.ok(WORKER_PROMPT.includes(phrase), `worker prompt must mention ${phrase}`);
  }
});

test('quality protection lines are not dropped for brevity', () => {
  const rootQuality = [
    '不以“已完成”当证据',
    '失败保留退出码',
    '不得静默扩大写范围、修改共享接口或降低测试标准',
    '路由、设置与能力失败必须显式报错',
  ];
  for (const phrase of rootQuality) {
    assert.ok(ROOT_PROMPT.includes(phrase), `root prompt must retain quality line: ${phrase}`);
  }

  const workerQuality = [
    '不得先改后说',
    '说明已尝试、卡点',
    '改动尽量最小且充分',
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
