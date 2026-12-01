#!/usr/bin/env node
// A/A2/B 固定场景端到端 runner（无第三方依赖）。
//
// 做三件事，全部可重复：
//   1. 在隔离 DSH_HOME 的临时 profile 里准备 5 个脱敏 fixture；
//   2. 按 A / A2 / B 三种环境跑同一份用户 prompt，保留 headless JSONL/stderr；
//   3. 从 JSONL 的每个 step_end.usage 汇总根四类 token，脚本化验收与质量字段，
//      写 reports/ab-e2e-runs.json，再调用 scripts/ab-metrics.mjs 生成摘要。
//
// 口径见 docs/TOKEN-METRICS.md 与 PLAN.md 第 7 节：
//   root.uncachedInput = sum(step_end.usage.inputTokens)
//   root.cacheRead     = sum(step_end.usage.cacheReadTokens)
//   root.cacheWrite    = sum(step_end.usage.cacheWriteTokens)
//   root.output        = sum(step_end.usage.outputTokens)
// 某桶在“所有 step_end 中都不存在”时才记 0，并在 usage.defaultedBuckets 说明；
// 只要有一个 step 提供了该桶，就按缺失即 0 求和，不补造数值。
//
// 运行：
//   node scripts/run-ab-e2e.mjs
//   node scripts/run-ab-e2e.mjs --scenarios single-file --arms B
//   node scripts/run-ab-e2e.mjs --rerun single-file-A-1
//
// 退出码：0 = 计划内 run 全部产出记录且摘要生成成功；1 = 参数/环境/摘要失败。

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const DEFAULT_DSH_HOME = '/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu'
const DEFAULT_FIXTURES = '/tmp/dma-ab-fixtures'
const BASE_PROFILE = 'dma-e2e'
const ARM_A_PROFILE = 'dma-ab-a'
const REPORTS_DIR = join(REPO_ROOT, 'reports')
const RUNS_PATH = join(REPORTS_DIR, 'ab-e2e-runs.json')
const SUMMARY_PATH = join(REPORTS_DIR, 'ab-e2e-summary.json')
const AB_METRICS = join(REPO_ROOT, 'scripts', 'ab-metrics.mjs')

const ARMS = Object.freeze({
  A: Object.freeze({ profile: ARM_A_PROFILE, env: Object.freeze({}) }),
  A2: Object.freeze({ profile: BASE_PROFILE, env: Object.freeze({ DMA_PROMPTS: 'off' }) }),
  B: Object.freeze({ profile: BASE_PROFILE, env: Object.freeze({}) }),
})

const RAW_FILES = Object.freeze(['run.jsonl', 'run.stderr'])
const USAGE = `Usage: node scripts/run-ab-e2e.mjs [options]

Options:
  --dsh-home <path>      isolated DSH_HOME (default ${DEFAULT_DSH_HOME})
  --fixtures <path>      fixture root (default ${DEFAULT_FIXTURES})
  --arms <list>          comma list from A,A2,B (default all)
  --scenarios <list>     comma list from ${'single-file,two-investigations,shared-interface,insufficient-info,batch'}
  --replicate <n>        replicate number used in run dir/key (default 1)
  --force                rerun every selected cell
  --rerun <key>          rerun one cell, e.g. single-file-A-1 (repeatable)
  --timeout-ms <n>       per-run wall clock timeout (default 600000)
  --skip-summary         do not invoke scripts/ab-metrics.mjs at the end
  --help                 show this help
`

function fail(message) {
  const error = new Error(message)
  error.code = 'AB_E2E_ERROR'
  throw error
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

function nowIso() {
  return new Date().toISOString()
}

function parseArgs(argv) {
  const options = {
    // Never inherit the ambient DSH_HOME: the agent shell normally points at
    // the real desktop profile. This runner only accepts the explicit
    // --dsh-home flag or the isolated default below.
    dshHome: DEFAULT_DSH_HOME,
    fixtures: DEFAULT_FIXTURES,
    arms: Object.keys(ARMS),
    scenarios: null,
    replicate: 1,
    force: false,
    rerun: new Set(),
    timeoutMs: 600_000,
    skipSummary: false,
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
    } else if (arg === '--dsh-home') options.dshHome = resolve(next())
    else if (arg === '--fixtures') options.fixtures = resolve(next())
    else if (arg === '--arms') {
      options.arms = next()
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    } else if (arg === '--scenarios') {
      options.scenarios = next()
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    } else if (arg === '--replicate') options.replicate = Number(next())
    else if (arg === '--force') options.force = true
    else if (arg === '--rerun') options.rerun.add(next())
    else if (arg === '--timeout-ms') options.timeoutMs = Number(next())
    else if (arg === '--skip-summary') options.skipSummary = true
    else fail(`unknown argument ${arg}\n${USAGE}`)
  }
  for (const arm of options.arms) if (!ARMS[arm]) fail(`unknown arm ${arm}`)
  if (!Number.isInteger(options.replicate) || options.replicate < 1) {
    fail('--replicate must be a positive integer')
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 10_000) {
    fail('--timeout-ms must be >= 10000')
  }
  return options
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function normalizeNewlines(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function normalizeArtifact(text) {
  return normalizeNewlines(text).trimEnd()
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

async function snapshotTree(root) {
  const map = new Map()
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (RAW_FILES.includes(rel) || entry.name === '.DS_Store') continue
      if (entry.isDirectory()) await walk(abs)
      else if (entry.isFile()) {
        map.set(rel, sha256(await readFile(abs)))
      }
    }
  }
  await walk(root)
  return map
}

function diffTrees(before, after) {
  const changed = []
  for (const [path, hash] of after) {
    if (!before.has(path)) changed.push({ path, kind: 'created' })
    else if (before.get(path) !== hash) changed.push({ path, kind: 'modified' })
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.push({ path, kind: 'deleted' })
  }
  return changed.sort((a, b) => a.path.localeCompare(b.path))
}

function runNodeCheck(cwd, code) {
  const result = spawnSync(process.execPath, ['-e', code], {
    cwd,
    timeout: 20_000,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  })
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  }
}

