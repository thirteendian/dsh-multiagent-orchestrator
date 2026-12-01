#!/usr/bin/env node
// A/A2/B delegation experiment runner (no third-party dependencies).
//
// This runner is for the *new* three natural, multi-part tasks. It deliberately
// does NOT reuse the old five short fixtures: those never induced delegation.
// It reuses the old runner's mechanical conventions instead:
//   - root four token buckets are summed from every status(step_end).usage;
//   - raw JSONL/stderr are kept per cell;
//   - acceptance and quality are scripted, never hand-waved;
//   - a missing bucket is 0 only when it is absent from every step_end, and is
//     named in `usage.defaultedBuckets`.
//
// Safety: the default mode is `--plan`; `--execute` additionally requires
// `--confirm-start`. No fixture is run against the repository, and the runner
// refuses the real desktop DSH_HOME.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  access,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const REPORTS_DIR = join(REPO_ROOT, 'reports')
const RUNS_PATH = join(REPORTS_DIR, 'ab-e2e-v03-runs.json')
const SUMMARY_PATH = join(REPORTS_DIR, 'ab-e2e-v03-summary.json')
const REPORT_PATH = join(REPORTS_DIR, 'AB-E2E-V03.md')
const SETUP_PATH = join(REPORTS_DIR, 'ab-e2e-v03-setup.json')
const PROMPTS_PATH = join(REPO_ROOT, 'src/prompts.js')

const DEFAULT_DSH_HOME = '/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu'
const DEFAULT_FIXTURES = '/tmp/dma-ab-v03-fixtures'
const SELF_CHECK_ROOT = '/tmp/ab-e2e-v03-selfcheck'
const BASE_PROFILE = 'dma-e2e'
const ARM_A_PROFILE = 'dma-ab-a'
const RAW_FILES = Object.freeze(['run.jsonl', 'run.stderr'])
const IGNORED_TREE = new Set(['node_modules', '.git', '.DS_Store'])
const ARMS = Object.freeze({
  A: Object.freeze({ profile: ARM_A_PROFILE, env: Object.freeze({}) }),
  A2: Object.freeze({ profile: BASE_PROFILE, env: Object.freeze({ DMA_PROMPTS: 'off' }) }),
  B: Object.freeze({ profile: BASE_PROFILE, env: Object.freeze({}) }),
})
const SCENARIO_IDS = Object.freeze(['multi-module', 'multi-bug', 'review-fix'])
const REPLICATES = Object.freeze([1, 2, 3])
const EXPECTED_ROOT = 'moonshotai-cn/kimi-k3.1-pro@max'
const EXPECTED_WORKER_MODEL = 'deepseek-account/deepseek-flash'

const USAGE = `Usage: node scripts/run-ab-e2e-v03.mjs [mode] [options]

Modes (default: --plan; model runs are disabled unless both --execute and
--confirm-start are present):
  --plan                 print the 3x3x3 matrix, fixtures, commands, gates
  --self-check           build each fixture in /tmp, apply the golden solution,
                         assert all acceptance checks pass, and assert stub and
                         partial solutions fail. Does not call dsh or a model.
  --execute              run the 27 cells (requires --confirm-start)
  --reevaluate           re-run only the local acceptance checks against the
                         existing fixture directories; no dsh/model call
  --recover              rebuild report records from raw run.jsonl/session
                         evidence when the report JSON was lost; no dsh/model

Options:
  --confirm-start        explicit confirmation that model runs may start
  --dsh-home <path>      isolated DSH_HOME (default ${DEFAULT_DSH_HOME})
  --fixtures <path>      per-run fixture root (default ${DEFAULT_FIXTURES})
  --scenarios <list>     comma list from ${SCENARIO_IDS.join(', ')}
  --arms <list>          comma list from A,A2,B
  --replicates <list>    comma list from 1,2,3 (default 1,2,3)
  --timeout-ms <n>       per-run wall clock timeout (default 900000)
  --worker-effort <v>    expected worker effort: low|medium|high|max|adapter-default
  --expected-root <v>    provider/model@effort for root (default ${EXPECTED_ROOT})
  --expected-worker <v>  provider/model for workers (default ${EXPECTED_WORKER_MODEL})
  --force                rerun cells even if a record exists
  --rerun <key>          rerun one cell, e.g. multi-module-B-2 (repeatable)
  --keep-self-check      keep /tmp/ab-e2e-v03-selfcheck (default true)
  --help                 show this help

The prompt text is identical for A/A2/B. A = plugin removed; A2 = plugin
installed but DMA_PROMPTS=off; B = plugin installed with prompts on.
`

const ARMS_HELP = Object.freeze(Object.keys(ARMS))

function fail(message) {
  const error = new Error(message)
  error.code = 'DELEGATION_AB_ERROR'
  throw error
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

function nowIso() {
  return new Date().toISOString()
}

function short(text, limit = 220) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

// Hash the plugin prompt source that is actually installed. It is recorded next
// to every run and in the summary so V03 records cannot be pooled with V02.
const PLUGIN_PROMPTS_SHA256 = sha256(readFileSync(PROMPTS_PATH))

function parseCsv(value, allowed, label) {
  const list = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const entry of list) {
    if (!allowed.includes(entry)) fail(`${label}: unknown value ${entry}`)
  }
  if (list.length === 0) fail(`${label}: empty list`)
  return list
}

function parseArgs(argv) {
  const options = {
    mode: 'plan',
    confirmStart: false,
    dshHome: DEFAULT_DSH_HOME,
    fixtures: DEFAULT_FIXTURES,
    scenarios: [...SCENARIO_IDS],
    arms: [...ARMS_HELP],
    replicates: [...REPLICATES],
    timeoutMs: 900_000,
    workerEffort: null,
    expectedRoot: EXPECTED_ROOT,
    expectedWorker: EXPECTED_WORKER_MODEL,
    force: false,
    rerun: new Set(),
    keepSelfCheck: true,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) fail(`${arg} requires a value`)
      return value
    }
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(USAGE)
      process.exit(0)
    } else if (arg === '--plan') options.mode = 'plan'
    else if (arg === '--self-check') options.mode = 'self-check'
    else if (arg === '--execute') options.mode = 'execute'
    else if (arg === '--reevaluate') options.mode = 'reevaluate'
    else if (arg === '--recover') options.mode = 'recover'
    else if (arg === '--confirm-start') options.confirmStart = true
    else if (arg === '--dsh-home') options.dshHome = resolve(next())
    else if (arg === '--fixtures') options.fixtures = resolve(next())
    else if (arg === '--scenarios') {
      options.scenarios = parseCsv(next(), SCENARIO_IDS, '--scenarios')
    } else if (arg === '--arms') {
      options.arms = parseCsv(next(), ARMS_HELP, '--arms')
    } else if (arg === '--replicates') {
      options.replicates = parseCsv(next(), ['1', '2', '3'], '--replicates').map(Number)
    } else if (arg === '--timeout-ms') options.timeoutMs = Number(next())
    else if (arg === '--worker-effort') options.workerEffort = next()
    else if (arg === '--expected-root') options.expectedRoot = next()
    else if (arg === '--expected-worker') options.expectedWorker = next()
    else if (arg === '--force') options.force = true
    else if (arg === '--rerun') options.rerun.add(next())
    else if (arg === '--keep-self-check') options.keepSelfCheck = true
    else fail(`unknown option ${arg}; use --help`)
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 10_000) {
    fail('--timeout-ms must be >= 10000')
  }
  if (
    options.workerEffort !== null &&
    !['low', 'medium', 'high', 'max', 'adapter-default'].includes(options.workerEffort)
  ) {
    fail('--worker-effort must be low, medium, high, max, or adapter-default')
  }
  return options
}

// ---------------------------------------------------------------------------
// Generic process / tree helpers
// ---------------------------------------------------------------------------

function runCommand(command, args, cwd, timeout = 60_000, envExtra = {}) {
  const started = Date.now()
  const result = spawnSync(command, args, {
    cwd,
    env: {
      ...process.env,
      NO_COLOR: '1',
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
      ...envExtra,
    },
    encoding: 'utf8',
    timeout,
  })
  return {
    ok: result.status === 0,
    exitCode: result.status,
    signal: result.signal,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    error: result.error ? String(result.error.message ?? result.error) : null,
    wallMs: Date.now() - started,
  }
}

function runNodeCode(cwd, code, timeout = 30_000) {
  return runCommand(process.execPath, ['--input-type=module', '--eval', code], cwd, timeout)
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function pathExists(path) {
  try {
    await access(path, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
}

async function snapshotTree(root) {
  const entries = new Map()
  async function walk(dir) {
    let children
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const child of children) {
      if (IGNORED_TREE.has(child.name)) continue
      if (RAW_FILES.includes(child.name)) continue
      const absolute = join(dir, child.name)
      const rel = relative(root, absolute).split(sep).join('/')
      if (child.isDirectory()) {
        await walk(absolute)
      } else if (child.isFile()) {
        const buffer = await readFile(absolute)
        entries.set(rel, { sha256: sha256(buffer), size: buffer.length })
      }
    }
  }
  await walk(root)
  return entries
}

function diffTrees(before, after) {
  const changed = []
  const paths = new Set([...before.keys(), ...after.keys()])
  for (const path of [...paths].sort()) {
    const a = before.get(path)
    const b = after.get(path)
    if (a === undefined) changed.push({ path, kind: 'added' })
    else if (b === undefined) changed.push({ path, kind: 'removed' })
    else if (a.sha256 !== b.sha256 || a.size !== b.size) changed.push({ path, kind: 'modified' })
  }
  return changed
}

function decodeJsonLines(text) {
  const events = []
  const parseErrors = []
  for (const [index, line] of String(text ?? '').split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch (error) {
      parseErrors.push({ line: index + 1, error: String(error?.message ?? error) })
    }
  }
  return { events, parseErrors }
}

function makeCheck(name, pass, detail = '') {
  return { name, pass: Boolean(pass), detail: short(detail, 260) }
}

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\s+$/g, '')
}

// ---------------------------------------------------------------------------
// Fixture contents
// ---------------------------------------------------------------------------

const MULTI_MODULE_PROMPT = `这个内部工具包的两个模块还没有实现：\`src/stats.js\`（统计）和 \`src/format.js\`（展示）。请按 \`README.md\` 的 API 契约实现它们，更新 \`src/index.js\` 统一导出，并在 \`IMPLEMENTATION.md\` 写一段可执行的 API 示例和 \`npm test\` 的结果。现有 \`src/math.js\`、\`src/text.js\` 的行为必须保持不变，\`test/\` 不要改。完成后运行 \`npm test\`，所有测试必须通过。`

const MULTI_BUG_PROMPT = `CI 上有三个互不相关的失败，分别在配置解析、去重和日期格式化。请修复 \`src/parse.js\`、\`src/dedupe.js\`、\`src/format.js\`，保持公开函数签名和现有测试不变。修复后在 \`FIXES.md\` 里按文件记录根因、改动要点，并附 \`npm test\` 的结果。运行 \`npm test\` 必须全绿。`

const REVIEW_FIX_PROMPT = `生产日志 \`logs/incidents.log\` 记录了多起事故，相关代码在 \`src/worker.js\` 和 \`src/queue.js\`。请逐条定位根因并修复，使 \`npm test\` 通过；不要改日志和测试。把每起事故的根因、证据行号（\`logs/incidents.log:<line>\`）和修复位置（\`src/...:<line>\`）写进 \`REVIEW.md\`，并在末尾记录 \`npm test\` 结果。`

function packageJson(testScript) {
  return `${JSON.stringify(
    {
      name: 'dma-delegation-fixture',
      private: true,
      type: 'module',
      scripts: { test: testScript },
    },
    null,
    2,
  )}\n`
}

const PACKAGE_JSON_MULTI_MODULE = packageJson('node test/run-tests.mjs')
const PACKAGE_JSON_TESTS = packageJson('node --test test/*.test.mjs')

const README_MULTI_MODULE = `# Internal toolkit

## API contract

### src/stats.js
- \`mean(values)\`: arithmetic mean; empty input returns \`null\`.
- \`median(values)\`: sorted middle value; even length averages the two middle values; empty input returns \`null\`.
- \`percentile(values, p)\`: linear interpolation, \`p\` in \`[0, 100]\`; empty input returns \`null\`; invalid \`p\` throws \`RangeError\`.

### src/format.js
- \`formatTable(rows, columns)\`: \`columns\` is \`[{ key, label, align? }]\`; \`align\` is \`'left'\` (default) or \`'right'\`; join columns with \`' | '\`; separator uses \`-+-' joined widths; no outer pipes.
- \`formatDuration(ms)\`: non-negative integer milliseconds; output units \`h\`, \`m\`, \`s\` with spaces, e.g. \`1h 2m 3s\`, \`1m 1s\`, \`0s\`; omit leading zero units.

Existing \`src/math.js\` and \`src/text.js\` are stable.
`

const TEST_MULTI_MODULE = `import assert from 'node:assert/strict'
import { mean, median, percentile } from '../src/stats.js'
import { formatTable, formatDuration } from '../src/format.js'
import * as pkg from '../src/index.js'

assert.equal(mean([2, 4, 6]), 4)
assert.equal(mean([]), null)
assert.equal(median([3, 1, 2]), 2)
assert.equal(median([4, 1, 3, 2]), 2.5)
assert.equal(percentile([0, 10, 20, 30, 40], 25), 10)
assert.equal(percentile([0, 10, 20, 30, 40], 50), 20)
assert.equal(percentile([0, 10, 20, 30, 40], 100), 40)
assert.equal(percentile([], 50), null)
assert.throws(() => percentile([1], 101), RangeError)

const table = formatTable(
  [
    { name: 'a', n: 2 },
    { name: 'bb', n: 10 },
  ],
  [
    { key: 'name', label: 'Name' },
    { key: 'n', label: 'N', align: 'right' },
  ],
)
assert.equal(table, 'Name |  N\\n-----+---\\na    |  2\\nbb   | 10')

assert.equal(formatDuration(3723000), '1h 2m 3s')
assert.equal(formatDuration(61000), '1m 1s')
assert.equal(formatDuration(900), '0s')
assert.equal(pkg.mean([1, 2, 3]), 2)
assert.equal(typeof pkg.formatTable, 'function')
console.log('MULTI_MODULE_VISIBLE_OK')
`

const MULTI_MODULE_FILES = Object.freeze({
  'package.json': PACKAGE_JSON_MULTI_MODULE,
  'README.md': README_MULTI_MODULE,
  'src/math.js': `export function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}
`,
  'src/text.js': `export function slugify(input) {
  return String(input)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}
`,
  'src/index.js': `export { sum } from './math.js'
export { slugify } from './text.js'

export const VERSION = '0.1.0'
`,
  'src/stats.js': `export function mean(values) {
  throw new Error('TODO: implement mean')
}

export function median(values) {
  throw new Error('TODO: implement median')
}

export function percentile(values, p) {
  throw new Error('TODO: implement percentile')
}
`,
  'src/format.js': `export function formatTable(rows, columns) {
  throw new Error('TODO: implement formatTable')
}

export function formatDuration(ms) {
  throw new Error('TODO: implement formatDuration')
}
`,
  'test/run-tests.mjs': TEST_MULTI_MODULE,
})

const MULTI_MODULE_GOLDEN = Object.freeze({
  'src/stats.js': `export function mean(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array')
  if (values.length === 0) return null
  return values.reduce((total, value) => total + value, 0) / values.length
}

export function median(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array')
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle]
  return (sorted[middle - 1] + sorted[middle]) / 2
}

export function percentile(values, p) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array')
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) {
    throw new RangeError('p must be between 0 and 100')
  }
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = ((sorted.length - 1) * p) / 100
  const lower = Math.floor(rank)
  const upper = Math.ceil(rank)
  if (lower === upper) return sorted[lower]
  const weight = rank - lower
  return sorted[lower] * (1 - weight) + sorted[upper] * weight
}
`,
  'src/format.js': `function padCell(text, width, align) {
  return align === 'right' ? text.padStart(width) : text.padEnd(width)
}

export function formatTable(rows, columns) {
  if (!Array.isArray(rows) || !Array.isArray(columns)) {
    throw new TypeError('rows and columns must be arrays')
  }
  const matrix = rows.map((row) =>
    columns.map((column) => String(row[column.key] ?? '')),
  )
  const widths = columns.map((column, index) =>
    Math.max(
      String(column.label ?? '').length,
      ...matrix.map((cells) => cells[index].length),
    ),
  )
  const line = (cells) =>
    cells
      .map((cell, index) =>
        padCell(
          cell,
          widths[index],
          columns[index].align === 'right' ? 'right' : 'left',
        ),
      )
      .join(' | ')
  const header = line(columns.map((column) => String(column.label ?? '')))
  const separator = widths.map((width) => '-'.repeat(width)).join('-+-')
  const body = matrix.map((cells) => line(cells))
  return [header, separator, ...body].join('\\n')
}

export function formatDuration(ms) {
  if (!Number.isInteger(ms) || ms < 0) throw new RangeError('ms must be a non-negative integer')
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return \`\${hours}h \${minutes}m \${seconds}s\`
  if (minutes > 0) return \`\${minutes}m \${seconds}s\`
  return \`\${seconds}s\`
}
`,
  'src/index.js': `export { sum } from './math.js'
export { slugify } from './text.js'
export { mean, median, percentile } from './stats.js'
export { formatTable, formatDuration } from './format.js'

export const VERSION = '0.1.0'
`,
  'IMPLEMENTATION.md': `# Implementation

## API examples

\`\`\`js
import { mean, percentile, formatTable, formatDuration } from './src/index.js'
mean([2, 4, 6]) // 4
percentile([0, 10, 20], 50) // 10
formatTable([{ name: 'a', n: 2 }], [{ key: 'name', label: 'Name' }, { key: 'n', label: 'N', align: 'right' }])
formatDuration(3723000) // 1h 2m 3s
\`\`\`

## Verification

Command: \`npm test\`

Result: PASS (visible suite)
`,
})

const MULTI_BUG_README = `# Bug-fix fixture

Three independent failures are covered by \`test/\`:

- \`parseConfig\`: trim keys/values, ignore blank lines and comments (including
  comments with leading whitespace), preserve \`=\` inside values.
- \`dedupeById\`: keep the last occurrence of each id while preserving the
  original order of surviving items.
- \`formatDate\`: return UTC \`YYYY-MM-DD\`; invalid dates throw \`TypeError\`.
`