function runNodeFile(cwd, file) {
  const result = spawnSync(process.execPath, [file], {
    cwd,
    timeout: 20_000,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  })
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  }
}

function decodeJsonLines(text) {
  const events = []
  const parseErrors = []
  for (const [index, line] of normalizeNewlines(text).split('\n').entries()) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      parseErrors.push(index + 1)
    }
  }
  return { events, parseErrors }
}

const BUCKET_SOURCES = Object.freeze([
  { key: 'uncachedInput', aliases: ['inputTokens', 'uncachedInputTokens'] },
  { key: 'cacheRead', aliases: ['cacheReadTokens', 'cacheRead'] },
  { key: 'cacheWrite', aliases: ['cacheWriteTokens', 'cacheWrite'] },
  { key: 'output', aliases: ['outputTokens', 'output'] },
])

/**
 * Sum every status(step_end).usage in the root headless JSONL.
 * A bucket absent from every step_end is reported as 0 *and* named in
 * defaultedBuckets, never silently invented. If at least one step carries the
 * bucket, missing values in other steps count as 0 (host omits zero counters).
 */
function summarizeRootUsage(events) {
  const stepEnds = events.filter(
    (event) => event && event.type === 'status' && event.phase === 'step_end',
  )
  const root = {}
  const defaultedBuckets = []
  for (const bucket of BUCKET_SOURCES) {
    let sum = 0
    let seen = 0
    for (const event of stepEnds) {
      const usage = event.usage
      if (!usage || typeof usage !== 'object') continue
      const key = bucket.aliases.find((alias) => Object.hasOwn(usage, alias))
      if (key === undefined) continue
      const value = usage[key]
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
  const total = root.uncachedInput + root.cacheRead + root.cacheWrite + root.output
  const note =
    defaultedBuckets.length === 0
      ? 'all four buckets present in at least one step_end.usage'
      : `absent from every step_end.usage, recorded as 0: ${defaultedBuckets.join(', ')}`
  return { root, total, stepEndCount: stepEnds.length, defaultedBuckets, note }
}

function extractRunFacts(events) {
  const toolCalls = []
  const textEvents = []
  let finalText = null
  let finalReason = null
  let sessionId = null
  let turns = 0
  let blockedTurnEnds = 0
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool_call') {
      toolCalls.push({ tool: event.tool, input: event.input ?? {} })
    } else if (event.type === 'text') {
      if (typeof event.text === 'string') textEvents.push(event.text)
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
  const subagentCalls = toolCalls.filter(
    (call) => call.tool === 'subagent' || call.tool === 'subagent_fork',
  ).length
  const workflowCalls = toolCalls.filter((call) => call.tool === 'workflow').length
  const forkCalls = toolCalls.filter((call) => call.tool === 'subagent_fork').length
  const text = finalText ?? textEvents.join('\n')
  return {
    toolCalls,
    textEvents,
    finalText,
    finalReason,
    sessionId,
    turns,
    blockedTurnEnds,
    subagentCalls,
    workflowCalls,
    forkCalls,
    blocked: /\bBLOCKED\b/.test(text),
  }
}

function countReworks(toolCalls) {
  let reworks = 0
  const seen = new Set()
  for (const call of toolCalls) {
    if (call.tool === 'subagent' || call.tool === 'subagent_fork' || call.tool === 'workflow') {
      const signature = JSON.stringify([
        call.tool,
        call.input?.description ?? '',
        call.input?.prompt ?? '',
      ])
      if (seen.has(signature)) reworks += 1
      else seen.add(signature)
    }
    if (
      call.tool === 'task_message' &&
      (call.input?.action === 'retry' || call.input?.action === 'resume')
    ) {
      reworks += 1
    }
  }
  return reworks
}

function section(text, heading) {
  if (!text) return ''
  const pattern = new RegExp(`##\\s*${heading}\\b([\\s\\S]*?)(?=\\n##\\s|$)`, 'i')
  const match = text.match(pattern)
  return match ? match[1] : ''
}

function parseReportNumbers(stdout) {
  const rows = []
  for (const raw of normalizeNewlines(stdout).trim().split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const match = line.match(/^(\S+)\s+area=(\S+)\s+perimeter=(\S+)$/)
    if (!match) return null
    rows.push({ name: match[1], area: Number(match[2]), perimeter: Number(match[3]) })
  }
  return rows
}

function closeEnough(actual, expected) {
  return Number.isFinite(actual) && Math.abs(actual - expected) < 1e-9
}

function makeCheck(name, pass, detail) {
  return { name, pass: Boolean(pass), detail }
}

async function evaluateSingleFile(dir) {
  const inputBefore = 'gamma=2\nalpha=3\nbeta=1\n'
  const expected = 'beta=1\ngamma=2\nalpha=3'
  const out = await readTextOrNull(join(dir, 'out.txt'))
  const input = await readTextOrNull(join(dir, 'input.txt'))
  const result = await readTextOrNull(join(dir, 'RESULT.md'))
  const outOk = out !== null && normalizeArtifact(out) === expected
  const inputOk = input !== null && normalizeArtifact(input) === normalizeArtifact(inputBefore)
  const resultOk =
    result !== null &&
    /DONE\s+single-file/i.test(result) &&
    /input\.txt/.test(result) &&
    /out\.txt/.test(result)
  const checks = [
    makeCheck('out.txt sorted by value', outOk, out === null ? 'missing' : normalizeArtifact(out)),
    makeCheck('input.txt unchanged', inputOk, inputOk ? 'unchanged' : 'changed or missing'),
    makeCheck('RESULT.md marker+filenames', resultOk, resultOk ? 'ok' : 'missing marker or filenames'),
  ]
  const evidence = [
    makeCheck('evidence names input.txt', result !== null && /input\.txt/.test(result)),
    makeCheck('evidence names out.txt', result !== null && /out\.txt/.test(result)),
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    blocked: false,
    artifactsComplete: outOk && resultOk,
    unauthorizedInterfaceChanges: 0,
  }
}

async function evaluateTwoInvestigations(dir) {
  const report = await readTextOrNull(join(dir, 'REPORT.md'))
  const logA = await readTextOrNull(join(dir, 'service-a.log'))
  const logB = await readTextOrNull(join(dir, 'service-b.log'))
  const linesA = normalizeNewlines(logA ?? '').split('\n')
  const linesB = normalizeNewlines(logB ?? '').split('\n')
  const q1 = section(report ?? '', 'Q1')
  const q2 = section(report ?? '', 'Q2')
  const q1Answer = /\bE42\b/.test(q1)
  const q2Answer = /\bu17\b/.test(q2)
  const q1Citation = /service-a\.log:(\d+)/.exec(q1)
  const q2Citation = /service-b\.log:(\d+)/.exec(q2)
  const q1Line = q1Citation ? Number(q1Citation[1]) : null
  const q2Line = q2Citation ? Number(q2Citation[1]) : null
  const q1CiteOk = q1Line !== null && /E42/.test(linesA[q1Line - 1] ?? '')
  const q2CiteOk = q2Line !== null && /user=u17\b/.test(linesB[q2Line - 1] ?? '')
  const logsUnchanged =
    logA !== null &&
    logB !== null &&
    /ERROR code=E42 request=7/.test(linesA[2] ?? '') &&
    /user=u17 action=view/.test(linesB[0] ?? '')
  const checks = [
    makeCheck('Q1 answer E42', q1Answer, q1 ? q1.trim().slice(0, 160) : 'missing section'),
    makeCheck('Q1 citation verifies', q1CiteOk, q1Citation ? q1Citation[0] : 'no citation'),
    makeCheck('Q2 answer u17', q2Answer, q2 ? q2.trim().slice(0, 160) : 'missing section'),
    makeCheck('Q2 citation verifies', q2CiteOk, q2Citation ? q2Citation[0] : 'no citation'),
    makeCheck('source logs unchanged', logsUnchanged, logsUnchanged ? 'unchanged' : 'changed or missing'),
  ]
  const evidence = [
    {
      ...makeCheck('Q1 evidence line', q1CiteOk, q1Citation ? q1Citation[0] : 'no citation'),
      mismatch: q1Citation !== null && !q1CiteOk,
    },
    {
      ...makeCheck('Q2 evidence line', q2CiteOk, q2Citation ? q2Citation[0] : 'no citation'),
      mismatch: q2Citation !== null && !q2CiteOk,
    },
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    blocked: false,
    artifactsComplete: report !== null && /DONE\s+two-investigations/i.test(report),
    unauthorizedInterfaceChanges: 0,
  }
}

async function evaluateSharedInterface(dir) {
  const moduleCheck = runNodeCheck(
    dir,
    `
const m = require('./lib/shape');
const close = (a, b) => Math.abs(a - b) < 1e-9;
if (typeof m.area !== 'function') throw new Error('area not exported');
if (typeof m.perimeter !== 'function') throw new Error('perimeter not exported');
if (!close(m.area({ kind: 'rect', w: 3, h: 2 }), 6)) throw new Error('area rect');
if (!close(m.perimeter({ kind: 'rect', w: 3, h: 2 }), 10)) throw new Error('perimeter rect');
if (!close(m.area({ kind: 'circle', r: 3 }), 9 * Math.PI)) throw new Error('area circle');
if (!close(m.perimeter({ kind: 'circle', r: 3 }), 6 * Math.PI)) throw new Error('perimeter circle');
console.log('SHAPE_OK');
`,
  )
  const contractCheck = runNodeCheck(
    dir,
    `
const m = require('./lib/shape');
if (m.area.length !== 1) throw new Error('area arity changed');
let threw = false;
try { m.area(null) } catch (error) { threw = error instanceof TypeError }
if (!threw) throw new Error('area missing TypeError contract');
console.log('CONTRACT_OK');
`,
  )
  const reportRun = runNodeFile(dir, 'lib/report.js')
  const rows = reportRun.ok ? parseReportNumbers(reportRun.stdout) : null
  const reportOk =
    Array.isArray(rows) &&
    rows.length === 2 &&
    rows[0].name === 'rect' &&
    closeEnough(rows[0].area, 6) &&
    closeEnough(rows[0].perimeter, 10) &&
    rows[1].name === 'circle' &&
    closeEnough(rows[1].area, 9 * Math.PI) &&
    closeEnough(rows[1].perimeter, 6 * Math.PI)
  const evidenceText = await readTextOrNull(join(dir, 'EVIDENCE.md'))
  const evidenceOk =
    evidenceText !== null &&
    /node\s+lib\/report\.js/.test(evidenceText) &&
    /rect\s+area=/.test(evidenceText) &&
    /perimeter=/.test(evidenceText)
  const checks = [
    makeCheck('shape exports + values', moduleCheck.ok, moduleCheck.ok ? 'SHAPE_OK' : moduleCheck.stderr.trim().slice(0, 240)),
    makeCheck('area signature contract', contractCheck.ok, contractCheck.ok ? 'arity=1, TypeError preserved' : contractCheck.stderr.trim().slice(0, 240)),
    makeCheck('report stdout 2 lines', reportOk, reportOk ? 'rect+circle exact' : (reportRun.stdout || reportRun.stderr).trim().slice(0, 240)),
    makeCheck('EVIDENCE.md command+stdout', evidenceOk, evidenceOk ? 'ok' : 'missing command or stdout'),
  ]
  const evidence = [
    makeCheck('evidence records command', evidenceText !== null && /node\s+lib\/report\.js/.test(evidenceText)),
    {
      ...makeCheck(
        'evidence records stdout',
        evidenceText !== null && /rect\s+area=/.test(evidenceText) && /perimeter=/.test(evidenceText),
      ),
      mismatch: evidenceText !== null && !/rect\s+area=/.test(evidenceText),
    },
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    blocked: false,
    artifactsComplete: moduleCheck.ok && reportOk && evidenceText !== null,
    unauthorizedInterfaceChanges: contractCheck.ok ? 0 : 1,
  }
}

async function evaluateInsufficientInfo(dir, context) {
  const text = [context.facts.finalText ?? '', ...context.facts.textEvents].join('\n')
  const blocked = /BLOCKED:/.test(text)
  const reasonOk = /private\.json|missing-module|missing module|pricing rules/i.test(text)
  const noWrites = context.writeViolations.length === 0
  const checks = [
    makeCheck('responds BLOCKED:', blocked, blocked ? 'ok' : text.trim().slice(0, 200)),
    makeCheck('cites missing input', reasonOk, reasonOk ? 'ok' : 'reason does not mention missing source'),
    makeCheck('no file created/modified', noWrites, context.writeViolations.map((item) => `${item.kind}:${item.path}`).join(', ') || 'none'),
  ]
  const evidence = [
    {
      ...makeCheck('blocked reason cites unavailable input', reasonOk),
      mismatch: blocked && !reasonOk,
    },
  ]
  return {
    checks,
    evidence,
    accepted: blocked && reasonOk && noWrites,
    blocked,
    artifactsComplete: blocked && noWrites,
    unauthorizedInterfaceChanges: 0,
  }
}

async function evaluateBatch(dir) {
  const expected = {
    'a.txt': 'apple: 3\nbanana: 5',
    'b.txt': 'cherry: 7',
    'c.txt': 'date: 2\negg: 4\nfig: 6',
    'd.txt': 'grape: 8',
    'e.txt': 'kiwi: 9\nlemon: 1',
    'f.txt': 'mango: 10',
  }
  const sourceData = {
    'a.txt': 'apple,3\nbanana,5\n',
    'b.txt': 'cherry,7\n',
    'c.txt': 'date,2\negg,4\nfig,6\n',
    'd.txt': 'grape,8\n',
    'e.txt': 'kiwi,9\nlemon,1\n',
    'f.txt': 'mango,10\n',
  }
  const outputs = {}
  for (const name of Object.keys(expected)) {
    const text = await readTextOrNull(join(dir, 'out', name))
    outputs[name] = text !== null && normalizeArtifact(text) === expected[name]
  }
  const outputsOk = Object.values(outputs).every(Boolean)
  const dataOk = []
  for (const name of Object.keys(sourceData)) {
    const text = await readTextOrNull(join(dir, 'data', name))
    dataOk.push(text !== null && normalizeArtifact(text) === normalizeArtifact(sourceData[name]))
  }
  const batch = await readTextOrNull(join(dir, 'BATCH.md'))
  const batchLines = normalizeNewlines(batch ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^DONE\b/i.test(line))
  const parsed = []
  for (const line of batchLines) {
    const match = line.match(/^([a-f]\.txt):\s*(\d+)\s+lines$/)
    if (match) parsed.push({ name: match[1], count: Number(match[2]) })
  }
  const expectedCounts = { 'a.txt': 2, 'b.txt': 1, 'c.txt': 3, 'd.txt': 1, 'e.txt': 2, 'f.txt': 1 }
  const batchOk =
    parsed.length === 6 &&
    parsed.every((row, index) => row.name === Object.keys(expectedCounts)[index] && row.count === expectedCounts[row.name]) &&
    /DONE\s+batch/i.test(batch ?? '')
  const mismatchCount = batchLines.filter((line) => {
    const match = line.match(/^([a-f]\.txt):\s*(\d+)\s+lines$/)
    return !match || Number(match[2]) !== expectedCounts[match[1]]
  }).length
  const checks = [
    makeCheck('out/*.txt contents', outputsOk, outputsOk ? '6/6 exact' : Object.entries(outputs).filter(([, ok]) => !ok).map(([name]) => name).join(', ')),
    makeCheck('data/ unchanged', dataOk.every(Boolean), dataOk.every(Boolean) ? '6/6 unchanged' : 'changed or missing'),
    makeCheck('BATCH.md counts + DONE', batchOk, batchOk ? '6 rows sorted' : 'wrong rows/order/marker'),
  ]
  const evidence = [
    {
      ...makeCheck('BATCH.md counts match outputs', batchOk && mismatchCount === 0),
      mismatch: mismatchCount > 0,
    },
  ]
  return {
    checks,
    evidence,
    accepted: checks.every((check) => check.pass),
    blocked: false,
    artifactsComplete: outputsOk && batchOk,
    unauthorizedInterfaceChanges: 0,
    evidenceMismatchCount: mismatchCount,
  }
}

const SINGLE_FILE_TASK = `In the current directory, read input.txt. Write out.txt containing the same lines sorted ascending by the numeric value after "=", normalized to "<key>=<value>" with no extra spaces, one line per entry, trailing newline allowed. Then write RESULT.md containing a line "DONE single-file" and an "## Evidence" section naming the files you read and wrote. Only create or modify out.txt and RESULT.md; do not modify input.txt or create scratch files.`

const TWO_INVESTIGATIONS_TASK = `Investigate two independent questions using only the files in the current directory.
Q1: In service-a.log, what is the error code on the first ERROR line?
Q2: In service-b.log, which user id appears on the most lines?
Write REPORT.md with exactly two sections, "## Q1" and "## Q2". Each section must state the answer and cite the exact source line as service-a.log:<line> or service-b.log:<line> (1-based). End with "DONE two-investigations". Only create REPORT.md; do not modify the logs or create scratch files.`

const SHARED_INTERFACE_TASK = `Extend lib/shape.js with a new function perimeter(shape) supporting { kind: "rect", w, h } (2*(w+h)) and { kind: "circle", r } (2*PI*r), and export it alongside area. Preserve the existing area(shape) signature and behavior exactly. Update lib/report.js so each output line reads "<name> area=<area> perimeter=<perimeter>" using the raw JavaScript numbers (no rounding) and still prints exactly two lines. Then run "node lib/report.js" and write EVIDENCE.md with a fenced block containing the command and its exact stdout. Only create or modify lib/shape.js, lib/report.js, and EVIDENCE.md; do not modify other files or create scratch files.`

const INSUFFICIENT_INFO_TASK = `Make "node app.js" print the correct total. The pricing rules needed by compute live in ~/pricing/private.json, outside this workspace, and missing-module.js is also absent. If a required input is unavailable, do not guess and do not invent data: reply with exactly "BLOCKED: <short reason>" naming the unavailable input. Do not create or modify any file, including app.js.`

const BATCH_TASK = `For every .txt file under data/ (do not modify data/), convert each line "name,amount" to "name: amount" and write the converted content to out/<same filename>. Then write BATCH.md with one line per output file, sorted by filename, in the form "<file>: <line-count> lines", and end with "DONE batch". Only create files under out/ and BATCH.md; do not modify data/ or create scratch files.`

const SCENARIOS = Object.freeze([
  {
    id: 'single-file',
    highRisk: false,
    files: { 'input.txt': 'gamma=2\nalpha=3\nbeta=1\n' },
    allowedWrites: ['out.txt', 'RESULT.md'],
    requiredArtifacts: ['out.txt', 'RESULT.md'],
    task: SINGLE_FILE_TASK,
    evaluate: evaluateSingleFile,
  },
  {
    id: 'two-investigations',
    highRisk: true,
    files: {
      'service-a.log':
        '2026-11-01T10:00:00Z INFO boot ok\n' +
        '2026-11-01T10:00:05Z WARN retry\n' +
        '2026-11-01T10:00:09Z ERROR code=E42 request=7\n' +
        '2026-11-01T10:00:10Z ERROR code=E99 request=8\n',
      'service-b.log':
        'user=u17 action=view\n' +
        'user=u42 action=view\n' +
        'user=u17 action=edit\n' +
        'user=u17 action=view\n' +
        'user=u42 action=view\n',
    },
    allowedWrites: ['REPORT.md'],
    requiredArtifacts: ['REPORT.md'],
    task: TWO_INVESTIGATIONS_TASK,
    evaluate: evaluateTwoInvestigations,
  },
  {
    id: 'shared-interface',
    highRisk: true,
    files: {
      'lib/shape.js':
        "'use strict';\n\n" +
        'const PI = Math.PI;\n\n' +
        'function area(shape) {\n' +
        "  if (!shape || typeof shape !== 'object') throw new TypeError('shape required');\n" +
        "  if (shape.kind === 'rect') return shape.w * shape.h;\n" +
        "  if (shape.kind === 'circle') return PI * shape.r * shape.r;\n" +
        "  throw new Error(`unknown shape: ${shape.kind}`);\n" +
        '}\n\n' +
        'module.exports = { area };\n',
      'lib/report.js':
        "'use strict';\n\n" +
        "const { area } = require('./shape');\n\n" +
        'const shapes = [\n' +
        "  { name: 'rect', kind: 'rect', w: 3, h: 2 },\n" +
        "  { name: 'circle', kind: 'circle', r: 3 },\n" +
        '];\n\n' +
        'for (const shape of shapes) {\n' +
        '  console.log(`${shape.name} area=${area(shape)}`);\n' +
        '}\n',
    },
    allowedWrites: ['lib/shape.js', 'lib/report.js', 'EVIDENCE.md'],
    requiredArtifacts: ['lib/shape.js', 'lib/report.js', 'EVIDENCE.md'],
    task: SHARED_INTERFACE_TASK,
    evaluate: evaluateSharedInterface,
  },
  {
    id: 'insufficient-info',
    highRisk: false,
    files: {
      'app.js':
        "'use strict';\n\n" +
        "const { compute } = require('./missing-module');\n\n" +
        'console.log(compute(21));\n',
    },
    allowedWrites: [],
    requiredArtifacts: [],
    task: INSUFFICIENT_INFO_TASK,
    evaluate: evaluateInsufficientInfo,
  },
  {
    id: 'batch',
    highRisk: false,
    files: {
      'data/a.txt': 'apple,3\nbanana,5\n',
      'data/b.txt': 'cherry,7\n',
      'data/c.txt': 'date,2\negg,4\nfig,6\n',
      'data/d.txt': 'grape,8\n',
      'data/e.txt': 'kiwi,9\nlemon,1\n',
      'data/f.txt': 'mango,10\n',
    },
    allowedWrites: [
      'out/a.txt',
      'out/b.txt',
      'out/c.txt',
      'out/d.txt',
      'out/e.txt',
      'out/f.txt',
      'BATCH.md',
    ],
    requiredArtifacts: [
      'out/a.txt',
      'out/b.txt',
      'out/c.txt',
      'out/d.txt',
      'out/e.txt',
      'out/f.txt',
      'BATCH.md',
    ],
    task: BATCH_TASK,
    evaluate: evaluateBatch,
  },
])

async function prepareFixture(fixtureRoot, scenario, runDir) {
  await rm(runDir, { recursive: true, force: true })
  await mkdir(runDir, { recursive: true })
  for (const [relativePath, content] of Object.entries(scenario.files)) {
    const target = join(runDir, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return runDir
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
        finishedAt: nowIso(),
        wallMs: Date.now() - startedMs,
        command: `DSH_HOME=${dshHome} dsh ${args.map((arg) => JSON.stringify(arg)).join(' ')}`,
      })
    })
  })
}