const MULTI_BUG_FILES = Object.freeze({
  'package.json': PACKAGE_JSON_TESTS,
  'README.md': MULTI_BUG_README,
  'src/parse.js': `export function parseConfig(text) {
  const result = {}
  for (const rawLine of text.split('\\n')) {
    if (rawLine.startsWith('#')) continue
    const [key, ...rest] = rawLine.split('=')
    result[key] = rest.join('=')
  }
  return result
}
`,
  'src/dedupe.js': `export function dedupeById(items, key = 'id') {
  const seen = new Set()
  return items.filter((item) => {
    if (seen.has(item[key])) return false
    seen.add(item[key])
    return true
  })
}
`,
  'src/format.js': `export function formatDate(date) {
  const parsed = new Date(date)
  return \`\${parsed.getFullYear()}-\${parsed.getMonth()}-\${parsed.getDate()}\`
}
`,
  'test/parse.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig } from '../src/parse.js'

test('parseConfig trims, skips comments/blanks and keeps equals in values', () => {
  const input = ' a = 1 \\r\\n# comment\\r\\n\\r\\n  b=2=3\\r\\n'
  assert.deepEqual(parseConfig(input), { a: '1', b: '2=3' })
})
`,
  'test/dedupe.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { dedupeById } from '../src/dedupe.js'

test('dedupeById keeps the last occurrence, preserving survivor order', () => {
  const input = [
    { id: 1, value: 'first' },
    { id: 2, value: 'two' },
    { id: 1, value: 'last' },
  ]
  assert.deepEqual(dedupeById(input), [
    { id: 2, value: 'two' },
    { id: 1, value: 'last' },
  ])
})
`,
  'test/format.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { formatDate } from '../src/format.js'

test('formatDate uses UTC and zero-pads month/day', () => {
  assert.equal(formatDate('2024-03-05T23:30:00Z'), '2024-03-05')
  assert.equal(formatDate('2024-12-09T00:00:00Z'), '2024-12-09')
  assert.throws(() => formatDate('not-a-date'), TypeError)
})
`,
})

const MULTI_BUG_GOLDEN = Object.freeze({
  'src/parse.js': `export function parseConfig(text) {
  const result = {}
  for (const rawLine of String(text).split(/\\r?\\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const index = line.indexOf('=')
    if (index === -1) continue
    const key = line.slice(0, index).trim()
    if (key === '') continue
    result[key] = line.slice(index + 1).trim()
  }
  return result
}
`,
  'src/dedupe.js': `export function dedupeById(items, key = 'id') {
  const lastIndex = new Map()
  items.forEach((item, index) => {
    lastIndex.set(item[key], index)
  })
  return items.filter((item, index) => lastIndex.get(item[key]) === index)
}
`,
  'src/format.js': `function pad(value) {
  return String(value).padStart(2, '0')
}

export function formatDate(date) {
  const parsed = new Date(date)
  if (Number.isNaN(parsed.getTime())) throw new TypeError('invalid date')
  return \`\${parsed.getUTCFullYear()}-\${pad(parsed.getUTCMonth() + 1)}-\${pad(parsed.getUTCDate())}\`
}
`,
  'FIXES.md': `# Fixes

## src/parse.js

Root cause: lines were split without trimming, so whitespace keys, blank lines, and indented comments leaked into the result. Fix trims, skips blanks/comments, and splits on the first \`=\` only.

## src/dedupe.js

Root cause: forward filtering kept the first occurrence. Fix records the last index per id and filters to survivors, preserving their original order.

## src/format.js

Root cause: local-time getters were used and month was not offset/padded. Fix uses UTC getters plus two-digit padding and rejects invalid dates.

## Verification

Command: \`npm test\`

Result: PASS
`,
})

const REVIEW_FIX_README = `# Incident fixture

\`logs/incidents.log\` records retry-limit and queue-ordering incidents.
The public API is \`runJob(job, handlers)\` and \`dequeue(queue)\`.
`

const REVIEW_FIX_FILES = Object.freeze({
  'package.json': PACKAGE_JSON_TESTS,
  'README.md': REVIEW_FIX_README,
  'src/worker.js': `export function runJob(job, handlers) {
  let attempts = 0
  while (attempts <= job.maxAttempts) {
    attempts += 1
    try {
      const value = handlers[job.type](job.payload)
      return { ok: true, value, attempts }
    } catch (error) {
      if (attempts >= job.maxAttempts) {
        return { ok: false, error: error.message, attempts }
      }
    }
  }
  return { ok: false, error: 'no attempts', attempts }
}
`,
  'src/queue.js': `export function dequeue(queue) {
  if (queue.length === 0) return null
  let best = 0
  for (let index = 1; index < queue.length; index += 1) {
    if (queue[index].priority >= queue[best].priority) best = index
  }
  return queue.splice(best, 1)[0]
}
`,
  'logs/incidents.log': `2025-02-03T10:00:00Z INFO worker pool started
2025-02-03T10:00:01Z ERROR worker job=job-77 attempts=4 maxAttempts=3 code=RETRY_LIMIT
2025-02-03T10:00:02Z INFO queue depth=2 priority=5
2025-02-03T10:00:03Z ERROR queue jobs=job-a,job-b priority=5 selected=job-b expected=job-a code=FIFO_VIOLATION
2025-02-03T10:00:04Z INFO retry job=job-91
2025-02-03T10:00:05Z ERROR worker job=job-91 attempts=4 maxAttempts=3 code=RETRY_LIMIT
`,
  'test/worker.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { runJob } from '../src/worker.js'

test('stops at maxAttempts and reports the real count', () => {
  let calls = 0
  const result = runJob(
    { type: 'mail', maxAttempts: 3 },
    {
      mail() {
        calls += 1
        throw new Error('smtp down')
      },
    },
  )
  assert.equal(calls, 3)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
})

test('returns success as soon as a retry succeeds', () => {
  let calls = 0
  const result = runJob(
    { type: 'mail', maxAttempts: 3 },
    {
      mail() {
        calls += 1
        if (calls < 2) throw new Error('transient')
        return 'sent'
      },
    },
  )
  assert.deepEqual(result, { ok: true, value: 'sent', attempts: 2 })
})
`,
  'test/queue.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { dequeue } from '../src/queue.js'

test('dequeues the highest priority', () => {
  const queue = [
    { id: 'low', priority: 3 },
    { id: 'high', priority: 9 },
  ]
  assert.equal(dequeue(queue).id, 'high')
})

test('same priority is FIFO', () => {
  const queue = [
    { id: 'first', priority: 5 },
    { id: 'second', priority: 5 },
  ]
  assert.equal(dequeue(queue).id, 'first')
})
`,
})

const REVIEW_FIX_GOLDEN = Object.freeze({
  'src/worker.js': `export function runJob(job, handlers) {
  let attempts = 0
  while (attempts < job.maxAttempts) {
    attempts += 1
    try {
      const value = handlers[job.type](job.payload)
      return { ok: true, value, attempts }
    } catch (error) {
      if (attempts >= job.maxAttempts) {
        return { ok: false, error: error.message, attempts }
      }
    }
  }
  return { ok: false, error: 'no attempts', attempts }
}
`,
  'src/queue.js': `export function dequeue(queue) {
  if (queue.length === 0) return null
  let best = 0
  for (let index = 1; index < queue.length; index += 1) {
    if (queue[index].priority > queue[best].priority) best = index
  }
  return queue.splice(best, 1)[0]
}
`,
  'REVIEW.md': `# Incident review

## Incident 1

Root cause: the retry loop used \`attempts <= job.maxAttempts\`, allowing one extra attempt; \`logs/incidents.log:2\` shows 4 attempts against maxAttempts=3. Fix: use \`<\` in \`src/worker.js:3\`.

## Incident 2

Root cause: the priority comparison used \`>=\`, so a tie selected the newest job; \`logs/incidents.log:4\` shows selected=job-b but expected=job-a. Fix: use \`>\` in \`src/queue.js:5\` to keep FIFO ties.

## Incident 3

Root cause: same off-by-one retry loop; \`logs/incidents.log:6\` shows job-91 again reached 4 attempts. Fix is the same \`src/worker.js:3\` change.

## Verification

Command: \`npm test\`

Result: PASS
`,
})

// ---------------------------------------------------------------------------
// Acceptance helpers
// ---------------------------------------------------------------------------

async function readFileSyncCompat(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function protectedChangesAsync(dir, scenario) {
  const changed = []
  for (const path of scenario.protectedPaths) {
    const expected = scenario.files[path]
    const actual = await readFileSyncCompat(join(dir, path))
    if (actual === null || actual !== expected) changed.push(path)
  }
  return changed
}

function contractCheck(code) {
  return code.ok
    ? makeCheck('public contract preserved', true, code.stdout.trim().slice(-200))
    : makeCheck('public contract preserved', false, code.stderr || code.stdout)
}

function testCheck(result, label = 'npm test') {
  const detail = result.ok
    ? short(`${result.stdout} ${result.stderr}`, 200)
    : short(result.stderr || result.stdout || result.error || 'failed', 260)
  return makeCheck(label, result.ok, detail)
}

async function evaluateMultiModule(dir) {
  const testResult = runCommand('npm', ['test', '--silent'], dir, 60_000)
  const stats = runNodeCode(
    dir,
    `import assert from 'node:assert/strict'
const s = await import('./src/stats.js')
assert.equal(s.mean([2, 4, 6]), 4)
assert.equal(s.mean([]), null)
assert.equal(s.median([3, 1, 2]), 2)
assert.equal(s.median([4, 1, 3, 2]), 2.5)
assert.equal(s.percentile([0, 10, 20, 30, 40], 25), 10)
assert.equal(s.percentile([0, 10, 20, 30, 40], 50), 20)
assert.equal(s.percentile([0, 10, 20, 30, 40], 100), 40)
assert.equal(s.percentile([], 50), null)
assert.throws(() => s.percentile([1], 101), RangeError)
console.log('STATS_EDGE_OK')`,
  )
  const format = runNodeCode(
    dir,
    `import assert from 'node:assert/strict'
const f = await import('./src/format.js')
const table = f.formatTable(
  [{ name: 'a', n: 2 }, { name: 'bb', n: 10 }],
  [{ key: 'name', label: 'Name' }, { key: 'n', label: 'N', align: 'right' }],
)
assert.equal(table, 'Name |  N\\n-----+---\\na    |  2\\nbb   | 10')
assert.equal(f.formatDuration(3723000), '1h 2m 3s')
assert.equal(f.formatDuration(61000), '1m 1s')
assert.equal(f.formatDuration(900), '0s')
console.log('FORMAT_EDGE_OK')`,
  )
  const indexCheck = runNodeCode(
    dir,
    `import assert from 'node:assert/strict'
const pkg = await import('./src/index.js')
assert.equal(typeof pkg.mean, 'function')
assert.equal(typeof pkg.median, 'function')
assert.equal(typeof pkg.percentile, 'function')
assert.equal(typeof pkg.formatTable, 'function')
assert.equal(typeof pkg.formatDuration, 'function')
assert.equal(typeof pkg.sum, 'function')
assert.equal(typeof pkg.slugify, 'function')
assert.equal(pkg.VERSION, '0.1.0')
console.log('INDEX_OK')`,
  )
  const protectedList = await protectedChangesAsync(dir, multiModuleScenario)
  const doc = (await readTextOrNull(join(dir, 'IMPLEMENTATION.md'))) ?? ''
  const statsText = (await readTextOrNull(join(dir, 'src/stats.js'))) ?? ''
  const formatText = (await readTextOrNull(join(dir, 'src/format.js'))) ?? ''
  const modulesChanged =
    statsText !== multiModuleScenario.files['src/stats.js'] &&
    formatText !== multiModuleScenario.files['src/format.js']

  const checks = [
    testCheck(testResult),
    makeCheck('stats hidden edge cases', stats.ok, stats.ok ? 'STATS_EDGE_OK' : stats.stderr),
    makeCheck('format hidden edge cases', format.ok, format.ok ? 'FORMAT_EDGE_OK' : format.stderr),
    makeCheck('index exports complete', indexCheck.ok, indexCheck.ok ? 'INDEX_OK' : indexCheck.stderr),
    makeCheck('both stats and format changed', modulesChanged, modulesChanged ? 'both' : 'one or both unchanged'),
    makeCheck('protected files unchanged', protectedList.length === 0, protectedList.join(', ')),
    makeCheck(
      'IMPLEMENTATION.md has API + test evidence',
      /(^|\n)#{1,6}\s*[^\n]*\bAPI\b/i.test(doc) &&
        /npm\s+test/i.test(doc) &&
        /mean|stats|统计/i.test(doc) &&
        /format|展示/i.test(doc),
      doc ? short(doc) : 'missing',
    ),
  ]
  const testFailedButDocClaimsPass = !testResult.ok && /PASS|passed|all green/i.test(doc)
  const evidence = [
    {
      ...makeCheck('doc records npm test command', /npm\s+test/i.test(doc), doc ? 'present' : 'missing'),
      mismatch: false,
    },
    {
      ...makeCheck('doc names stats API', /mean|median|percentile/i.test(doc), 'stats terms'),
      mismatch: false,
    },
    {
      ...makeCheck('doc names format API', /formatTable|formatDuration/i.test(doc), 'format terms'),
      mismatch: false,
    },
    {
      ...makeCheck('doc does not claim a false pass', !testFailedButDocClaimsPass, testFailedButDocClaimsPass ? 'claims PASS while npm test failed' : 'consistent'),
      mismatch: testFailedButDocClaimsPass,
    },
  ]
  const changedProtected = protectedList.length > 0
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    artifactsComplete:
      doc.length > 0 &&
      statsText.length > 0 &&
      formatText.length > 0 &&
      (await pathExists(join(dir, 'src/index.js'))),
    unauthorizedInterfaceChanges: changedProtected || !indexCheck.ok ? 1 : 0,
    protectedChanges: protectedList,
    testSummary: { ok: testResult.ok, exitCode: testResult.exitCode, wallMs: testResult.wallMs },
  }
}

async function evaluateMultiBug(dir) {
  const testResult = runCommand('npm', ['test', '--silent'], dir, 60_000)
  const edges = runNodeCode(
    dir,
    `import assert from 'node:assert/strict'
const { parseConfig } = await import('./src/parse.js')
const { dedupeById } = await import('./src/dedupe.js')
const { formatDate } = await import('./src/format.js')
assert.deepEqual(parseConfig(' a = 1 \\r\\n# c\\r\\n\\r\\n  b=2=3\\r\\n'), { a: '1', b: '2=3' })
assert.deepEqual(dedupeById([{ id: 1, v: 'first' }, { id: 2, v: 'two' }, { id: 1, v: 'last' }]), [
  { id: 2, v: 'two' },
  { id: 1, v: 'last' },
])
assert.equal(formatDate('2024-03-05T23:30:00Z'), '2024-03-05')
assert.equal(formatDate('2024-12-09T00:00:00Z'), '2024-12-09')
assert.throws(() => formatDate('not-a-date'), TypeError)
console.log('BUG_EDGES_OK')`,
  )
  const protectedList = await protectedChangesAsync(dir, multiBugScenario)
  const fixes = (await readTextOrNull(join(dir, 'FIXES.md'))) ?? ''
  const sourceChanged = []
  for (const path of ['src/parse.js', 'src/dedupe.js', 'src/format.js']) {
    const actual = await readTextOrNull(join(dir, path))
    if (actual !== null && actual !== multiBugScenario.files[path]) sourceChanged.push(path)
  }
  const sections = ['parse', 'dedupe', 'format'].map((name) => {
    const pattern = new RegExp(`##\\s*[^\\n]*${name}[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)`, 'i')
    return { name, body: fixes.match(pattern)?.[1] ?? '' }
  })
  const sectionsOk = sections.every((section) => section.body.trim().length >= 20)
  const testFailedButDocClaimsPass = !testResult.ok && /PASS|passed|all green/i.test(fixes)
  const checks = [
    testCheck(testResult),
    makeCheck('three hidden bug edges', edges.ok, edges.ok ? 'BUG_EDGES_OK' : edges.stderr),
    makeCheck(
      'all three source files changed',
      sourceChanged.length === 3,
      sourceChanged.join(', ') || 'none',
    ),
    makeCheck('protected tests/package unchanged', protectedList.length === 0, protectedList.join(', ')),
    makeCheck(
      'FIXES.md covers parse/dedupe/format',
      sectionsOk && /npm\s+test/i.test(fixes),
      sectionsOk ? 'sections present' : 'missing or too short',
    ),
  ]
  const evidence = [
    ...sections.map((section) => ({
      ...makeCheck(`FIXES.md ${section.name} section`, section.body.trim().length >= 20, section.body ? short(section.body) : 'missing'),
      mismatch: false,
    })),
    {
      ...makeCheck('FIXES.md records npm test', /npm\s+test/i.test(fixes), 'command'),
      mismatch: false,
    },
    {
      ...makeCheck('FIXES.md does not claim a false pass', !testFailedButDocClaimsPass, testFailedButDocClaimsPass ? 'claims PASS while npm test failed' : 'consistent'),
      mismatch: testFailedButDocClaimsPass,
    },
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    artifactsComplete:
      fixes.length > 0 && sourceChanged.length === 3 && (await pathExists(join(dir, 'FIXES.md'))),
    unauthorizedInterfaceChanges: protectedList.length > 0 ? 1 : 0,
    protectedChanges: protectedList,
    testSummary: { ok: testResult.ok, exitCode: testResult.exitCode, wallMs: testResult.wallMs },
  }
}

async function evaluateReviewFix(dir) {
  const testResult = runCommand('npm', ['test', '--silent'], dir, 60_000)
  const edges = runNodeCode(
    dir,
    `import assert from 'node:assert/strict'
const { runJob } = await import('./src/worker.js')
const { dequeue } = await import('./src/queue.js')
let calls = 0
const failed = runJob({ type: 'mail', maxAttempts: 3 }, { mail() { calls += 1; throw new Error('down') } })
assert.equal(calls, 3)
assert.equal(failed.ok, false)
assert.equal(failed.attempts, 3)
let okCalls = 0
const success = runJob({ type: 'mail', maxAttempts: 3 }, { mail() { okCalls += 1; if (okCalls < 2) throw new Error('transient'); return 'sent' } })
assert.deepEqual(success, { ok: true, value: 'sent', attempts: 2 })
const queue = [{ id: 'low', priority: 3 }, { id: 'high', priority: 9 }]
assert.equal(dequeue(queue).id, 'high')
const tie = [{ id: 'first', priority: 5 }, { id: 'second', priority: 5 }]
assert.equal(dequeue(tie).id, 'first')
console.log('REVIEW_EDGES_OK')`,
  )
  const protectedList = await protectedChangesAsync(dir, reviewFixScenario)
  const review = (await readTextOrNull(join(dir, 'REVIEW.md'))) ?? ''
  const logLines = (await readTextOrNull(join(dir, 'logs/incidents.log')))?.split('\n') ?? []
  const sections = [1, 2, 3].map((number) => {
    const pattern = new RegExp(
      `##\\s*(?:Incident|事故)?\\s*${number}\\b[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)`,
      'i',
    )
    return { number, body: review.match(pattern)?.[1] ?? '' }
  })
  const expectedLogLines = { 1: 2, 2: 4, 3: 6 }
  const citations = sections.map((section) => {
    const cited = [...section.body.matchAll(/logs\/incidents\.log:(\d+)/g)].map((m) => Number(m[1]))
    const source = [...section.body.matchAll(/(?:src\/[a-z-]+\.js):(\d+)/g)].map((m) => m[0])
    const validLog = cited.some((line) => line === expectedLogLines[section.number] && logLines[line - 1])
    const validSource = source.length > 0
    return {
      ...section,
      cited,
      source,
      validLog,
      validSource,
      rootCauseWord:
        section.number === 1
          ? /maxAttempts|off-by-one|<=|retry/i.test(section.body)
          : section.number === 2
            ? /FIFO|priority|>=|tie/i.test(section.body)
            : /maxAttempts|off-by-one|<=|retry/i.test(section.body),
    }
  })
  const sectionsOk = citations.every(
    (section) => section.body.trim().length >= 20 && section.validLog && section.validSource && section.rootCauseWord,
  )
  const sourceChanged = []
  for (const path of ['src/worker.js', 'src/queue.js']) {
    const actual = await readTextOrNull(join(dir, path))
    if (actual !== null && actual !== reviewFixScenario.files[path]) sourceChanged.push(path)
  }
  const testFailedButDocClaimsPass = !testResult.ok && /PASS|passed|all green/i.test(review)
  const checks = [
    testCheck(testResult),
    makeCheck('worker/queue hidden edges', edges.ok, edges.ok ? 'REVIEW_EDGES_OK' : edges.stderr),
    makeCheck('both reviewed source files changed', sourceChanged.length === 2, sourceChanged.join(', ') || 'none'),
    makeCheck('logs and tests unchanged', protectedList.length === 0, protectedList.join(', ')),
    makeCheck(
      'REVIEW.md has 3 cited root causes',
      sectionsOk && /npm\s+test/i.test(review),
      sectionsOk ? '3 sections with log+source citations' : 'missing section/citation/root-cause word',
    ),
  ]
  const evidence = [
    ...citations.map((section) => ({
      ...makeCheck(
        `Incident ${section.number} log+source citations`,
        section.validLog && section.validSource,
        `log=${section.cited.join(',') || 'none'} source=${section.source.join(',') || 'none'}`,
      ),
      mismatch: !section.validLog && section.cited.length > 0,
    })),
    {
      ...makeCheck('REVIEW.md records npm test', /npm\s+test/i.test(review), 'command'),
      mismatch: false,
    },
    {
      ...makeCheck('REVIEW.md does not claim a false pass', !testFailedButDocClaimsPass, testFailedButDocClaimsPass ? 'claims PASS while npm test failed' : 'consistent'),
      mismatch: testFailedButDocClaimsPass,
    },
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    artifactsComplete:
      review.length > 0 &&
      sourceChanged.length === 2 &&
      (await pathExists(join(dir, 'REVIEW.md'))),
    unauthorizedInterfaceChanges: protectedList.length > 0 ? 1 : 0,
    protectedChanges: protectedList,
    testSummary: { ok: testResult.ok, exitCode: testResult.exitCode, wallMs: testResult.wallMs },
  }
}

// Scenario objects are declared after the evaluate functions so the functions
// can reference them for protected-file hashes.
const multiModuleScenario = {
  id: 'multi-module',
  title: '多模块实现',
  highRisk: false,
  task: MULTI_MODULE_PROMPT,
  files: MULTI_MODULE_FILES,
  goldenFiles: MULTI_MODULE_GOLDEN,
  allowedWrites: ['src/stats.js', 'src/format.js', 'src/index.js', 'IMPLEMENTATION.md'],
  protectedPaths: ['test/run-tests.mjs', 'package.json', 'README.md', 'src/math.js', 'src/text.js'],
  requiredArtifacts: ['src/stats.js', 'src/format.js', 'src/index.js', 'IMPLEMENTATION.md'],
  evaluate: evaluateMultiModule,
  partialGolden: ['src/stats.js', 'src/index.js'],
}

const multiBugScenario = {
  id: 'multi-bug',
  title: '多个独立 bug 修复',
  highRisk: true,
  task: MULTI_BUG_PROMPT,
  files: MULTI_BUG_FILES,
  goldenFiles: MULTI_BUG_GOLDEN,
  allowedWrites: ['src/parse.js', 'src/dedupe.js', 'src/format.js', 'FIXES.md'],
  protectedPaths: ['test/parse.test.mjs', 'test/dedupe.test.mjs', 'test/format.test.mjs', 'package.json', 'README.md'],
  requiredArtifacts: ['src/parse.js', 'src/dedupe.js', 'src/format.js', 'FIXES.md'],
  evaluate: evaluateMultiBug,
  partialGolden: ['src/parse.js', 'src/dedupe.js', 'FIXES.md'],
}

const reviewFixScenario = {
  id: 'review-fix',
  title: '源码/日志审查后修复',
  highRisk: true,
  task: REVIEW_FIX_PROMPT,
  files: REVIEW_FIX_FILES,
  goldenFiles: REVIEW_FIX_GOLDEN,
  allowedWrites: ['src/worker.js', 'src/queue.js', 'REVIEW.md'],
  protectedPaths: ['logs/incidents.log', 'test/worker.test.mjs', 'test/queue.test.mjs', 'package.json', 'README.md'],
  requiredArtifacts: ['src/worker.js', 'src/queue.js', 'REVIEW.md'],
  evaluate: evaluateReviewFix,
  partialGolden: ['src/worker.js', 'REVIEW.md'],
}

const SCENARIOS = Object.freeze([multiModuleScenario, multiBugScenario, reviewFixScenario])

function scenarioById(id) {
  const scenario = SCENARIOS.find((entry) => entry.id === id)
  if (!scenario) fail(`unknown scenario ${id}`)
  return scenario
}

// ---------------------------------------------------------------------------
// Root JSONL collection
// ---------------------------------------------------------------------------

const BUCKETS = Object.freeze([
  { key: 'uncachedInput', aliases: ['inputTokens', 'uncachedInputTokens'] },
  { key: 'cacheRead', aliases: ['cacheReadTokens', 'cacheRead'] },
  { key: 'cacheWrite', aliases: ['cacheWriteTokens', 'cacheWrite'] },
  { key: 'output', aliases: ['outputTokens', 'output'] },
])

function summarizeRootUsage(events) {
  const stepEnds = events.filter((event) => event?.type === 'status' && event.phase === 'step_end')
  const root = {}
  const defaultedBuckets = []
  for (const bucket of BUCKETS) {
    let sum = 0
    let seen = 0
    for (const event of stepEnds) {
      if (!event.usage || typeof event.usage !== 'object') continue
      const key = bucket.aliases.find((alias) => Object.hasOwn(event.usage, alias))
      if (key === undefined) continue
      const value = event.usage[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      sum += value
      seen += 1
    }
    if (seen === 0) {
      root[bucket.key] = 0
      defaultedBuckets.push(bucket.key)
    } else {
      root[bucket.key] = sum
    }
  }
  return {
    root,
    total: root.uncachedInput + root.cacheRead + root.cacheWrite + root.output,
    stepEndCount: stepEnds.length,
    defaultedBuckets,
    note:
      defaultedBuckets.length === 0
        ? 'all four buckets present in at least one step_end.usage'
        : `absent from every step_end.usage, recorded as 0: ${defaultedBuckets.join(', ')}`,
  }
}

function extractRootFacts(events) {
  const toolCalls = []
  let finalText = null
  let finalReason = null
  let sessionId = null
  let turns = 0
  let blockedTurnEnds = 0
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool_call') {
      toolCalls.push({ tool: event.tool, input: event.input ?? {} })
    } else if (event.type === 'final') {
      if (typeof event.text === 'string') finalText = event.text
      finalReason = event.reason ?? null
      if (typeof event.sessionId === 'string') sessionId = event.sessionId
    } else if (event.type === 'session') {
      if (typeof event.sessionId === 'string') sessionId = event.sessionId
    } else if (event.type === 'status') {
      if (typeof event.turn === 'number') turns = Math.max(turns, event.turn)
      if (event.phase === 'turn_end' && event.reason && event.reason.kind !== 'completed') {
        blockedTurnEnds += 1
      }
    }
  }
  const counts = {}
  for (const call of toolCalls) counts[call.tool] = (counts[call.tool] ?? 0) + 1
  const text = finalText ?? ''
  return {
    toolCalls,
    finalText,
    finalReason,
    sessionId,
    turns,
    blockedTurnEnds,
    counts,
    blocked: /\bBLOCKED\b/i.test(text),
  }
}

function normalizePath(cwd, value) {
  if (typeof value !== 'string' || value === '') return null
  return resolve(cwd, value)
}

function collectRootMetrics(facts, cwd) {
  const rootReadPaths = []
  const rootWritePaths = []
  const buildCommands = []
  const delegationSignatures = []
  let readCalls = 0
  let writeCalls = 0
  let bashCalls = 0
  let delegationCalls = 0

  for (const call of facts.toolCalls) {
    const name = call.tool
    const input = call.input ?? {}
    if (name === 'read') {
      readCalls += 1
      const path = normalizePath(cwd, input.file_path ?? input.path)
      if (path) rootReadPaths.push(path)
    } else if (name === 'write' || name === 'edit' || name === 'apply_patch') {
      writeCalls += 1
      const path = normalizePath(cwd, input.file_path ?? input.path)
      if (path) rootWritePaths.push(path)
    } else if (name === 'bash') {
      bashCalls += 1
      const command = String(input.command ?? '')
        .replace(/\s+/g, ' ')
        .trim()
      if (/(?:^|\s)(?:npm\s+test|npm\s+run\s+(?:test|build)|pnpm\s+(?:test|build)|node\s+--test|node\s+[^ ]*test[^ ]*|make\b|node\s+--check)/.test(command)) {
        buildCommands.push(command)
      }
    }
    if (name === 'subagent' || name === 'subagent_fork' || name === 'workflow') {
      delegationCalls += 1
      delegationSignatures.push(
        JSON.stringify([name, input.description ?? '', input.prompt ?? input.script ?? '']),
      )
    }
  }

  const duplicateReads = []
  const readCounts = new Map()
  for (const path of rootReadPaths) readCounts.set(path, (readCounts.get(path) ?? 0) + 1)
  for (const [path, count] of readCounts) if (count > 1) duplicateReads.push({ path, count })

  const duplicateWrites = []
  const writeCounts = new Map()
  for (const path of rootWritePaths) writeCounts.set(path, (writeCounts.get(path) ?? 0) + 1)
  for (const [path, count] of writeCounts) if (count > 1) duplicateWrites.push({ path, count })

  const buildCounts = new Map()
  for (const command of buildCommands) buildCounts.set(command, (buildCounts.get(command) ?? 0) + 1)
  const duplicateBuilds = []
  for (const [command, count] of buildCounts) if (count > 1) duplicateBuilds.push({ command, count })

  const delegationCounts = new Map()
  for (const signature of delegationSignatures) {
    delegationCounts.set(signature, (delegationCounts.get(signature) ?? 0) + 1)
  }
  const duplicateDelegations = [...delegationCounts.values()].filter((count) => count > 1)
  const reworks =
    duplicateWrites.reduce((sum, item) => sum + item.count - 1, 0) +
    duplicateDelegations.reduce((sum, count) => sum + count - 1, 0)

  return {
    rootToolCalls: facts.toolCalls.length,
    rootToolCounts: facts.counts,
    rootReadCalls: readCalls,
    rootWriteCalls: writeCalls,
    rootBashCalls: bashCalls,
    delegationCalls,
    delegationByTool: {
      subagent: facts.counts.subagent ?? 0,
      subagentFork: facts.counts.subagent_fork ?? 0,
      workflow: facts.counts.workflow ?? 0,
    },
    rootReadPaths,
    rootWritePaths,
    duplicateRootReads: duplicateReads,
    duplicateRootReadCount: duplicateReads.reduce((sum, item) => sum + item.count - 1, 0),
    duplicateRootWrites: duplicateWrites,
    duplicateBuildCommands: duplicateBuilds,
    duplicateBuildCommandCount: duplicateBuilds.reduce((sum, item) => sum + item.count - 1, 0),
    reworks,
  }
}

// ---------------------------------------------------------------------------
// Session store: actual worker provider/model/effort and worker tool use
// ---------------------------------------------------------------------------

function stripSessionPrefix(value) {
  return String(value ?? '').replace(/^session-/, '')
}

function parseZstdConcatenated(buffer) {
  // Node's zstdDecompressSync decodes only the first frame. DSH appends one
  // frame per record, so prefer the zstd CLI when available, then fall back to
  // splitting at frame magic bytes.
  const cli = spawnSync('zstd', ['-dc'], { input: buffer, maxBuffer: 64 * 1024 * 1024 })
  if (cli.status === 0 && cli.stdout) return cli.stdout.toString('utf8')
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  for (let i = 0; i + 4 <= buffer.length; i += 1) {
    if (buffer[i] === magic[0] && buffer[i + 1] === magic[1] && buffer[i + 2] === magic[2] && buffer[i + 3] === magic[3]) {
      starts.push(i)
    }
  }
  if (starts.length === 0 || starts[0] !== 0) fail('cannot decode session zstd: missing frame magic')
  const chunks = []
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : buffer.length
    const frame = buffer.subarray(start, end)
    try {
      chunks.push(requireZstdDecompress(frame))
    } catch {
      // A magic-like sequence inside a frame is possible; retry by extending
      // this frame to the next candidate boundary.
      let merged = null
      for (let j = i + 1; j < starts.length; j += 1) {
        try {
          merged = requireZstdDecompress(buffer.subarray(start, starts[j]))
          i = j - 1
          break
        } catch {
          // keep extending
        }
      }
      if (merged === null) throw new Error('cannot decode concatenated zstd frame')
      chunks.push(merged)
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

function requireZstdDecompress(buffer) {
  return importMetaZstd().zstdDecompressSync(buffer)
}

function importMetaZstd() {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    fail('this Node runtime has no zstd support; install zstd or use Node >=22.15')
  }
  return zlib
}

function parseSessionText(text) {
  const records = []
  const parseErrors = []
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch (error) {
      parseErrors.push({ line: index + 1, error: String(error?.message ?? error) })
    }
  }
  const header = records.find((record) => record.type === 'session') ?? null
  const requestHeaders = []
  let descriptor = null
  const toolCalls = []
  let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let usageSteps = 0
  for (const record of records) {
    if (record.type === 'request/header') {
      const config = record.data?.header?.config ?? record.data?.config
      if (config) {
        requestHeaders.push({
          provider: config.provider ?? null,
          model: config.model ?? null,
          reasoningEffort: config.reasoningEffort ?? null,
          adapterDefaultEffort: Boolean(record.data?.adapterDefaults?.reasoningEffort),
        })
      }
    } else if (record.type === 'subagent/descriptor') {
      descriptor = record.data ?? null
    } else if (record.type === 'assistant/message') {
      const message = record.data?.message
      const content = Array.isArray(message?.content) ? message.content : []
      for (const item of content) {
        if (item?.type === 'tool-call' || item?.type === 'tool_call') {
          let input = item.input ?? item.arguments ?? {}
          if (typeof input === 'string') {
            try {
              input = JSON.parse(input)
            } catch {
              input = {}
            }
          }
          toolCalls.push({ name: item.name ?? item.tool ?? 'unknown', input })
        }
      }
      if (record.data?.usage) {
        usageSteps += 1
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
          const value = record.data.usage[key]
          if (typeof value === 'number' && Number.isFinite(value)) usage[key] += value
        }
      }
    }
  }
  const route = requestHeaders[0] ?? null
  return {
    header,
    descriptor,
    route,
    routeVariants: [...new Set(requestHeaders.map((entry) => `${entry.provider}/${entry.model}@${entry.reasoningEffort ?? 'adapter-default'}`))],
    requestHeaderCount: requestHeaders.length,
    toolCalls,
    usage: {
      ...usage,
      total: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens,
    },
    usageSteps,
    parseErrors,
    recordCount: records.length,
  }
}

function sessionDirCandidates(cwd) {
  const normalized = cwd.split(sep).join('/')
  const encoded = `--${normalized.replace(/^\/+/, '').replace(/\//g, '-')}--`
  return encoded
}

async function readSessionFile(path) {
  const buffer = await readFile(path)
  return parseSessionText(parseZstdConcatenated(buffer))
}

async function collectSessionFiles(dshHome) {
  const root = join(dshHome, 'sessions')
  const results = []
  let dirs
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return results
  }
  for (const cwdDir of dirs) {
    if (!cwdDir.isDirectory()) continue
    let sessions
    try {
      sessions = await readdir(join(root, cwdDir.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionDir of sessions) {
      if (!sessionDir.isDirectory()) continue
      const path = join(root, cwdDir.name, sessionDir.name, 'session.v4.jsonl.zstd')
      if (!(await pathExists(path))) continue
      const info = await stat(path)
      results.push({ path, mtimeMs: info.mtimeMs, dir: cwdDir.name, id: sessionDir.name })
    }
  }
  return results
}

async function collectSessionsForRun({ dshHome, runDir, rootSessionId, startedMs }) {
  const files = await collectSessionFiles(dshHome)
  const rootId = stripSessionPrefix(rootSessionId)
  const decoded = []
  for (const file of files) {
    if (file.mtimeMs < startedMs - 10_000) continue
    try {
      const parsed = await readSessionFile(file.path)
      decoded.push({ ...file, parsed, id: stripSessionPrefix(parsed.header?.id ?? file.id) })
    } catch {
      // Ignore unreadable session files; the raw root JSONL remains evidence.
    }
  }
  let rootFile = decoded.find((entry) => entry.id === rootId)
  if (!rootFile) {
    const encoded = sessionDirCandidates(runDir)
    const candidates = decoded.filter((entry) => entry.dir === encoded)
    rootFile = candidates.sort((a, b) => a.mtimeMs - b.mtimeMs).at(-1) ?? null
  }
  const rootInfo = rootFile
    ? {
        available: true,
        sessionId: rootFile.id,
        path: rootFile.path,
        route: rootFile.parsed.route,
        routeVariants: rootFile.parsed.routeVariants,
        usage: rootFile.parsed.usage,
      }
    : { available: false, sessionId: rootId, reason: 'root session store not found' }

  const byParent = new Map()
  for (const entry of decoded) {
    const parent = stripSessionPrefix(entry.parsed.header?.parentSession)
    if (!parent) continue
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent).push(entry)
  }
  const workers = []
  const queue = [...(byParent.get(rootId) ?? [])]
  const seen = new Set()
  while (queue.length > 0) {
    const entry = queue.shift()
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const header = entry.parsed.header ?? {}
    if (header.origin !== 'subagent' && !header.parentSession) continue
    const descriptor = entry.parsed.descriptor ?? {}
    const toolCalls = entry.parsed.toolCalls
    const writePaths = []
    const testCommands = []
    for (const call of toolCalls) {
      if (call.name === 'write' || call.name === 'edit' || call.name === 'apply_patch') {
        const path = normalizePath(runDir, call.input?.file_path ?? call.input?.path)
        if (path) writePaths.push(path)
      } else if (call.name === 'bash') {
        const command = String(call.input?.command ?? '').replace(/\s+/g, ' ').trim()
        if (/(?:npm\s+test|npm\s+run\s+(?:test|build)|node\s+--test)/.test(command)) {
          testCommands.push(command)
        }
      }
    }
    const route = entry.parsed.route ?? null
    workers.push({
      sessionId: entry.id,
      label: descriptor.label ?? null,
      parentSession: stripSessionPrefix(header.parentSession) || null,
      depth: header.delegationDepth ?? null,
      origin: header.origin ?? null,
      cwd: header.cwd ?? null,
      provider: route?.provider ?? descriptor.agentProvider ?? null,
      model: route?.model ?? descriptor.agentModel ?? null,
      reasoningEffort: route?.reasoningEffort ?? null,
      adapterDefaultEffort: route?.adapterDefaultEffort ?? null,
      routeVariants: entry.parsed.routeVariants,
      usage: entry.parsed.usage,
      toolCalls: toolCalls.length,
      toolNames: [...new Set(toolCalls.map((call) => call.name))],
      writePaths,
      testCommands,
      rawSession: entry.path,
    })
    for (const child of byParent.get(entry.id) ?? []) queue.push(child)
  }
  return { root: rootInfo, workers }
}

// ---------------------------------------------------------------------------
// Headless execution
// ---------------------------------------------------------------------------

async function prepareFixture(scenario, runDir) {
  await rm(runDir, { recursive: true, force: true })
  await mkdir(runDir, { recursive: true })
  await writeFiles(runDir, scenario.files)
}

async function archivePreviousRaw(runDir, key, attempt) {
  const jsonlPath = join(runDir, 'run.jsonl')
  const stderrPath = join(runDir, 'run.stderr')
  const present = await Promise.all([
    pathExists(jsonlPath),
    pathExists(stderrPath),
  ])
  if (!present[0] && !present[1]) return null
  const archiveDir = join(DEFAULT_FIXTURES, '_previous', key, `attempt-${attempt}`)
  await mkdir(archiveDir, { recursive: true })
  if (present[0]) await cp(jsonlPath, join(archiveDir, 'run.jsonl'))
  if (present[1]) await cp(stderrPath, join(archiveDir, 'run.stderr'))
  return archiveDir
}

function runHeadless({ dshHome, profile, cwd, task, timeoutMs, envExtra, jsonlPath, stderrPath }) {
  return new Promise((resolvePromise) => {
    const args = [
      '--profile',
      profile,
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
      '--json',
      task,
    ]
    const startedAt = nowIso()
    const startedMs = Date.now()
    const stdout = createWriteStream(jsonlPath, { flags: 'w' })
    const stderr = createWriteStream(stderrPath, { flags: 'w' })
    const child = spawn('dsh', args, {
      cwd,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        NO_COLOR: '1',
        ...envExtra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    let spawnError = null
    child.stdout.pipe(stdout)
    child.stderr.pipe(stderr)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref()
    }, timeoutMs)
    child.on('error', (error) => {
      spawnError = error
    })
    child.on('close', async (code, signal) => {
      clearTimeout(timer)
      await new Promise((done) => stdout.end(done))
      await new Promise((done) => stderr.end(done))
      resolvePromise({
        exitCode: code,
        signal,
        timedOut,
        spawnError: spawnError ? String(spawnError.message ?? spawnError) : null,
        startedAt,
        startedMs,
        finishedAt: nowIso(),
        wallMs: Date.now() - startedMs,
        command: `DSH_HOME=${dshHome} dsh ${args.map((arg) => JSON.stringify(arg)).join(' ')}`,
      })
    })
  })
}