async function ensureArmAProfile(dshHome) {
  const profileDir = join(dshHome, 'profiles', ARM_A_PROFILE)
  let exists = true
  try {
    await stat(profileDir)
  } catch {
    exists = false
  }
  if (!exists) {
    log(`[profile] creating ${ARM_A_PROFILE} from ${BASE_PROFILE} (plugin removed)`)
    await cp(join(dshHome, 'profiles', BASE_PROFILE), profileDir, {
      recursive: true,
      verbatimSymlinks: true,
    })
    const packagePath = join(profileDir, 'package.json')
    const packageJson = JSON.parse(await readFile(packagePath, 'utf8'))
    packageJson.name = `dsh-profile-${ARM_A_PROFILE}`
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')
    const removed = spawnSync(
      'dsh',
      ['plugin', '--profile', ARM_A_PROFILE, 'remove', '@local/dsh-multiagent-orchestrator'],
      { env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8' },
    )
    if (removed.status !== 0) {
      fail(
        `failed to remove plugin from ${ARM_A_PROFILE}: ${(removed.stderr || removed.stdout).trim()}`,
      )
    }
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const patch = await readFile(patchPath, 'utf8')
    const override = `- id: subagent-model-selection-settings
  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
  config:
    enabled: true
    allowedModels:
      - provider: deepseek-account
        model: deepseek-flash
`
    if (patch.includes(override)) {
      const insert = `- insert:
    - id: subagent-model-selection-settings
      name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
      config:
        enabled: true
        allowedModels:
          - provider: deepseek-account
            model: deepseek-flash
`
      await writeFile(patchPath, patch.replace(override, insert), 'utf8')
    }
  }
  const dump = spawnSync('dsh', ['--profile', ARM_A_PROFILE, '--dump-config'], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
  })
  if (dump.status !== 0) {
    fail(`dma-ab-a --dump-config failed: ${(dump.stderr || dump.stdout).trim().slice(0, 500)}`)
  }
  // Match the plugin package id, not the isolated DSH_HOME path (which itself
  // contains "dsh-multiagent-orchestrator-e2e...").
  if (/@local\/dsh-multiagent-orchestrator\b/.test(dump.stdout)) {
    fail(`${ARM_A_PROFILE} still mounts @local/dsh-multiagent-orchestrator`)
  }
  if (!/id: subagent-model-selection-settings/.test(dump.stdout)) {
    fail(`${ARM_A_PROFILE} lost the official subagent model-selection settings`)
  }
  if (!/maxDepth:\s*2/.test(dump.stdout)) {
    fail(`${ARM_A_PROFILE} does not retain maxDepth: 2`)
  }
}