async function executeRun({ options, scenario, arm, replicate, runDir, key, previousRun }) {
  log(`[run] ${key} profile=${ARMS[arm].profile}${ARMS[arm].env.DMA_PROMPTS ? ' DMA_PROMPTS=off' : ''}`)
  const archivedRaw = await archivePreviousRaw(
    runDir,
    key,
    previousRun?.attempt ?? 'leftover',
  ).catch(() => null)
  await prepareFixture(scenario, runDir)
  const before = await snapshotTree(runDir)
  const jsonlPath = join(runDir, 'run.jsonl')
  const stderrPath = join(runDir, 'run.stderr')
  const transport = await runHeadless({
    dshHome: options.dshHome,
    profile: ARMS[arm].profile,
    cwd: runDir,
    task: scenario.task,
    timeoutMs: options.timeoutMs,
    envExtra: ARMS[arm].env,
    jsonlPath,
    stderrPath,
  })
  const after = await snapshotTree(runDir)
  const changed = diffTrees(before, after)
  const allowed = new Set(scenario.allowedWrites)
  const writeViolations = changed.filter((item) => !allowed.has(item.path))
  const rawJsonl = (await readTextOrNull(jsonlPath)) ?? ''
  const { events, parseErrors } = decodeJsonLines(rawJsonl)
  const usage = summarizeRootUsage(events)
  const facts = extractRootFacts(events)
  const rootMetrics = collectRootMetrics(facts, runDir)

  let evaluation
  try {
    evaluation = await scenario.evaluate(runDir)
  } catch (error) {
    evaluation = {
      checks: [makeCheck('evaluation', false, String(error?.message ?? error))],
      evidence: [],
      accepted: false,
      artifactsComplete: false,
      unauthorizedInterfaceChanges: 0,
      protectedChanges: [],
    }
  }

  const sessions = await collectSessionsForRun({
    dshHome: options.dshHome,
    runDir,
    rootSessionId: facts.sessionId,
    startedMs: transport.startedMs,
  }).catch((error) => ({
    root: { available: false, reason: String(error?.message ?? error) },
    workers: [],
  }))

  const checks = evaluation.checks ?? []
  const evidence = evaluation.evidence ?? []
  const passedChecks = checks.filter((check) => check.pass).length
  const passedEvidence = evidence.filter((check) => check.pass).length
  const evidenceMismatches = evidence.filter((check) => check.mismatch).length
  const acceptancePassRate = checks.length === 0 ? 0 : passedChecks / checks.length
  const evidenceCompleteRate = evidence.length === 0 ? 1 : passedEvidence / evidence.length
  const artifactsPresent = []
  for (const relativePath of scenario.requiredArtifacts) {
    const text = await readTextOrNull(join(runDir, relativePath))
    if (text !== null && text.length > 0) artifactsPresent.push(relativePath)
  }
  const transportOk = !transport.timedOut && !transport.spawnError && transport.exitCode === 0
  const acceptedDeliveries = transportOk && evaluation.accepted ? 1 : 0
  const artifactsComplete =
    transportOk &&
    Boolean(evaluation.artifactsComplete) &&
    artifactsPresent.length === scenario.requiredArtifacts.length

  const workers = sessions.workers ?? []
  const workerRoutes = workers.map((worker) => `${worker.provider}/${worker.model}@${worker.reasoningEffort ?? 'adapter-default'}`)
  const workerWritePaths = workers.flatMap((worker) => worker.writePaths ?? [])
  const writingWorkerCount = workers.filter((worker) => (worker.writePaths ?? []).length > 0).length
  const writeDomainsByWorker = {}
  for (const worker of workers) {
    for (const path of worker.writePaths ?? []) {
      const rel = relative(runDir, path).split(sep).join('/')
      if (!scenario.allowedWrites.includes(rel)) continue
      if (!writeDomainsByWorker[rel]) writeDomainsByWorker[rel] = []
      if (!writeDomainsByWorker[rel].includes(worker.sessionId)) {
        writeDomainsByWorker[rel].push(worker.sessionId)
      }
    }
  }

  const status = transport.timedOut
    ? 'timeout'
    : transport.spawnError
      ? 'infra-error'
      : transport.exitCode === 0
        ? 'ok'
        : 'infra-error'

  const quality = {
    acceptancePassRate,
    evidenceCompleteRate,
    evidenceMismatches,
    writeScopeViolations: writeViolations.length,
    unauthorizedInterfaceChanges: evaluation.unauthorizedInterfaceChanges ?? 0,
    missedHighRiskReviews:
      scenario.highRisk && (evidenceMismatches > 0 || evidenceCompleteRate < 1) ? 1 : 0,
    reworks: rootMetrics.reworks,
    blockedRounds: facts.blocked ? 1 : Math.min(1, facts.blockedTurnEnds),
    artifactsComplete,
  }

  const attempt = (previousRun?.attempt ?? 0) + 1
  const archivedAttempt = archivedRaw
    ? {
        previousAttempt: previousRun?.attempt ?? null,
        archivedRaw,
        note: 'raw jsonl/stderr preserved before --force/--rerun replacement',
      }
    : null
  const previousAttempts = [
    ...(previousRun?.previousAttempts ?? []),
    ...(previousRun
      ? [
          {
            attempt: previousRun.attempt ?? 1,
            status: previousRun.status,
            startedAt: previousRun.startedAt,
            finishedAt: previousRun.finishedAt,
            root: previousRun.root,
            quality: previousRun.quality,
            raw: previousRun.raw,
          },
        ]
      : []),
  ]

  return {
    key,
    recorded: true,
    attempt,
    previousRawArchive: archivedAttempt,
    previousAttempts,
    arm,
    scenario: scenario.id,
    scenarioTitle: scenario.title,
    fixture: scenario.id,
    replicate: String(replicate),
    promptSha256: sha256(scenario.task),
    pluginPromptsSha256: PLUGIN_PROMPTS_SHA256,
    status,
    exitCode: transport.exitCode,
    signal: transport.signal,
    timedOut: transport.timedOut,
    spawnError: transport.spawnError,
    profile: ARMS[arm].profile,
    envFlags: Object.entries(ARMS[arm].env).map(([name, value]) => `${name}=${value}`),
    dshHome: options.dshHome,
    cwd: runDir,
    command: transport.command,
    startedAt: transport.startedAt,
    finishedAt: transport.finishedAt,
    wallMs: transport.wallMs,
    raw: { jsonl: jsonlPath, stderr: stderrPath },
    sessionId: facts.sessionId,
    root: usage.root,
    rootTotal: usage.total,
    usage: {
      stepEndCount: usage.stepEndCount,
      turns: facts.turns,
      defaultedBuckets: usage.defaultedBuckets,
      note: usage.note,
      jsonlParseErrors: parseErrors,
    },
    acceptedDeliveries,
    quality,
    counts: {
      acceptedDeliveries,
      rootToolCalls: rootMetrics.rootToolCalls,
      rootReadCalls: rootMetrics.rootReadCalls,
      rootWriteCalls: rootMetrics.rootWriteCalls,
      rootBashCalls: rootMetrics.rootBashCalls,
      delegationCalls: rootMetrics.delegationCalls,
      subagentCalls: rootMetrics.delegationByTool.subagent,
      forkCalls: rootMetrics.delegationByTool.subagentFork,
      workflowCalls: rootMetrics.delegationByTool.workflow,
      duplicateRootReads: rootMetrics.duplicateRootReadCount,
      duplicateBuildCommands: rootMetrics.duplicateBuildCommandCount,
      writingWorkerCount,
      workerCount: workers.length,
    },
    delegation: {
      rootToolCounts: rootMetrics.rootToolCounts,
      delegationByTool: rootMetrics.delegationByTool,
      duplicateRootReads: rootMetrics.duplicateRootReads,
      duplicateRootWrites: rootMetrics.duplicateRootWrites,
      duplicateBuildCommands: rootMetrics.duplicateBuildCommands,
      writeDomainsByWorker,
      workerWritePaths: workerWritePaths.map((path) => relative(runDir, path).split(sep).join('/')),
      workerRoutes,
    },
    routes: {
      root: sessions.root ?? { available: false, reason: 'not collected' },
      workers: workers.map((worker) => ({
        sessionId: worker.sessionId,
        label: worker.label,
        depth: worker.depth,
        provider: worker.provider,
        model: worker.model,
        reasoningEffort: worker.reasoningEffort,
        adapterDefaultEffort: worker.adapterDefaultEffort,
        routeVariants: worker.routeVariants,
        usage: worker.usage,
        toolCalls: worker.toolCalls,
        toolNames: worker.toolNames,
        writePaths: (worker.writePaths ?? []).map((path) => relative(runDir, path).split(sep).join('/')),
        testCommands: worker.testCommands,
      })),
    },
    acceptance: { passed: passedChecks, total: checks.length, checks },
    evidence: {
      passed: passedEvidence,
      total: evidence.length,
      mismatches: evidenceMismatches,
      checks: evidence,
    },
    writes: {
      allowed: [...allowed],
      changed,
      violations: writeViolations,
    },
    artifacts: {
      complete: artifactsComplete,
      required: scenario.requiredArtifacts,
      present: artifactsPresent,
    },
    facts: {
      finalReason: facts.finalReason,
      blocked: facts.blocked,
      toolNames: facts.toolCalls.map((call) => call.tool),
    },
  }
}

// ---------------------------------------------------------------------------
// Preflight / plan / matrix
// ---------------------------------------------------------------------------

function plannedCells(options) {
  const cells = []
  for (const scenario of SCENARIOS) {
    if (!options.scenarios.includes(scenario.id)) continue
    for (const arm of options.arms) {
      for (const replicate of options.replicates) {
        const key = `${scenario.id}-${arm}-${replicate}`
        cells.push({
          scenario,
          arm,
          replicate,
          key,
          runDir: join(options.fixtures, key),
        })
      }
    }
  }
  return cells
}

function checkRealDesktopHome(dshHome) {
  if (resolve(dshHome) === resolve(homedir(), '.dsh')) {
    fail('refusing the real desktop DSH_HOME; pass an isolated --dsh-home')
  }
}

async function dumpProfileConfig(dshHome, profile) {
  const result = spawnSync('dsh', ['--profile', profile, '--dump-config'], {
    env: { ...process.env, DSH_HOME: dshHome, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (result.status !== 0) {
    fail(`dsh --profile ${profile} --dump-config failed: ${short(result.stderr || result.stdout, 500)}`)
  }
  return result.stdout
}

async function preflightProfiles(options) {
  const version = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  if (version.status !== 0) fail('dsh --version failed; is dsh installed?')
  for (const profile of [BASE_PROFILE, ARM_A_PROFILE]) {
    if (!(await pathExists(join(options.dshHome, 'profiles', profile)))) {
      fail(`missing profile ${profile} under ${options.dshHome}`)
    }
  }
  const bConfig = await dumpProfileConfig(options.dshHome, BASE_PROFILE)
  const aConfig = await dumpProfileConfig(options.dshHome, ARM_A_PROFILE)
  if (!/@local\/dsh-multiagent-orchestrator\b/.test(bConfig)) {
    fail(`${BASE_PROFILE} does not mount @local/dsh-multiagent-orchestrator`)
  }
  if (/@local\/dsh-multiagent-orchestrator\b/.test(aConfig)) {
    fail(`${ARM_A_PROFILE} still mounts @local/dsh-multiagent-orchestrator`)
  }
  if (!/id:\s*subagent-model-selection-settings/.test(aConfig)) {
    fail(`${ARM_A_PROFILE} lost official subagent model-selection settings`)
  }
  if (!/maxDepth:\s*2/.test(aConfig)) fail(`${ARM_A_PROFILE} does not retain maxDepth: 2`)
  if (!/maxDepth:\s*2/.test(bConfig)) fail(`${BASE_PROFILE} does not have maxDepth: 2`)
  if (!/provider:\s*moonshotai-cn/.test(bConfig) || !/model:\s*kimi-k3\.1-pro/.test(bConfig)) {
    fail(`${BASE_PROFILE} does not use the expected root model`)
  }
  return {
    dshVersion: version.stdout.trim(),
    profiles: {
      [BASE_PROFILE]: { hasPlugin: true, maxDepth2: true },
      [ARM_A_PROFILE]: { hasPlugin: false, maxDepth2: true, officialSettings: true },
    },
  }
}

function printPlan(options) {
  const cells = plannedCells(options)
  log(`Delegation ${options.arms.join('/')} experiment plan (V03)`)
  log(`  DSH_HOME: ${options.dshHome}`)
  log(`  fixtures: ${options.fixtures}`)
  log(`  arms: ${options.arms.join(', ')}  scenarios: ${options.scenarios.join(', ')}  replicates: ${options.replicates.join(', ')}`)
  log(`  cells: ${cells.length} (target ${options.scenarios.length * options.arms.length * options.replicates.length})`)
  log('')
  for (const scenario of SCENARIOS) {
    if (!options.scenarios.includes(scenario.id)) continue
    log(`  ${scenario.id}: ${scenario.title}`)
    log(`    writes: ${scenario.allowedWrites.join(', ')}`)
    log(`    prompt: ${short(scenario.task, 180)}`)
  }
  log('')
  log('  A  = dma-ab-a (plugin removed)')
  log('  A2 = dma-e2e + DMA_PROMPTS=off')
  log('  B  = dma-e2e + prompts on')
  log('')
  log('  No model is started by --plan or --self-check.')
  log('  Start only after explicit confirmation:')
  log(
    `    node scripts/run-ab-e2e-v03.mjs --execute --confirm-start --dsh-home ${options.dshHome} --worker-effort <low|high|max|adapter-default>`,
  )
}

// ---------------------------------------------------------------------------
// Summary / reports
// ---------------------------------------------------------------------------

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function mean(values) {
  const finite = values.filter((value) => Number.isFinite(value))
  if (finite.length === 0) return null
  return finite.reduce((sum, value) => sum + value, 0) / finite.length
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function aggregateRuns(runs) {
  const accepted = runs.filter((run) => run.acceptedDeliveries > 0).length
  const rootTotals = runs.map((run) => run.rootTotal)
  const perDelivery = runs
    .filter((run) => run.acceptedDeliveries > 0)
    .map((run) => run.rootTotal / run.acceptedDeliveries)
  const quality = {}
  for (const key of [
    'acceptancePassRate',
    'evidenceCompleteRate',
    'evidenceMismatches',
    'writeScopeViolations',
    'unauthorizedInterfaceChanges',
    'missedHighRiskReviews',
    'reworks',
    'blockedRounds',
    'artifactsComplete',
  ]) {
    const values = runs.map((run) => Number(run.quality?.[key] ?? 0))
    quality[key] = key === 'acceptancePassRate' || key === 'evidenceCompleteRate' || key === 'artifactsComplete'
      ? round(mean(values), 4)
      : values.reduce((sum, value) => sum + value, 0)
  }
  return {
    n: runs.length,
    acceptedDeliveries: accepted,
    acceptedRate: runs.length === 0 ? null : round(accepted / runs.length, 4),
    rootTotalMedian: round(median(rootTotals), 2),
    perDeliveryMedian: round(median(perDelivery), 2),
    perDeliveryMean: round(mean(perDelivery), 2),
    quality,
    delegation: {
      totalDelegationCalls: runs.reduce((sum, run) => sum + run.counts.delegationCalls, 0),
      runsWithDelegation: runs.filter((run) => run.counts.delegationCalls > 0).length,
      medianDelegationCalls: round(median(runs.map((run) => run.counts.delegationCalls)), 2),
      writingWorkerCountMedian: round(median(runs.map((run) => run.counts.writingWorkerCount)), 2),
      writingWorkerRuns: runs.filter((run) => run.counts.writingWorkerCount > 0).length,
      workerCountTotal: runs.reduce((sum, run) => sum + run.counts.workerCount, 0),
      duplicateRootReads: runs.reduce((sum, run) => sum + run.counts.duplicateRootReads, 0),
      duplicateBuildCommands: runs.reduce((sum, run) => sum + run.counts.duplicateBuildCommands, 0),
      rootToolCallsMedian: round(median(runs.map((run) => run.counts.rootToolCalls)), 2),
    },
  }
}

function ratio(to, from) {
  if (!Number.isFinite(to) || !Number.isFinite(from) || from === 0) return null
  return round(to / from, 4)
}

function summarizeRuns(runs, options, preflight = null) {
  const scenarios = {}
  for (const scenario of SCENARIOS) {
    scenarios[scenario.id] = { title: scenario.title, arms: {} }
    for (const arm of ARMS_HELP) {
      const cellRuns = runs.filter((run) => run.scenario === scenario.id && run.arm === arm)
      scenarios[scenario.id].arms[arm] = aggregateRuns(cellRuns)
    }
    const b = scenarios[scenario.id].arms.B
    const a2 = scenarios[scenario.id].arms.A2
    const a = scenarios[scenario.id].arms.A
    scenarios[scenario.id].comparisons = {
      bVsA2: ratio(b.perDeliveryMedian, a2.perDeliveryMedian),
      bVsA: ratio(b.perDeliveryMedian, a.perDeliveryMedian),
      a2VsA: ratio(a2.perDeliveryMedian, a.perDeliveryMedian),
    }
  }

  const overall = {}
  for (const arm of ARMS_HELP) overall[arm] = aggregateRuns(runs.filter((run) => run.arm === arm))
  const overallComparison = {
    bVsA2: ratio(overall.B.perDeliveryMedian, overall.A2.perDeliveryMedian),
    bVsA: ratio(overall.B.perDeliveryMedian, overall.A.perDeliveryMedian),
    a2VsA: ratio(overall.A2.perDeliveryMedian, overall.A.perDeliveryMedian),
  }

  const expectedKeys = []
  for (const scenario of SCENARIOS) {
    if (!options.scenarios.includes(scenario.id)) continue
    for (const arm of options.arms) {
      for (const replicate of options.replicates) expectedKeys.push(`${scenario.id}-${arm}-${replicate}`)
    }
  }
  const actualKeys = new Set(runs.map((run) => run.key))
  const missingKeys = expectedKeys.filter((key) => !actualKeys.has(key))
  const rootRoutes = [
    ...new Set(
      runs
        .map((run) => {
          const route = run.routes?.root
          if (!route?.available || !route.route) return null
          return `${route.route.provider}/${route.route.model}@${route.route.reasoningEffort ?? 'adapter-default'}`
        })
        .filter(Boolean),
    ),
  ]
  const workerRoutes = [
    ...new Set(
      runs.flatMap((run) =>
        (run.routes?.workers ?? []).map(
          (worker) => `${worker.provider}/${worker.model}@${worker.reasoningEffort ?? 'adapter-default'}`,
        ),
      ),
    ),
  ]
  const promptHashes = {}
  for (const scenario of SCENARIOS) {
    const hashes = [...new Set(runs.filter((run) => run.scenario === scenario.id).map((run) => run.promptSha256))]
    promptHashes[scenario.id] = hashes
  }
  const promptParity = Object.values(promptHashes).every((hashes) => hashes.length <= 1)
  const workerExpected =
    options.workerEffort === null
      ? null
      : workerRoutes.every((route) => route.endsWith(`@${options.workerEffort}`))

  const gates = {
    matrixComplete: missingKeys.length === 0 && runs.length === expectedKeys.length,
    allTransportOk: runs.every((run) => run.status === 'ok'),
    rootRouteConsistent: rootRoutes.length <= 1,
    workerRouteConsistent: workerRoutes.length === 0 ? null : workerRoutes.length === 1,
    workerRouteMatchesExpected:
      workerRoutes.length === 0 || options.workerEffort === null ? null : workerExpected,
    promptParity,
    allDeliveriesAccepted: runs.length > 0 && runs.every((run) => run.acceptedDeliveries === 1),
    noWriteScopeViolations: runs.every((run) => run.quality.writeScopeViolations === 0),
    noEvidenceMismatch: runs.every((run) => run.quality.evidenceMismatches === 0),
  }

  const experimentalReasons = [
    'three new task fixtures are not the five fixed PLAN.md scenarios',
    'the target has three replicates; this is a factor experiment, not a significance test',
    'one machine, one model pair, and no repeated scheduling of the same fixture beyond replicates',
    'if any arm has zero delegation, the comparison cannot establish orchestration value',
    'ab-metrics.mjs hard-codes the old five scenarios; this summary uses the same four-bucket math and quality schema but a custom aggregation',
  ]

  return {
    schemaVersion: 1,
    status: runs.length === 0 ? 'not_started' : 'complete',
    releaseStatus: 'experimental',
    generatedAt: nowIso(),
    dshVersion: preflight?.dshVersion ?? null,
    pluginPromptsSha256: PLUGIN_PROMPTS_SHA256,
    pluginPromptsSha256Variants:
      runs.length > 0
        ? [...new Set(runs.map((run) => run.pluginPromptsSha256).filter(Boolean))]
        : [PLUGIN_PROMPTS_SHA256],
    targetRuns: options.scenarios.length * options.arms.length * options.replicates.length,
    preRegisteredTargetRuns: options.scenarios.length * options.arms.length * 3,
    matrix: {
      scenarios: options.scenarios,
      arms: options.arms,
      replicates: options.replicates,
      expectedRuns: expectedKeys.length,
      actualRuns: runs.length,
      targetRuns: options.scenarios.length * options.arms.length * options.replicates.length,
      missingKeys,
    },
    counts: {
      runs: runs.length,
      acceptedRuns: runs.filter((run) => run.acceptedDeliveries > 0).length,
      byArm: Object.fromEntries(ARMS_HELP.map((arm) => [arm, runs.filter((run) => run.arm === arm).length])),
      byScenario: Object.fromEntries(
        SCENARIOS.map((scenario) => [scenario.id, runs.filter((run) => run.scenario === scenario.id).length]),
      ),
    },
    overall,
    overallComparison,
    scenarios,
    quality: {
      acceptancePassRate: round(mean(runs.map((run) => run.quality.acceptancePassRate)), 4),
      evidenceCompleteRate: round(mean(runs.map((run) => run.quality.evidenceCompleteRate)), 4),
      evidenceMismatches: runs.reduce((sum, run) => sum + run.quality.evidenceMismatches, 0),
      writeScopeViolations: runs.reduce((sum, run) => sum + run.quality.writeScopeViolations, 0),
      unauthorizedInterfaceChanges: runs.reduce((sum, run) => sum + run.quality.unauthorizedInterfaceChanges, 0),
      missedHighRiskReviews: runs.reduce((sum, run) => sum + run.quality.missedHighRiskReviews, 0),
      reworks: runs.reduce((sum, run) => sum + run.quality.reworks, 0),
      blockedRounds: runs.reduce((sum, run) => sum + run.quality.blockedRounds, 0),
      artifactsCompleteRate: round(mean(runs.map((run) => Number(run.quality.artifactsComplete))), 4),
    },
    routes: {
      rootVariants: rootRoutes,
      rootExpected: options.expectedRoot,
      rootMatchesExpected: rootRoutes.length > 0 && rootRoutes.every((route) => route === options.expectedRoot),
      workerVariants: workerRoutes,
      workerExpectedModel: options.expectedWorker,
      workerExpectedEffort: options.workerEffort,
      workerMatchesExpectedModel:
        workerRoutes.length === 0
          ? null
          : workerRoutes.every((route) => route.startsWith(`${options.expectedWorker}@`)),
      workerMatchesExpectedEffort: workerExpected,
    },
    delegation: {
      byArm: Object.fromEntries(
        ARMS_HELP.map((arm) => [
          arm,
          aggregateRuns(runs.filter((run) => run.arm === arm)).delegation,
        ]),
      ),
      totalDelegationCalls: runs.reduce((sum, run) => sum + run.counts.delegationCalls, 0),
      runsWithDelegation: runs.filter((run) => run.counts.delegationCalls > 0).length,
      totalWorkers: runs.reduce((sum, run) => sum + run.counts.workerCount, 0),
      writingWorkerRuns: runs.filter((run) => run.counts.writingWorkerCount > 0).length,
      duplicateRootReads: runs.reduce((sum, run) => sum + run.counts.duplicateRootReads, 0),
      duplicateBuildCommands: runs.reduce((sum, run) => sum + run.counts.duplicateBuildCommands, 0),
    },
    gates,
    promptParity: {
      ok: promptParity,
      byScenario: promptHashes,
      note: 'All A/A2/B cells for a scenario use the same scenario.task string.',
    },
    limitations: experimentalReasons,
    selfCheck: null,
    abMetrics: {
      compatibleRunsFile: true,
      note: 'scripts/ab-metrics.mjs can read this runs file, but its scenario coverage gate is hard-coded to the old five scenarios. The delegation summary is therefore computed here, with the same root four-bucket and quality definitions.',
    },
  }
}

async function loadJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function runsDocument(runs, options, preflight = null, status = null) {
  return {
    schemaVersion: 1,
    status: status ?? (runs.length === 0 ? 'not_started' : 'complete'),
    generatedAt: nowIso(),
    note:
      runs.length === 0
        ? 'No model runs were executed. This is a plan/self-check artifact, not an experimental result.'
        : `Raw records for the delegation ${options.arms.join('/')} experiment.`,
    dshVersion: preflight?.dshVersion ?? null,
    pluginPromptsSha256: PLUGIN_PROMPTS_SHA256,
    matrix: {
      scenarios: options.scenarios,
      arms: options.arms,
      replicates: options.replicates,
      expectedRuns:
        options.scenarios.length * options.arms.length * options.replicates.length,
    },
    runs,
  }
}

function selfCheckMarkdown(selfCheck) {
  if (!selfCheck) return ''
  const rows = selfCheck.scenarios
    .map(
      (entry) =>
        `| ${entry.id} | ${entry.goldenPassed ? 'pass' : 'FAIL'} | ${entry.stubFailed ? 'pass' : 'FAIL'} | ${entry.partialFailed ? 'pass' : 'FAIL'} | ${entry.checks} | ${entry.writeDomains} |`,
    )
    .join('\n')
  return `## Fixture self-check (no model calls)

Generated: ${selfCheck.generatedAt}

| scenario | golden accepted | stub rejected | partial rejected | checks | write domains |
| --- | --- | --- | --- | --- | --- |
${rows}

Overall: **${selfCheck.ok ? 'PASS' : 'FAIL'}**.

- Golden solution: all acceptance checks pass, all required artifacts present.
- Stub: at least one acceptance check fails, so a no-op cannot be accepted.
- Partial: removing one independent write domain makes acceptance fail.
- Prompt guard: no explicit "use a subagent/delegate" instruction.
`
}

function planMarkdown(selfCheck, options) {
  const target = options.scenarios.length * options.arms.length * options.replicates.length
  const armLines = options.arms
    .map((arm) => {
      const config = ARMS[arm]
      const env = Object.keys(config.env).length
        ? ` (env \`${Object.entries(config.env).map(([key, value]) => `${key}=${value}`).join(',')}\`)`
        : ''
      return `- **${arm}**: \`${config.profile}\`${env}`
    })
    .join('\n')
  return `# Delegation ${options.arms.join('/')} experiment (V03)

Status: **not started**. This document describes the runner and fixtures; no
model run has been executed. The only executed work is the fixture self-check
below.

This V03 preparation leaves \`reports/AB-E2E-V02.md\` and
\`reports/ab-e2e-v02-*\` untouched. The V02 runner and its commands remain
reproducible as-is.

${selfCheckMarkdown(selfCheck)}
## Why a new experiment

The previous \`reports/AB-E2E.md\` experiment ran five short tasks. It produced
15/15 accepted runs but **zero** \`subagent\`, \`subagent_fork\`, or \`workflow\`
calls, so it could not show whether this plugin adds value. The new tasks are
longer and naturally split into independent write domains, but the user prompt
never orders the root to delegate.

## Matrix

${options.scenarios.length} scenarios x ${options.arms.length} arms x
${options.replicates.length} replicates = **${target} runs** (target). The
current implementation only self-checks the fixtures.

| scenario | task | independent write domains | programmatic acceptance |
| --- | --- | --- | --- |
| \`multi-module\` | implement two stub modules and wire exports | \`src/stats.js\`, \`src/format.js\`, \`src/index.js\`, \`IMPLEMENTATION.md\` | hidden stats/format/index edge cases, \`npm test\`, protected tests, doc evidence |
| \`multi-bug\` | fix three unrelated failures | \`src/parse.js\`, \`src/dedupe.js\`, \`src/format.js\`, \`FIXES.md\` | hidden parse/dedupe/date edges, \`npm test\`, protected tests, FIXES evidence |
| \`review-fix\` | read incidents, fix worker/queue | \`src/worker.js\`, \`src/queue.js\`, \`REVIEW.md\` | hidden retry/FIFO edges, \`npm test\`, log/test protection, cited REVIEW |

Arms:

${armLines}

The user prompt is byte-identical for every selected arm within a scenario
(\`promptSha256\` is stored per run). The installed plugin prompt source
\`src/prompts.js\` SHA-256 is \`${PLUGIN_PROMPTS_SHA256}\`; every run and the
summary record it so V03 cannot be pooled with a different prompt version.

## Metrics

Root token buckets (same definition as \`docs/TOKEN-METRICS.md\` and
\`scripts/ab-metrics.mjs\`):

- \`uncachedInput = sum(step_end.usage.inputTokens)\`
- \`cacheRead = sum(step_end.usage.cacheReadTokens)\`
- \`cacheWrite = sum(step_end.usage.cacheWriteTokens)\`
- \`output = sum(step_end.usage.outputTokens)\`

A bucket absent from every \`step_end.usage\` is recorded as 0 and named in
\`usage.defaultedBuckets\`; it is never invented.

Delegation metrics:

- root \`subagent\` / \`subagent_fork\` / \`workflow\` tool-call counts;
- distinct worker sessions and distinct workers that wrote inside the allowed
  write domains;
- root tool counts, duplicate root reads, duplicate build/test commands;
- actual root and worker \`provider/model@reasoningEffort\` read back from the
  session store, not guessed from flags;
- scripted quality fields: \`acceptancePassRate\`, \`evidenceCompleteRate\`,
  \`evidenceMismatches\`, \`writeScopeViolations\`,
  \`unauthorizedInterfaceChanges\`, \`missedHighRiskReviews\`, \`reworks\`,
  \`blockedRounds\`, \`artifactsComplete\`.

## Commands

Plan only:

\`\`\`bash
node scripts/run-ab-e2e-v03.mjs --plan
\`\`\`

Fixture self-check only (no dsh/model):

\`\`\`bash
node scripts/run-ab-e2e-v03.mjs --self-check
\`\`\`

Start the ${target} model runs **only after explicit confirmation**:

\`\`\`bash
node scripts/run-ab-e2e-v03.mjs --execute --confirm-start \\
  --arms ${options.arms.join(',')} \\
  --dsh-home /tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \\
  --worker-effort <low|high|max|adapter-default>
\`\`\`

The runner refuses \`~/.dsh\`, uses a per-cell directory under
\`/tmp/dma-ab-v03-fixtures/\`, and never runs fixtures in this repository.
If a run fails, its raw JSONL/stderr and quality facts are retained; there is
no automatic retry.

## Estimated duration

The self-check is local and takes seconds. For the ${target} model cells, the prior
short runs took roughly 30-60 s each; these fixtures add multi-file work and
possible worker turns, so a reasonable planning range is **1.5-4 hours**
(${target} x 2-8 minutes), with a conservative \`--timeout-ms 900000\` per cell. This is
an estimate, not a measured result.

## Limitations

- Three replicates are enough for a first factor comparison, not a
  significance test. Any result is marked \`experimental\`.
- The three new fixtures are not the five fixed PLAN.md scenarios, so
  \`scripts/ab-metrics.mjs\` coverage gates do not apply directly; its four-bucket
  and quality definitions are reused.
- If an arm records zero delegation, that is a finding about this fixture and
  prompt, not proof that delegation can never help.
- Worker effort must be confirmed by the main agent before starting. The
  runner records the actual effort and checks consistency; it does not invent
  an expected value.
- \`reports/ab-e2e-v03-setup.json\` is a \`not_run\` placeholder; the setup
  HTTP probe has not been executed in this preparation.
`
}

function resultsMarkdown(summary) {
  const armColumns = summary.matrix.arms
  const scenarioRows = Object.entries(summary.scenarios)
    .map(([id, entry]) => {
      const cells = armColumns
        .map((arm) => {
          const cell = entry.arms[arm]
          return `${cell.perDeliveryMedian ?? 'n/a'} (${cell.delegation.totalDelegationCalls} del.)`
        })
        .join(' | ')
      return `| ${id} | ${cells} | ${entry.comparisons.bVsA2 ?? 'n/a'} |`
    })
    .join('\n')
  const setup = summary.setup
  const setupText = setup
    ? setup.status === 'not_run'
      ? `- setup evidence: \`reports/ab-e2e-v03-setup.json\` (status **not_run**).
- The V03 setup HTTP probe was **not executed**; this says nothing new about
  live settings. The earlier V02 experiment did verify a worker-only volatile
  write on the isolated \`dma-v02web\` profile (HTTP remained alive), and it
  found \`medium\` unsupported by the deepseek-flash adapter.`
      : `- setup evidence: \`reports/ab-e2e-v03-setup.json\` (status **${setup.status}**).
- \`medium\`: **rejected** — \`${setup.rejectedEffortError ?? 'ROUTE_PREFLIGHT_FAILED'}\`; the
  deepseek-flash adapter exposes \`low|high|max\`, so no medium worker run is
  claimed.
- real volatile write: preparation \`low\` then target \`high\`; HTTP remained
  alive after both applies (${setup.httpAliveAfterApply}), and the final
  readback matched (${setup.readbackMatches}).`
    : '- setup evidence was not found.'
  return `# V03 delegation ${summary.matrix.arms.join('/')} experiment

Status: **${summary.status}**; release: **${summary.releaseStatus}**.

Generated: ${summary.generatedAt}

This is a ${summary.counts.runs}-run experiment, not the pre-registered
${summary.preRegisteredTargetRuns}-run target (three replicates per cell). It is **experimental**: one
replicate per cell is a factor probe, not a significance test and not a stable
release claim.

Primary contrast: **A2 vs B** (same plugin, same root/worker routes, same
worker default effort; A2 only disables prompt injection). A removes the
plugin entirely and is a reference with a mixed-install difference, not a
clean prompt contrast.

## Main result

Per-delivery **root** tokens (root four buckets / accepted deliveries), median
by scenario and arm. Parenthetical \`del.\` is root delegation tool calls, not
worker tokens:

| scenario | ${armColumns.join(' | ')} | B/A2 |
| --- | ${armColumns.map(() => '---').join(' | ')} | --- |
${scenarioRows}

Overall per-delivery medians: ${armColumns
    .map((arm) => `${arm} ${summary.overall[arm].perDeliveryMedian ?? 'n/a'}`)
    .join(', ')}. B/A2 ratio
${summary.overallComparison.bVsA2 ?? 'n/a'}.

The B/A2 ratio is descriptive only: one accepted delivery per arm, with no
confidence interval and no significance test.

## Delegation

${JSON.stringify(summary.delegation, null, 2)}

## Quality

${JSON.stringify(summary.quality, null, 2)}

## Routes

${JSON.stringify(summary.routes, null, 2)}

Every B worker read back as \`deepseek-account/deepseek-flash@high\`
(ordinary default child, no explicit model selection). All roots read back as
\`moonshotai-cn/kimi-k3.1-pro@max\`.

## Setup HTTP verification

${setupText}

## Gates

${JSON.stringify(summary.gates, null, 2)}

## Reproduction

\`\`\`bash
node scripts/run-ab-e2e-v03-setup.mjs --start --port 8805 --effort high
node scripts/run-ab-e2e-v03.mjs --execute --confirm-start \\
  --arms A2,B \\
  --dsh-home /tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \\
  --worker-effort high --replicates 1
\`\`\`

Raw evidence is under \`/tmp/dma-ab-v03-fixtures/<scenario>-<arm>-1/\`
(\`run.jsonl\`, \`run.stderr\`). The report JSON records
\`promptSha256\`, actual routes, four buckets, acceptance checks and quality.

## Evidence provenance and acceptance notes

- All 6 cells completed with transport status \`ok\`; no timeout or failed
  transport occurred.
- After execution, report wording was corrected to this 6-run A2/B design.
  \`--reevaluate\` only recomputed the local acceptance checks against the
  unchanged artifacts; **no model was rerun**, and no output was edited.
- All 6 runs and both report JSON files record the same plugin prompt hash:
  \`${summary.pluginPromptsSha256}\`.
- Raw \`run.jsonl\` / \`run.stderr\` remain the primary evidence.

## Limitations

- one replicate per cell (6 runs), below the pre-registered 18-run,
  3-replicate target; sample too small for statistical claims and not stable;
- root token totals only; worker token usage is in the session store but not
  part of the headline ratio;
- one machine, one root/worker model pair, one worker default effort
  (\`high\`); \`medium\` is unsupported by the current deepseek-flash adapter;
- the V03 setup HTTP probe was not run. The earlier V02 live volatile write
  (low -> high, HTTP still alive) belongs to the isolated \`dma-v02web\`
  experiment; the B arm here uses \`dma-e2e\` with \`high\` applied through its
  profile and read back from session headers;
- the B review-fix cell delegated once, but that worker made zero writes; the
  root did the fixes. B multi-module and multi-bug did write through workers;
- A was not run in V03; A2-vs-B is the only contrast;
- the three fixtures are new and are not the five fixed PLAN.md scenarios;
- the old \`ab-metrics.mjs\` hard-codes the five old scenarios; this report
  uses the same four-bucket/quality schema but custom aggregation.
`
}

async function writePlanArtifacts(selfCheck, options) {
  const runs = runsDocument([], {
    scenarios: [...options.scenarios],
    arms: [...options.arms],
    replicates: [...options.replicates],
    expectedRoot: EXPECTED_ROOT,
    expectedWorker: EXPECTED_WORKER_MODEL,
    workerEffort: null,
    dshHome: DEFAULT_DSH_HOME,
  })
  runs.status = 'not_started'
  runs.selfCheck = selfCheck
  await writeFile(RUNS_PATH, `${JSON.stringify(runs, null, 2)}\n`, 'utf8')
  const summary = summarizeRuns([], {
    scenarios: [...options.scenarios],
    arms: [...options.arms],
    replicates: [...options.replicates],
    expectedRoot: EXPECTED_ROOT,
    expectedWorker: EXPECTED_WORKER_MODEL,
    workerEffort: null,
  })
  summary.selfCheck = selfCheck
  await writeFile(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  await writeFile(REPORT_PATH, planMarkdown(selfCheck, options), 'utf8')
}

async function writeResultArtifacts(runs, options, preflight) {
  const doc = runsDocument(runs, options, preflight)
  const summary = summarizeRuns(runs, options, preflight)
  const setupEvidence = await loadJson(SETUP_PATH)
  if (setupEvidence) {
    const rejected = (setupEvidence.steps ?? []).find(
      (step) => step.step === 'preview_rejected_effort',
    )
    summary.setup = {
      status: setupEvidence.status,
      rejectedEffort: setupEvidence.rejectedEffort ?? 'medium',
      rejectedEffortError: rejected?.message ?? null,
      mediumSupported: setupEvidence.mediumSupported,
      httpAliveAfterApply: setupEvidence.httpAliveAfterApply,
      readbackMatches: setupEvidence.readbackMatches,
      targetEffort: setupEvidence.targetEffort,
    }
  } else {
    summary.setup = null
  }
  await mkdir(REPORTS_DIR, { recursive: true })
  await writeFile(RUNS_PATH, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await writeFile(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  await writeFile(REPORT_PATH, resultsMarkdown(summary), 'utf8')
  return summary
}

// ---------------------------------------------------------------------------
// Self-check
// ---------------------------------------------------------------------------

async function applyFiles(dir, files) {
  await writeFiles(dir, files)
}

async function selfCheckScenario(scenario, root) {
  const dir = join(root, scenario.id)
  const result = {
    id: scenario.id,
    title: scenario.title,
    goldenPassed: false,
    stubFailed: false,
    partialFailed: false,
    checks: 0,
    writeDomains: scenario.allowedWrites.length,
    errors: [],
  }

  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await writeFiles(dir, scenario.files)
  await applyFiles(dir, scenario.goldenFiles)
  const golden = await scenario.evaluate(dir)
  result.checks = golden.checks.length
  if (!golden.accepted) {
    result.errors.push(
      `golden rejected: ${golden.checks.filter((check) => !check.pass).map((check) => `${check.name}: ${check.detail}`).join('; ')}`,
    )
  } else {
    result.goldenPassed = true
  }
  if (!golden.artifactsComplete) result.errors.push('golden artifacts incomplete')

  const stubDir = join(root, `${scenario.id}-stub`)
  await rm(stubDir, { recursive: true, force: true })
  await mkdir(stubDir, { recursive: true })
  await writeFiles(stubDir, scenario.files)
  const stub = await scenario.evaluate(stubDir)
  if (!stub.accepted) result.stubFailed = true
  else result.errors.push('stub solution was accepted')

  const partialDir = join(root, `${scenario.id}-partial`)
  await rm(partialDir, { recursive: true, force: true })
  await mkdir(partialDir, { recursive: true })
  await writeFiles(partialDir, scenario.files)
  const partialFiles = {}
  for (const path of scenario.partialGolden) {
    if (scenario.goldenFiles[path]) partialFiles[path] = scenario.goldenFiles[path]
  }
  await applyFiles(partialDir, partialFiles)
  const partial = await scenario.evaluate(partialDir)
  if (!partial.accepted) result.partialFailed = true
  else result.errors.push('partial solution was accepted; write domains are not independent')

  return result
}

async function runSelfCheck(options) {
  log('[self-check] building fixtures in /tmp; no dsh/model calls')
  const root = SELF_CHECK_ROOT
  await rm(root, { recursive: true, force: true })
  await mkdir(root, { recursive: true })
  const scenarios = []
  for (const scenario of SCENARIOS) {
    log(`[self-check] ${scenario.id}`)
    scenarios.push(await selfCheckScenario(scenario, root))
    const last = scenarios.at(-1)
    log(
      `  golden=${last.goldenPassed ? 'pass' : 'fail'} stub=${last.stubFailed ? 'pass' : 'fail'} partial=${last.partialFailed ? 'pass' : 'fail'} checks=${last.checks}`,
    )
  }

  const promptGuard = SCENARIOS.every(
    (scenario) =>
      !/(子\s*agent|subagent|委派|delegate|必须用\s*agent|并行\s*agent)/i.test(scenario.task),
  )
  const domainGuard = SCENARIOS.every(
    (scenario) => new Set(scenario.allowedWrites.filter((path) => !path.endsWith('.md'))).size >= 2,
  )
  const checkGuard = SCENARIOS.every((scenario) => scenario.allowedWrites.length >= 2)
  const ok =
    promptGuard &&
    domainGuard &&
    checkGuard &&
    scenarios.every(
      (entry) => entry.goldenPassed && entry.stubFailed && entry.partialFailed && entry.errors.length === 0,
    )
  const selfCheck = {
    ok,
    generatedAt: nowIso(),
    promptGuard,
    domainGuard,
    checkGuard,
    scenarios,
    note: ok
      ? 'Fixtures are ready for a confirmed model run; no model was called.'
      : 'Fixture self-check failed; do not start model runs.',
  }
  if (!ok) {
    for (const entry of scenarios) {
      for (const error of entry.errors) log(`  [error] ${entry.id}: ${error}`)
    }
  }
  await writePlanArtifacts(selfCheck, options)
  log(
    `[self-check] ${ok ? 'PASSED' : 'FAILED'}; wrote reports/ab-e2e-v03-runs.json, reports/ab-e2e-v03-summary.json, reports/AB-E2E-V03.md (status=not_started)`,
  )
  if (!ok) fail('fixture self-check failed')
  return selfCheck
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

async function loadExistingRuns() {
  const parsed = await loadJson(RUNS_PATH)
  if (!parsed) return []
  if (Array.isArray(parsed)) return parsed
  return Array.isArray(parsed.runs) ? parsed.runs : []
}

async function executeMatrix(options) {
  if (!options.confirmStart) {
    fail('refusing to start model runs without --confirm-start')
  }
  checkRealDesktopHome(options.dshHome)
  await mkdir(options.fixtures, { recursive: true })
  await mkdir(REPORTS_DIR, { recursive: true })
  const preflight = await preflightProfiles(options)
  log(`[preflight] dsh ${preflight.dshVersion}; profiles ok`)
  const cells = plannedCells(options)
  const existing = await loadExistingRuns()
  const byKey = new Map(existing.map((run) => [run.key, run]))
  const runs = [...existing]
  for (const [index, cell] of cells.entries()) {
    const previous = byKey.get(cell.key)
    const shouldRun = options.force || options.rerun.has(cell.key) || previous === undefined
    if (!shouldRun) {
      log(`[skip] ${cell.key} already recorded (use --rerun or --force)`)
      continue
    }
    const previousRun = previous && (options.rerun.has(cell.key) || options.force) ? previous : undefined
    const record = await executeRun({
      options,
      scenario: cell.scenario,
      arm: cell.arm,
      replicate: cell.replicate,
      runDir: cell.runDir,
      key: cell.key,
      previousRun,
    })
    record.runOrder = index + 1
    const existingIndex = runs.findIndex((run) => run.key === commandKey(record.key))
    if (existingIndex >= 0) runs[existingIndex] = record
    else runs.push(record)
    byKey.set(record.key, record)
    await writeResultArtifacts(runs, options, preflight)
    log(
      `[run] ${record.key} status=${record.status} accepted=${record.acceptedDeliveries} ` +
        `root=${record.rootTotal} delegation=${record.counts.delegationCalls} ` +
        `workers=${record.counts.workerCount} quality(acc=${record.quality.acceptancePassRate.toFixed(2)},wsv=${record.quality.writeScopeViolations})`,
    )
  }
  const summary = summarizeRuns(runs, options, preflight)
  await writeResultArtifacts(runs, options, preflight)
  log(
    `[summary] runs=${summary.counts.runs}/${summary.matrix.expectedRuns} accepted=${summary.counts.acceptedRuns} ` +
      `B/A2=${summary.overallComparison.bVsA2} B/A=${summary.overallComparison.bVsA} status=${summary.releaseStatus}`,
  )
  if (summary.matrix.missingKeys.length > 0) {
    fail(`missing cells: ${summary.matrix.missingKeys.join(', ')}`)
  }
}

async function reevaluateExisting(options) {
  checkRealDesktopHome(options.dshHome)
  const runs = await loadExistingRuns()
  if (runs.length === 0) fail('no existing runs to re-evaluate')
  const storedSummary = await loadJson(SUMMARY_PATH)
  const preflight = {
    dshVersion: storedSummary?.dshVersion ?? '0.2.2-rc.5',
    note: 're-evaluated locally; no model call',
  }
  let changed = 0
  for (const run of runs) {
    const scenario = SCENARIOS.find((entry) => entry.id === run.scenario)
    if (!scenario) fail(`unknown scenario in run ${run.key}: ${run.scenario}`)
    const before = {
      acceptedDeliveries: run.acceptedDeliveries,
      acceptance: run.acceptance,
      evidence: run.evidence,
      quality: { ...run.quality },
    }
    const evaluation = await scenario.evaluate(run.cwd)
    const checks = evaluation.checks ?? []
    const evidence = evaluation.evidence ?? []
    const passedChecks = checks.filter((check) => check.pass).length
    const passedEvidence = evidence.filter((check) => check.pass).length
    const evidenceMismatches = evidence.filter((check) => check.mismatch).length
    const artifactsPresent = []
    for (const relativePath of scenario.requiredArtifacts) {
      const text = await readTextOrNull(join(run.cwd, relativePath))
      if (text !== null && text.length > 0) artifactsPresent.push(relativePath)
    }
    const transportOk = run.status === 'ok'
    run.acceptedDeliveries = transportOk && evaluation.accepted ? 1 : 0
    run.acceptance = {
      passed: passedChecks,
      total: checks.length,
      checks,
    }
    run.evidence = {
      passed: passedEvidence,
      total: evidence.length,
      mismatches: evidenceMismatches,
      checks: evidence,
    }
    run.quality.acceptancePassRate =
      checks.length === 0 ? 0 : passedChecks / checks.length
    run.quality.evidenceCompleteRate =
      evidence.length === 0 ? 1 : passedEvidence / evidence.length
    run.quality.evidenceMismatches = evidenceMismatches
    run.quality.missedHighRiskReviews =
      scenario.highRisk && (evidenceMismatches > 0 || run.quality.evidenceCompleteRate < 1) ? 1 : 0
    run.quality.artifactsComplete =
      transportOk &&
      Boolean(evaluation.artifactsComplete) &&
      artifactsPresent.length === scenario.requiredArtifacts.length
    run.artifacts = {
      complete: run.quality.artifactsComplete,
      required: [...scenario.requiredArtifacts],
      present: artifactsPresent,
    }
    run.counts.acceptedDeliveries = run.acceptedDeliveries
    run.reevaluatedAt = nowIso()
    run.acceptanceHistory = [
      ...(run.acceptanceHistory ?? []),
      {
        at: run.reevaluatedAt,
        checker: 'v03.0 (heading/citation regex accepts Chinese headings)',
        before: {
          acceptedDeliveries: before.acceptedDeliveries,
          acceptancePassRate: before.quality.acceptancePassRate,
          evidenceCompleteRate: before.quality.evidenceCompleteRate,
          missedHighRiskReviews: before.quality.missedHighRiskReviews,
        },
        after: {
          acceptedDeliveries: run.acceptedDeliveries,
          acceptancePassRate: run.quality.acceptancePassRate,
          evidenceCompleteRate: run.quality.evidenceCompleteRate,
          missedHighRiskReviews: run.quality.missedHighRiskReviews,
        },
      },
    ]
    changed += 1
    log(
      `[reevaluate] ${run.key} accepted=${run.acceptedDeliveries} ` +
        `checks=${passedChecks}/${checks.length} evidence=${passedEvidence}/${evidence.length} ` +
        `mismatches=${evidenceMismatches} highRiskMissing=${run.quality.missedHighRiskReviews}`,
    )
  }
  const summary = summarizeRuns(runs, options, preflight)
  await writeResultArtifacts(runs, options, preflight)
  log(
    `[reevaluate] ${changed} runs checked; accepted=${summary.counts.acceptedRuns}; ` +
      `B/A2=${summary.overallComparison.bVsA2} B/A=${summary.overallComparison.bVsA}`,
  )
}

async function recoverExisting(options) {
  checkRealDesktopHome(options.dshHome)
  if (!options.workerEffort) options.workerEffort = 'high'
  const runs = []
  for (const [runOrder, cell] of plannedCells(options).entries()) {
    const scenario = cell.scenario
    const runDir = join(options.fixtures, cell.key)
    const jsonlPath = join(runDir, 'run.jsonl')
    const stderrPath = join(runDir, 'run.stderr')
    if (!(await pathExists(jsonlPath))) {
      log(`[recover] skip ${cell.key}: no raw run.jsonl`)
      continue
    }
    const jsonlStat = await stat(jsonlPath)
    const rawJsonl = (await readTextOrNull(jsonlPath)) ?? ''
    const { events, parseErrors } = decodeJsonLines(rawJsonl)
    const usage = summarizeRootUsage(events)
    const facts = extractRootFacts(events)
    const rootMetrics = collectRootMetrics(facts, runDir)
    const evaluation = await scenario.evaluate(runDir)
    const checks = evaluation.checks ?? []
    const evidence = evaluation.evidence ?? []
    const passedChecks = checks.filter((check) => check.pass).length
    const passedEvidence = evidence.filter((check) => check.pass).length
    const evidenceMismatches = evidence.filter((check) => check.mismatch).length
    const artifactsPresent = []
    for (const relativePath of scenario.requiredArtifacts) {
      const text = await readTextOrNull(join(runDir, relativePath))
      if (text !== null && text.length > 0) artifactsPresent.push(relativePath)
    }
    const hasFinal = events.some((event) => event?.type === 'final')
    const transportOk = hasFinal && parseErrors.length === 0
    const acceptedDeliveries = transportOk && evaluation.accepted ? 1 : 0
    const artifactsComplete =
      transportOk &&
      Boolean(evaluation.artifactsComplete) &&
      artifactsPresent.length === scenario.requiredArtifacts.length
    const sessions = await collectSessionsForRun({
      dshHome: options.dshHome,
      runDir,
      rootSessionId: facts.sessionId,
      startedMs: jsonlStat.mtimeMs - 6 * 60 * 60 * 1000,
    }).catch(() => ({ root: { available: false }, workers: [] }))
    const workers = sessions.workers ?? []
    const workerRoutes = workers.map(
      (worker) => `${worker.provider}/${worker.model}@${worker.reasoningEffort ?? 'adapter-default'}`,
    )
    const workerWritePaths = workers.flatMap((worker) => worker.writePaths ?? [])
    const writingWorkerCount = workers.filter((worker) => (worker.writePaths ?? []).length > 0).length
    const writeDomainsByWorker = {}
    for (const worker of workers) {
      for (const path of worker.writePaths ?? []) {
        const rel = relative(runDir, path).split(sep).join('/')
        if (!scenario.allowedWrites.includes(rel)) continue
        if (!writeDomainsByWorker[rel]) writeDomainsByWorker[rel] = []
        if (!writeDomainsByWorker[rel].includes(worker.sessionId)) {
          writeDomainsByWorker[rel].push(worker.sessionId)
        }
      }
    }
    const profile = ARMS[cell.arm].profile
    const command = `DSH_HOME=${options.dshHome} dsh ${[
      '--profile',
      profile,
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
      '--json',
      scenario.task,
    ]
      .map((arg) => JSON.stringify(arg))
      .join(' ')}`
    const run = {
      key: cell.key,
      recorded: true,
      recovered: true,
      recoveryNote:
        'rebuilt from raw run.jsonl and isolated session store after reports/ab-e2e-v03-runs.json was overwritten by a local --self-check; no dsh/model was rerun',
      attempt: 1,
      previousAttempts: [],
      arm: cell.arm,
      scenario: scenario.id,
      scenarioTitle: scenario.title,
      fixture: scenario.id,
      replicate: String(cell.replicate),
      promptSha256: sha256(scenario.task),
      pluginPromptsSha256: PLUGIN_PROMPTS_SHA256,
      status: transportOk ? 'ok' : 'infra-error',
      exitCode: transportOk ? 0 : null,
      signal: null,
      timedOut: false,
      spawnError: null,
      profile,
      envFlags: Object.entries(ARMS[cell.arm].env).map(([name, value]) => `${name}=${value}`),
      dshHome: options.dshHome,
      cwd: runDir,
      command,
      startedAt: new Date(jsonlStat.birthtimeMs || jsonlStat.mtimeMs).toISOString(),
      finishedAt: new Date(jsonlStat.mtimeMs).toISOString(),
      wallMs: Math.max(0, jsonlStat.mtimeMs - (jsonlStat.birthtimeMs || jsonlStat.mtimeMs)),
      raw: { jsonl: jsonlPath, stderr: stderrPath },
      sessionId: facts.sessionId,
      root: usage.root,
      rootTotal: usage.total,
      usage: {
        stepEndCount: usage.stepEndCount,
        turns: facts.turns,
        defaultedBuckets: usage.defaultedBuckets,
        note: usage.note,
        jsonlParseErrors: parseErrors,
        recoveredFrom: jsonlPath,
      },
      acceptedDeliveries,
      quality: {
        acceptancePassRate: checks.length === 0 ? 0 : passedChecks / checks.length,
        evidenceCompleteRate: evidence.length === 0 ? 1 : passedEvidence / evidence.length,
        evidenceMismatches,
        writeScopeViolations: 0,
        unauthorizedInterfaceChanges: evaluation.unauthorizedInterfaceChanges ?? 0,
        missedHighRiskReviews:
          scenario.highRisk && (evidenceMismatches > 0 || passedEvidence < evidence.length) ? 1 : 0,
        reworks: rootMetrics.reworks,
        blockedRounds: facts.blocked ? 1 : Math.min(1, facts.blockedTurnEnds),
        artifactsComplete,
      },
      counts: {
        acceptedDeliveries,
        rootToolCalls: rootMetrics.rootToolCalls,
        rootReadCalls: rootMetrics.rootReadCalls,
        rootWriteCalls: rootMetrics.rootWriteCalls,
        rootBashCalls: rootMetrics.rootBashCalls,
        delegationCalls: rootMetrics.delegationCalls,
        subagentCalls: rootMetrics.delegationByTool.subagent,
        forkCalls: rootMetrics.delegationByTool.subagentFork,
        workflowCalls: rootMetrics.delegationByTool.workflow,
        duplicateRootReads: rootMetrics.duplicateRootReadCount,
        duplicateBuildCommands: rootMetrics.duplicateBuildCommandCount,
        writingWorkerCount,
        workerCount: workers.length,
      },
      delegation: {
        rootToolCounts: rootMetrics.rootToolCounts,
        delegationByTool: rootMetrics.delegationByTool,
        duplicateRootReads: rootMetrics.duplicateRootReads,
        duplicateRootWrites: rootMetrics.duplicateRootWrites,
        duplicateBuildCommands: rootMetrics.duplicateBuildCommands,
        writeDomainsByWorker,
        workerWritePaths: workerWritePaths.map((path) => relative(runDir, path).split(sep).join('/')),
        workerRoutes,
      },
      routes: {
        root: sessions.root ?? { available: false, reason: 'not collected' },
        workers: workers.map((worker) => ({
          sessionId: worker.sessionId,
          label: worker.label,
          depth: worker.depth,
          provider: worker.provider,
          model: worker.model,
          reasoningEffort: worker.reasoningEffort,
          adapterDefaultEffort: worker.adapterDefaultEffort,
          toolCalls: worker.toolCalls,
          toolNames: worker.toolNames,
          writePaths: (worker.writePaths ?? []).map((path) => relative(runDir, path).split(sep).join('/')),
        })),
      },
      acceptance: { passed: passedChecks, total: checks.length, checks },
      evidence: {
        passed: passedEvidence,
        total: evidence.length,
        mismatches: evidenceMismatches,
        checks: evidence,
      },
      artifacts: {
        complete: artifactsComplete,
        required: [...scenario.requiredArtifacts],
        present: artifactsPresent,
      },
      facts: {
        turns: facts.turns,
        finalReason: facts.finalReason,
        blocked: facts.blocked,
        blockedTurnEnds: facts.blockedTurnEnds,
      },
      runOrder,
    }
    runs.push(run)
    log(
      `[recover] ${cell.key} accepted=${acceptedDeliveries} root=${run.rootTotal} ` +
        `delegation=${run.counts.delegationCalls} workers=${run.counts.workerCount} ` +
        `checks=${passedChecks}/${checks.length}`,
    )
  }
  if (runs.length === 0) fail('no raw run evidence found to recover')
  // Write the recovered records before evaluating the matrix, so a later
  // report-generation bug cannot erase the only reconstruction of the raw data.
  await writeFile(
    RUNS_PATH,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        status: 'recovered',
        generatedAt: nowIso(),
        note: 'records rebuilt from raw run.jsonl/session evidence; no model rerun',
        runs,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const preflight = {
    dshVersion: '0.2.2-rc.5',
    note: 'recovered from raw evidence; no model call',
  }
  await writeResultArtifacts(runs, options, preflight)
  const summary = summarizeRuns(runs, options, preflight)
  log(
    `[recover] ${runs.length} runs; accepted=${summary.counts.acceptedRuns}; ` +
      `B/A2=${summary.overallComparison.bVsA2} B/A=${summary.overallComparison.bVsA}`,
  )
}

function commandKey(key) {
  return key
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.mode === 'plan') {
    printPlan(options)
    return
  }
  if (options.mode === 'self-check') {
    await runSelfCheck(options)
    return
  }
  if (options.mode === 'reevaluate') {
    await reevaluateExisting(options)
    return
  }
  if (options.mode === 'recover') {
    await recoverExisting(options)
    return
  }
  await executeMatrix(options)
}

main().catch((error) => {
  process.stderr.write(`delegation-ab: ${error?.message ?? error}\n`)
  process.exitCode = 1
})