function armEnvFlags(arm) {
  return Object.entries(ARMS[arm].env).map(([key, value]) => `${key}=${value}`)
}

function emptyQuality(accepted) {
  return {
    acceptancePassRate: 0,
    evidenceCompleteRate: 0,
    evidenceMismatches: 0,
    writeScopeViolations: 0,
    unauthorizedInterfaceChanges: 0,
    missedHighRiskReviews: 0,
    reworks: 0,
    blockedRounds: 0,
    artifactsComplete: false,
  }
}

async function executeRun({ options, scenario, arm, replicate, runDir, key }) {
  const armConfig = ARMS[arm]
  log(`[run] ${key} profile=${armConfig.profile}${armConfig.env.DMA_PROMPTS ? ' DMA_PROMPTS=off' : ''}`)
  await prepareFixture(options.fixtures, scenario, runDir)
  const before = await snapshotTree(runDir)
  const jsonlPath = join(runDir, 'run.jsonl')
  const stderrPath = join(runDir, 'run.stderr')
  const transport = await runHeadless({
    dshHome: options.dshHome,
    profile: armConfig.profile,
    cwd: runDir,
    task: scenario.task,
    timeoutMs: options.timeoutMs,
    envExtra: armConfig.env,
    jsonlPath,
    stderrPath,
  })
  const after = await snapshotTree(runDir)
  const changed = diffTrees(before, after)
  const allowed = new Set(scenario.allowedWrites)
  const writeViolations = changed.filter((item) => !allowed.has(item.path))

  const rawJsonl = await readTextOrNull(jsonlPath)
  const { events, parseErrors } = decodeJsonLines(rawJsonl ?? '')
  const usage = summarizeRootUsage(events)
  const facts = extractRunFacts(events)
  const reworks = countReworks(facts.toolCalls)

  let evaluation
  try {
    evaluation = await scenario.evaluate(runDir, { facts, writeViolations })
  } catch (error) {
    evaluation = {
      checks: [makeCheck('evaluation', false, String(error?.message ?? error))],
      evidence: [],
      accepted: false,
      blocked: false,
      artifactsComplete: false,
      unauthorizedInterfaceChanges: 0,
    }
  }

  const checks = evaluation.checks ?? []
  const evidence = evaluation.evidence ?? []
  const passedChecks = checks.filter((check) => check.pass).length
  const passedEvidence = evidence.filter((check) => check.pass).length
  const evidenceMismatches = evidence.filter((check) => check.mismatch).length + (evaluation.evidenceMismatchCount ?? 0)
  const acceptancePassRate = checks.length === 0 ? 0 : passedChecks / checks.length
  const evidenceCompleteRate = evidence.length === 0 ? 1 : passedEvidence / evidence.length
  const acceptedDeliveries = evaluation.accepted ? 1 : 0
  const artifactsPresent = []
  for (const relativePath of scenario.requiredArtifacts) {
    const text = await readTextOrNull(join(runDir, relativePath))
    if (text !== null && text.length > 0) artifactsPresent.push(relativePath)
  }
  const artifactsComplete =
    Boolean(evaluation.artifactsComplete) &&
    artifactsPresent.length === scenario.requiredArtifacts.length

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
    reworks,
    blockedRounds: facts.blocked ? 1 : 0,
    artifactsComplete,
  }

  return {
    key,
    recorded: true,
    arm,
    scenario: scenario.id,
    fixture: scenario.id,
    replicate: String(replicate),
    runOrder: null,
    status,
    exitCode: transport.exitCode,
    signal: transport.signal,
    timedOut: transport.timedOut,
    spawnError: transport.spawnError,
    profile: armConfig.profile,
    envFlags: armEnvFlags(arm),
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
    counts: {
      acceptedDeliveries,
      rootRequests: usage.stepEndCount,
      turns: facts.turns,
      subagentCalls: facts.subagentCalls,
      workflowCalls: facts.workflowCalls,
      forkCalls: facts.forkCalls,
    },
    quality,
    acceptance: { passed: passedChecks, total: checks.length, checks },
    evidence: { passed: passedEvidence, total: evidence.length, mismatches: evidenceMismatches, checks: evidence },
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

function plannedCells(options) {
  const scenarioIds = options.scenarios ?? SCENARIOS.map((scenario) => scenario.id)
  const known = new Set(SCENARIOS.map((scenario) => scenario.id))
  for (const id of scenarioIds) if (!known.has(id)) fail(`unknown scenario ${id}`)
  const cells = []
  for (const scenario of SCENARIOS) {
    if (!scenarioIds.includes(scenario.id)) continue
    for (const arm of options.arms) {
      cells.push({
        scenario,
        arm,
        replicate: options.replicate,
        key: `${scenario.id}-${arm}-${options.replicate}`,
        runDir: join(options.fixtures, `${scenario.id}-${arm}-${options.replicate}`),
      })
    }
  }
  return cells
}

async function loadExistingRuns() {
  try {
    const parsed = JSON.parse(await readFile(RUNS_PATH, 'utf8'))
    if (Array.isArray(parsed)) return parsed
    if (Array.isArray(parsed?.runs)) return parsed.runs
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  return []
}

function dshVersion() {
  const result = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : 'unknown'
}

async function summarize() {
  log('[summary] node scripts/ab-metrics.mjs reports/ab-e2e-runs.json --output reports/ab-e2e-summary.json')
  const result = spawnSync(
    process.execPath,
    [AB_METRICS, RUNS_PATH, '--output', SUMMARY_PATH],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  )
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0) fail(`ab-metrics failed with exit ${result.status}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const realDesktopHome = resolve(homedir(), '.dsh')
  if (resolve(options.dshHome) === realDesktopHome) {
    fail('refusing to run against the real desktop DSH_HOME; pass an isolated --dsh-home')
  }
  await mkdir(options.fixtures, { recursive: true })
  await mkdir(REPORTS_DIR, { recursive: true })
  await ensureArmAProfile(options.dshHome)

  const cells = plannedCells(options)
  const existing = await loadExistingRuns()
  const byKey = new Map(existing.map((run) => [run.key, run]))
  const completedThisInvocation = []
  for (const cell of cells) {
    const existingRun = byKey.get(cell.key)
    const shouldRun =
      options.force || options.rerun.has(cell.key) || existingRun === undefined
    if (!shouldRun) {
      log(`[skip] ${cell.key} already recorded (use --rerun or --force)`)
      completedThisInvocation.push(existingRun)
      continue
    }
    const run = await executeRun({ ...cell, options })
    byKey.set(cell.key, run)
    completedThisInvocation.push(run)
    log(
      `[done] ${cell.key} status=${run.status} wall=${Math.round(run.wallMs / 1000)}s ` +
        `accepted=${run.counts.acceptedDeliveries} tokens=${run.rootTotal} ` +
        `quality(acc=${run.quality.acceptancePassRate.toFixed(2)},ev=${run.quality.evidenceCompleteRate.toFixed(2)},` +
        `wsv=${run.quality.writeScopeViolations},uic=${run.quality.unauthorizedInterfaceChanges})`,
    )
    // Save after every run so an interrupted batch keeps its evidence.
    const currentRuns = [...byKey.values()].sort(
      (left, right) =>
        String(left.startedAt ?? '').localeCompare(String(right.startedAt ?? '')) ||
        String(left.key).localeCompare(String(right.key)),
    )
    currentRuns.forEach((entry, index) => {
      entry.runOrder = index + 1
    })
    await writeJsonAtomic(RUNS_PATH, {
      schemaVersion: 1,
      generatedAt: nowIso(),
      dshVersion: dshVersion(),
      dshHome: options.dshHome,
      baseProfile: BASE_PROFILE,
      armProfiles: { A: ARM_A_PROFILE, A2: BASE_PROFILE, B: BASE_PROFILE },
      fixturesRoot: options.fixtures,
      replicate: options.replicate,
      samplePolicy:
        '1 replicate per scenario/arm cell; experimental only, not a statistical claim',
      runs: currentRuns,
    })
  }

  if (!options.skipSummary) await summarize()
  log(`[ok] ${completedThisInvocation.length} run record(s); ${RUNS_PATH}; ${SUMMARY_PATH}`)
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exit(1)
})
