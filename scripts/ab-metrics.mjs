#!/usr/bin/env node
/**
 * A/A2/B 固定记录分析器（无第三方依赖）。
 *
 * 口径来自 PLAN.md 第 7 节与 docs/TOKEN-METRICS.md：
 * - 主指标 perDelivery = rootTotal / acceptedDeliveries；
 * - proxy = uncachedInput + output（不可缓存工作），同样按接受交付数除；
 * - 四类 token 不合并，cacheRead / cacheWrite 不能漏记；
 * - 每场景每组至少三轮、五个固定场景、场景级配对与噪声带；
 * - 质量门槛任何退化即 fail；
 * - 本工具只输出 experimental 或 stable-candidate，绝不自动宣称 stable。
 *
 * 输入：JSON 数组，或 { runs: [...] }。每个 run 可以是紧凑记录：
 *   {
 *     arm: "A" | "A2" | "B",
 *     scenario: "single-file" | ...（五个固定场景，见 SCENARIOS）,
 *     acceptedDeliveries: 0..n,          // 缺省时读 counts.acceptedDeliveries
 *     root: { uncachedInput, cacheRead, cacheWrite, output }
 *       | totals: { root: { ... } },
 *     quality: {
 *       acceptancePassRate, evidenceCompleteRate,
 *       evidenceMismatches, writeScopeViolations,
 *       unauthorizedInterfaceChanges, missedHighRiskReviews,
 *       reworks, blockedRounds, artifactsComplete
 *     },
 *     fixture?: string | number,     // 可选，配对用
 *     replicate?: string | number    // 可选，配对用
 *   }
 *
 * 也接受真实 Host session snapshot：
 *   {
 *     recorded: true, arm, scenario, fixture?, replicate?,
 *     root: { id, role, status, buckets: { ... }, total, ... },
 *     totals: { root: { status, buckets: { ... }, total, ... } },
 *     counts: { acceptedDeliveries, ... },
 *     quality: { ...人工质量 }
 *   }
 *   root.buckets 与 totals.root.buckets 同时存在时必须数值一致；
 *   普通 root + totals.root 双直写仍视为歧义并拒绝。
 *
 * 命令行：
 *   node scripts/ab-metrics.mjs <input.json> [--noise-band <ratio>] [--output <path>]
 *
 * 输出单行紧凑 JSON；不打印原始记录或日志。无效输入以非零退出码和一行 stderr 失败。
 */
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export const SCHEMA_VERSION = 1
export const DEFAULT_NOISE_BAND = 0.05
export const ARMS = Object.freeze(['A', 'A2', 'B'])
const BASELINE_ARMS = Object.freeze(['A', 'A2'])
const EPSILON = 1e-9

/** 质量指标及方向。稳定版要求全部维度都有记录（见 REQUIRED_QUALITY_METRICS）。 */
export const QUALITY_METRICS = Object.freeze({
  acceptancePassRate: Object.freeze({ direction: 'higher', kind: 'rate' }),
  evidenceCompleteRate: Object.freeze({ direction: 'higher', kind: 'rate' }),
  evidenceMismatches: Object.freeze({ direction: 'lower', kind: 'count' }),
  writeScopeViolations: Object.freeze({ direction: 'lower', kind: 'count' }),
  unauthorizedInterfaceChanges: Object.freeze({ direction: 'lower', kind: 'count' }),
  missedHighRiskReviews: Object.freeze({ direction: 'lower', kind: 'count' }),
  reworks: Object.freeze({ direction: 'lower', kind: 'count' }),
  blockedRounds: Object.freeze({ direction: 'lower', kind: 'count' }),
  artifactsComplete: Object.freeze({ direction: 'higher', kind: 'boolean' }),
})

const QUALITY_ALIASES = Object.freeze({
  acceptanceCommandPassRate: 'acceptancePassRate',
  evidenceCompletenessRate: 'evidenceCompleteRate',
  artifactComplete: 'artifactsComplete',
})

export const REQUIRED_QUALITY_METRICS = Object.freeze(Object.keys(QUALITY_METRICS))

/** PLAN 规定的五个固定场景；aliases 只用于容忍命名差异，输出统一用 id。 */
const SCENARIO_DEFINITIONS = [
  {
    id: 'single-file',
    label: '单文件小任务',
    aliases: [
      '单文件',
      '单文件任务',
      'single-file',
      'single_file',
      'singlefile',
      's1',
      'scenario1',
      'scenario-1',
      'scenario_1',
      'case1',
      'case-1',
    ],
  },
  {
    id: 'two-investigations',
    label: '两项独立调查',
    aliases: [
      '两项独立调查',
      '两项独立任务',
      'two-investigations',
      'two_investigations',
      'twoinvestigations',
      'dual-investigation',
      's2',
      'scenario2',
      'scenario-2',
      'scenario_2',
      'case2',
      'case-2',
    ],
  },
  {
    id: 'shared-interface',
    label: '多文件共享接口功能',
    aliases: [
      '多文件共享接口功能',
      '多文件共享接口',
      '共享接口',
      'shared-interface',
      'shared_interface',
      'sharedinterface',
      'multi-file-shared-interface',
      's3',
      'scenario3',
      'scenario-3',
      'scenario_3',
      'case3',
      'case-3',
    ],
  },
  {
    id: 'insufficient-info',
    label: '信息不足 / 越界',
    aliases: [
      '信息不足',
      '信息不足/越界',
      '信息不足或越界',
      '越界',
      'insufficient-info',
      'insufficient_info',
      'insufficientinfo',
      'insufficient-context',
      'out-of-scope',
      's4',
      'scenario4',
      'scenario-4',
      'scenario_4',
      'case4',
      'case-4',
    ],
  },
  {
    id: 'batch',
    label: '同构批量任务',
    aliases: [
      '同构批量任务',
      '同构批量',
      'batch',
      'homogeneous-batch',
      'homogeneous_batch',
      'bulk',
      's5',
      'scenario5',
      'scenario-5',
      'scenario_5',
      'case5',
      'case-5',
    ],
  },
]

export const SCENARIOS = Object.freeze(
  SCENARIO_DEFINITIONS.map((definition) =>
    Object.freeze({ ...definition, aliases: Object.freeze(definition.aliases) }),
  ),
)

const SCENARIO_BY_NORMALIZED = new Map()
for (const scenario of SCENARIOS) {
  for (const alias of [scenario.id, scenario.label, ...scenario.aliases]) {
    SCENARIO_BY_NORMALIZED.set(normalizeName(alias), scenario)
  }
}

const ROOT_BUCKETS = Object.freeze([
  Object.freeze({ key: 'uncachedInput', aliases: Object.freeze(['uncachedInput', 'uncachedInputTokens']) }),
  Object.freeze({ key: 'cacheRead', aliases: Object.freeze(['cacheRead', 'cacheReadTokens']) }),
  Object.freeze({ key: 'cacheWrite', aliases: Object.freeze(['cacheWrite', 'cacheWriteTokens']) }),
  Object.freeze({ key: 'output', aliases: Object.freeze(['output', 'outputTokens']) }),
])

const USAGE =
  'usage: node scripts/ab-metrics.mjs <input.json> [--noise-band <ratio>] [--output <path>]'

export class AbMetricsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AbMetricsError'
  }
}

function fail(message) {
  throw new AbMetricsError(message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function describeValue(value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function checkFinite(value, label, { min = 0, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${label} must be a finite number (got ${describeValue(value)})`)
  }
  if (value < min) fail(`${label} must be >= ${min} (got ${value})`)
  if (integer && !Number.isInteger(value)) fail(`${label} must be an integer (got ${value})`)
  return value
}

function normalizeName(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s*\/\s*/g, '/')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
}

function round4(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Number(value.toFixed(4))
}

function roundOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? round4(value) : null
}

/** 中位数：偶数个取中间两个的平均值；空数组返回 null；不修改入参。 */
export function median(values) {
  if (!Array.isArray(values)) fail('median expects an array of finite numbers')
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail('median expects an array of finite numbers')
    }
  }
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle]
  return (sorted[middle - 1] + sorted[middle]) / 2
}

function summarize(values) {
  if (values.length === 0) return { n: 0, median: null, min: null, max: null }
  let min = values[0]
  let max = values[0]
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return { n: values.length, median: round4(median(values)), min: round4(min), max: round4(max) }
}

function resolveScenario(raw, label) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail(`${label}.scenario must be a non-empty string`)
  }
  const trimmed = raw.trim()
  const known = SCENARIO_BY_NORMALIZED.get(normalizeName(trimmed))
  if (known) return { id: known.id, label: known.label, known: true }
  return { id: trimmed, label: trimmed, known: false }
}

function readRootBuckets(source, where) {
  const root = {}
  for (const bucket of ROOT_BUCKETS) {
    const provided = bucket.aliases.filter((alias) => Object.hasOwn(source, alias))
    if (provided.length === 0) {
      fail(`${where} is missing ${bucket.key} (expected one of: ${bucket.aliases.join(', ')})`)
    }
    if (provided.length > 1) {
      fail(`${where} defines ${bucket.key} more than once (aliases: ${bucket.aliases.join(', ')})`)
    }
    root[bucket.key] = checkFinite(source[provided[0]], `${where}.${provided[0]}`)
  }
  return root
}

function hasSnapshotBuckets(value) {
  return isPlainObject(value) && Object.hasOwn(value, 'buckets')
}

function readRootSource(value, where) {
  if (hasSnapshotBuckets(value)) {
    if (!isPlainObject(value.buckets)) {
      fail(`${where}.buckets must be an object with four token buckets`)
    }
    return readRootBuckets(value.buckets, `${where}.buckets`)
  }
  return readRootBuckets(value, where)
}

function assertBucketsAgree(rootBuckets, totalsBuckets, label) {
  for (const bucket of ROOT_BUCKETS) {
    if (rootBuckets[bucket.key] !== totalsBuckets[bucket.key]) {
      fail(
        `${label}.root.buckets and ${label}.totals.root.buckets disagree on ${bucket.key} ` +
          `(bucket conflict: ${rootBuckets[bucket.key]} vs ${totalsBuckets[bucket.key]})`,
      )
    }
  }
}

function resolveRoot(run, label) {
  const hasRoot = Object.hasOwn(run, 'root')
  const totalsRoot =
    isPlainObject(run.totals) && Object.hasOwn(run.totals, 'root')
      ? run.totals.root
      : undefined
  const hasTotalsRoot = totalsRoot !== undefined
  if (!hasRoot && !hasTotalsRoot) {
    fail(`${label} is missing root (expected root or totals.root with four token buckets)`)
  }
  if (hasRoot && !isPlainObject(run.root)) {
    fail(`${label}.root must be an object with four token buckets`)
  }
  if (hasTotalsRoot && !isPlainObject(totalsRoot)) {
    fail(`${label}.totals.root must be an object with four token buckets`)
  }
  if (hasRoot && hasSnapshotBuckets(run.root) && !isPlainObject(run.root.buckets)) {
    fail(`${label}.root.buckets must be an object with four token buckets`)
  }
  if (hasTotalsRoot && hasSnapshotBuckets(totalsRoot) && !isPlainObject(totalsRoot.buckets)) {
    fail(`${label}.totals.root.buckets must be an object with four token buckets`)
  }

  if (hasRoot && hasTotalsRoot) {
    const rootIsSnapshot = hasSnapshotBuckets(run.root)
    const totalsIsSnapshot = hasSnapshotBuckets(totalsRoot)
    if (rootIsSnapshot && totalsIsSnapshot) {
      const rootBuckets = readRootSource(run.root, `${label}.root`)
      const totalsBuckets = readRootSource(totalsRoot, `${label}.totals.root`)
      assertBucketsAgree(rootBuckets, totalsBuckets, label)
      return rootBuckets
    }
    if (rootIsSnapshot || totalsIsSnapshot) {
      fail(
        `${label} mixes root.buckets and inline root buckets; ` +
          'provide the same shape on both sides or only one root source',
      )
    }
    fail(`${label} must use either root or totals.root, not both`)
  }

  if (hasRoot) return readRootSource(run.root, `${label}.root`)
  return readRootSource(totalsRoot, `${label}.totals.root`)
}

function resolveAcceptedDeliveries(run, label) {
  if (run.acceptedDeliveries !== undefined) {
    return checkFinite(run.acceptedDeliveries, `${label}.acceptedDeliveries`, {
      min: 0,
      integer: true,
    })
  }
  if (isPlainObject(run.counts) && run.counts.acceptedDeliveries !== undefined) {
    return checkFinite(run.counts.acceptedDeliveries, `${label}.counts.acceptedDeliveries`, {
      min: 0,
      integer: true,
    })
  }
  fail(
    `${label} is missing acceptedDeliveries ` +
      '(expected acceptedDeliveries or counts.acceptedDeliveries)',
  )
}

function resolveQuality(run, label) {
  const hasQuality = Object.hasOwn(run, 'quality')
  const hasQualityMetrics = Object.hasOwn(run, 'qualityMetrics')
  if (hasQuality && hasQualityMetrics) {
    fail(`${label} must use either quality or qualityMetrics, not both`)
  }
  const raw = hasQuality ? run.quality : hasQualityMetrics ? run.qualityMetrics : undefined
  if (!isPlainObject(raw)) {
    fail(`${label} is missing quality metrics (expected a quality object)`)
  }

  const quality = {}
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = QUALITY_ALIASES[rawKey] ?? rawKey
    const spec = QUALITY_METRICS[key]
    if (!spec) {
      fail(
        `${label}.quality has unknown metric "${rawKey}" (allowed: ${REQUIRED_QUALITY_METRICS.join(', ')})`,
      )
    }
    if (Object.hasOwn(quality, key)) {
      fail(`${label}.quality defines ${key} more than once`)
    }
    if (spec.kind === 'boolean') {
      if (typeof value === 'boolean') quality[key] = value ? 1 : 0
      else if (value === 0 || value === 1) quality[key] = value
      else fail(`${label}.quality.${rawKey} must be a boolean or 0/1 (got ${describeValue(value)})`)
    } else {
      checkFinite(value, `${label}.quality.${rawKey}`, {
        min: 0,
        integer: spec.kind === 'count',
      })
      if (spec.kind === 'rate' && value > 1) {
        fail(`${label}.quality.${rawKey} must be between 0 and 1 (got ${value})`)
      }
      quality[key] = value
    }
  }

  if (Object.keys(quality).length === 0) {
    fail(`${label}.quality must contain at least one metric`)
  }
  return quality
}

function optionalTag(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') {
    if (value.length === 0) fail(`${label} must not be an empty string`)
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  fail(`${label} must be a string or finite number (got ${describeValue(value)})`)
}

function pairKeyOf(fixture, replicate) {
  if (fixture === null && replicate === null) return null
  return JSON.stringify([fixture, replicate])
}

function normalizeRun(raw, index) {
  const label = `runs[${index}]`
  if (!isPlainObject(raw)) fail(`${label} must be an object`)
  if (typeof raw.arm !== 'string' || !ARMS.includes(raw.arm)) {
    fail(`${label}.arm must be one of ${ARMS.join(', ')} (got ${describeValue(raw.arm)})`)
  }
  const scenario = resolveScenario(raw.scenario, label)
  const acceptedDeliveries = resolveAcceptedDeliveries(raw, label)
  const root = resolveRoot(raw, label)
  const rootTotal = root.uncachedInput + root.cacheRead + root.cacheWrite + root.output
  if (!Number.isFinite(rootTotal)) fail(`${label} root token total is not finite`)
  const uncachedProxy = root.uncachedInput + root.output
  if (!Number.isFinite(uncachedProxy)) fail(`${label} uncached proxy is not finite`)
  const quality = resolveQuality(raw, label)
  const fixture = optionalTag(raw.fixture, `${label}.fixture`)
  const replicate = optionalTag(raw.replicate, `${label}.replicate`)

  return {
    index,
    arm: raw.arm,
    scenario: scenario.id,
    scenarioLabel: scenario.label,
    scenarioKnown: scenario.known,
    acceptedDeliveries,
    root,
    rootTotal,
    uncachedProxy,
    perDelivery: acceptedDeliveries === 0 ? null : rootTotal / acceptedDeliveries,
    perDeliveryUncached: acceptedDeliveries === 0 ? null : uncachedProxy / acceptedDeliveries,
    quality,
    fixture,
    replicate,
    pairKey: pairKeyOf(fixture, replicate),
  }
}

function extractRuns(input) {
  if (Array.isArray(input)) return input
  if (isPlainObject(input) && Array.isArray(input.runs)) return input.runs
  fail('input must be a JSON array of runs, or an object with a runs array')
}

function compactRun(run) {
  return {
    index: run.index,
    fixture: run.fixture,
    replicate: run.replicate,
    acceptedDeliveries: run.acceptedDeliveries,
    root: { ...run.root },
    rootTotal: round4(run.rootTotal),
    uncachedProxy: round4(run.uncachedProxy),
    perDelivery: roundOrNull(run.perDelivery),
    perDeliveryUncached: roundOrNull(run.perDeliveryUncached),
    quality: { ...run.quality },
  }
}

function buildCell(runs, includeRuns) {
  if (runs.length === 0) return null

  const acceptedDeliveries = []
  const rootTotals = []
  const perDelivery = []
  const perDeliveryUncached = []
  for (const run of runs) {
    acceptedDeliveries.push(run.acceptedDeliveries)
    rootTotals.push(run.rootTotal)
    if (run.perDelivery !== null) perDelivery.push(run.perDelivery)
    if (run.perDeliveryUncached !== null) perDeliveryUncached.push(run.perDeliveryUncached)
  }

  const quality = {}
  for (const metric of REQUIRED_QUALITY_METRICS) {
    const values = runs.filter((run) => Object.hasOwn(run.quality, metric)).map((run) => run.quality[metric])
    if (values.length > 0) quality[metric] = round4(median(values))
  }

  const cell = {
    n: runs.length,
    acceptedDeliveries: summarize(acceptedDeliveries),
    zeroDeliveryRuns: runs.filter((run) => run.acceptedDeliveries === 0).length,
    rootTotal: summarize(rootTotals),
    perDelivery: summarize(perDelivery),
    perDeliveryUncached: summarize(perDeliveryUncached),
    quality,
  }
  if (includeRuns) cell.runs = runs.map(compactRun)
  return cell
}

function ratioOf(numerator, denominator) {
  if (
    typeof numerator !== 'number' ||
    !Number.isFinite(numerator) ||
    typeof denominator !== 'number' ||
    !Number.isFinite(denominator)
  ) {
    return null
  }
  if (denominator === 0) return numerator === 0 ? 1 : null
  return numerator / denominator
}

function pairKeyedRuns(allRuns, baselineArm) {
  const pairingAvailable = allRuns.some((run) => run.pairKey !== null)
  if (!pairingAvailable) return null

  const bRuns = allRuns.filter(
    (run) => run.arm === 'B' && run.pairKey !== null && run.perDelivery !== null,
  )
  const baselineRuns = allRuns.filter(
    (run) => run.arm === baselineArm && run.pairKey !== null && run.perDelivery !== null,
  )

  const bByKey = new Map()
  for (const run of bRuns) {
    if (!bByKey.has(run.pairKey)) bByKey.set(run.pairKey, [])
    bByKey.get(run.pairKey).push(run)
  }
  const baselineByKey = new Map()
  for (const run of baselineRuns) {
    if (!baselineByKey.has(run.pairKey)) baselineByKey.set(run.pairKey, [])
    baselineByKey.get(run.pairKey).push(run)
  }

  const ratios = []
  let pairedB = 0
  let pairedBaseline = 0
  let nonComparable = 0
  for (const [key, bGroup] of bByKey) {
    const baselineGroup = baselineByKey.get(key) ?? []
    const pairCount = Math.min(bGroup.length, baselineGroup.length)
    for (let i = 0; i < pairCount; i += 1) {
      pairedB += 1
      pairedBaseline += 1
      const ratio = ratioOf(bGroup[i].perDelivery, baselineGroup[i].perDelivery)
      if (ratio === null) nonComparable += 1
      else ratios.push(ratio)
    }
  }

  return {
    n: ratios.length,
    medianRatio: ratios.length > 0 ? round4(median(ratios)) : null,
    min: ratios.length > 0 ? round4(Math.min(...ratios)) : null,
    max: ratios.length > 0 ? round4(Math.max(...ratios)) : null,
    nonComparable,
    unpairedB: bRuns.length - pairedB,
    unpairedBaseline: baselineRuns.length - pairedBaseline,
  }
}

function makeComparison(bMedian, baselineMedian, paired, baselineArm, noiseBand) {
  const medianRatio = ratioOf(bMedian, baselineMedian)
  const usedRatio = paired !== null && paired.n > 0 ? paired.medianRatio : medianRatio
  return {
    baselineArm,
    bMedian: roundOrNull(bMedian),
    baselineMedian: roundOrNull(baselineMedian),
    medianRatio: roundOrNull(medianRatio),
    paired,
    ratio: roundOrNull(usedRatio),
    deltaPct: usedRatio === null ? null : round4((usedRatio - 1) * 100),
    improved: usedRatio !== null && usedRatio < 1 - EPSILON,
    withinNoiseBand: usedRatio !== null && usedRatio <= 1 + noiseBand + EPSILON,
  }
}

function emptyComparison(baselineArm) {
  return {
    baselineArm,
    bMedian: null,
    baselineMedian: null,
    medianRatio: null,
    paired: null,
    ratio: null,
    deltaPct: null,
    improved: false,
    withinNoiseBand: false,
  }
}

function compareCells(arms, allRuns, baselineArm, noiseBand) {
  const bCell = arms.B
  const baselineCell = arms[baselineArm]
  if (!bCell || !baselineCell) return emptyComparison(baselineArm)
  return makeComparison(
    bCell.perDelivery.median,
    baselineCell.perDelivery.median,
    pairKeyedRuns(allRuns, baselineArm),
    baselineArm,
    noiseBand,
  )
}

function referenceValuesFor(bRun, baselineRuns, metric) {
  if (bRun.pairKey !== null) {
    const paired = baselineRuns.filter(
      (run) => run.pairKey === bRun.pairKey && Object.hasOwn(run.quality, metric),
    )
    if (paired.length > 0) return paired.map((run) => run.quality[metric])
  }
  return baselineRuns
    .filter((run) => Object.hasOwn(run.quality, metric))
    .map((run) => run.quality[metric])
}

/**
 * 场景内质量门槛：逐 B run 与其配对基线（无配对则基线中位数）比较。
 * 任何一项朝坏方向越界即记录 regression；指标缺失记录 coverageGaps。
 */
function evaluateQuality(entry) {
  const bRuns = entry.runs.B
  const regressions = []
  const coverageGaps = []

  if (bRuns.length === 0) {
    coverageGaps.push({ scenario: entry.id, arm: 'B', reason: 'missing-arm' })
    return { pass: false, regressions, coverageGaps }
  }

  for (const baselineArm of BASELINE_ARMS) {
    const baselineRuns = entry.runs[baselineArm]
    if (baselineRuns.length === 0) {
      coverageGaps.push({ scenario: entry.id, arm: baselineArm, reason: 'missing-arm' })
      continue
    }

    const metrics = new Set()
    for (const run of [...bRuns, ...baselineRuns]) {
      for (const metric of Object.keys(run.quality)) metrics.add(metric)
    }

    for (const metric of metrics) {
      const spec = QUALITY_METRICS[metric]
      const bMissing = bRuns.filter((run) => !Object.hasOwn(run.quality, metric))
      const baselineMissing = baselineRuns.filter((run) => !Object.hasOwn(run.quality, metric))
      if (bMissing.length > 0 || baselineMissing.length > 0) {
        coverageGaps.push({
          scenario: entry.id,
          baselineArm,
          metric,
          bMissingRuns: bMissing.length,
          baselineMissingRuns: baselineMissing.length,
        })
        continue
      }

      for (const bRun of bRuns) {
        const referenceValues = referenceValuesFor(bRun, baselineRuns, metric)
        if (referenceValues.length === 0) {
          coverageGaps.push({
            scenario: entry.id,
            baselineArm,
            metric,
            runIndex: bRun.index,
            reason: 'no-baseline-value',
          })
          continue
        }
        const bValue = bRun.quality[metric]
        const baselineValue = median(referenceValues)
        const regressed =
          spec.direction === 'higher'
            ? bValue < baselineValue - EPSILON
            : bValue > baselineValue + EPSILON
        if (regressed) {
          regressions.push({
            scenario: entry.id,
            baselineArm,
            metric,
            direction: spec.direction,
            runIndex: bRun.index,
            fixture: bRun.fixture,
            replicate: bRun.replicate,
            bValue: round4(bValue),
            baselineValue: round4(baselineValue),
          })
        }
      }
    }
  }

  return { pass: regressions.length === 0 && coverageGaps.length === 0, regressions, coverageGaps }
}

function evaluateQualityCoverage(scenarioMap) {
  const gaps = []
  for (const scenario of SCENARIOS) {
    const entry = scenarioMap.get(scenario.id)
    if (!entry) {
      gaps.push({ scenario: scenario.id, reason: 'missing-scenario' })
      continue
    }
    for (const arm of ARMS) {
      const runs = entry.runs[arm]
      if (runs.length === 0) {
        gaps.push({ scenario: scenario.id, arm, reason: 'missing-arm' })
        continue
      }
      for (const metric of REQUIRED_QUALITY_METRICS) {
        const missingRuns = runs.filter((run) => !Object.hasOwn(run.quality, metric)).length
        if (missingRuns > 0) gaps.push({ scenario: scenario.id, arm, metric, missingRuns })
      }
    }
  }
  return {
    complete: gaps.length === 0,
    requiredMetrics: [...REQUIRED_QUALITY_METRICS],
    gaps,
  }
}

function effect(toArm, fromArm, arms) {
  const to = arms[toArm]?.perDelivery?.median ?? null
  const from = arms[fromArm]?.perDelivery?.median ?? null
  const ratio = ratioOf(to, from)
  return {
    from: fromArm,
    to: toArm,
    medianRatio: roundOrNull(ratio),
    deltaPct: ratio === null ? null : round4((ratio - 1) * 100),
    improved: ratio !== null && ratio < 1 - EPSILON,
  }
}

function validateNoiseBand(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`noiseBand must be a finite number >= 0 (got ${describeValue(value)})`)
  }
}

/**
 * 分析记录并返回结构化结果。
 * @param {unknown} input 数组或 { runs: [...] }
 * @param {{ noiseBand?: number }} [options]
 */
export function analyze(input, options = {}) {
  const noiseBand = options.noiseBand ?? DEFAULT_NOISE_BAND
  validateNoiseBand(noiseBand)

  const rawRuns = extractRuns(input)
  if (rawRuns.length === 0) fail('input contains no runs')
  const records = rawRuns.map((raw, index) => normalizeRun(raw, index))

  const scenarioMap = new Map()
  for (const record of records) {
    let entry = scenarioMap.get(record.scenario)
    if (!entry) {
      entry = {
        id: record.scenario,
        label: record.scenarioLabel,
        known: record.scenarioKnown,
        runs: { A: [], A2: [], B: [] },
      }
      scenarioMap.set(record.scenario, entry)
    }
    entry.runs[record.arm].push(record)
  }

  const orderedScenarios = []
  for (const scenario of SCENARIOS) {
    const entry = scenarioMap.get(scenario.id)
    if (entry) orderedScenarios.push(entry)
  }
  for (const entry of scenarioMap.values()) {
    if (!entry.known) orderedScenarios.push(entry)
  }

  const scenarios = {}
  for (const entry of orderedScenarios) {
    const arms = {}
    for (const arm of ARMS) arms[arm] = buildCell(entry.runs[arm], true)
    const allRuns = [...entry.runs.A, ...entry.runs.A2, ...entry.runs.B].sort(
      (a, b) => a.index - b.index,
    )
    const comparisons = {}
    for (const baselineArm of BASELINE_ARMS) {
      comparisons[baselineArm] = compareCells(arms, allRuns, baselineArm, noiseBand)
    }
    scenarios[entry.id] = {
      label: entry.label,
      known: entry.known,
      runs: entry.runs.A.length + entry.runs.A2.length + entry.runs.B.length,
      arms,
      comparisons,
      qualityGate: evaluateQuality(entry),
    }
  }

  const overallRuns = {
    A: records.filter((run) => run.arm === 'A'),
    A2: records.filter((run) => run.arm === 'A2'),
    B: records.filter((run) => run.arm === 'B'),
  }
  const overallArms = {
    A: buildCell(overallRuns.A, false),
    A2: buildCell(overallRuns.A2, false),
    B: buildCell(overallRuns.B, false),
  }
  const overallComparisons = {}
  for (const baselineArm of BASELINE_ARMS) {
    const bMedian = overallArms.B?.perDelivery?.median ?? null
    const baselineMedian = overallArms[baselineArm]?.perDelivery?.median ?? null
    overallComparisons[baselineArm] =
      bMedian === null || baselineMedian === null
        ? emptyComparison(baselineArm)
        : makeComparison(bMedian, baselineMedian, null, baselineArm, noiseBand)
  }

  const attributionByScenario = {}
  for (const entry of orderedScenarios) {
    const arms = scenarios[entry.id].arms
    attributionByScenario[entry.id] = {
      promptEffect: effect('B', 'A2', arms),
      setupEffect: effect('A2', 'A', arms),
      totalVsA: effect('B', 'A', arms),
    }
  }

  const scenarioCoverage = {
    expected: SCENARIOS.map((scenario) => scenario.id),
    present: SCENARIOS.map((scenario) => scenario.id).filter((id) => scenarioMap.has(id)),
    missing: SCENARIOS.map((scenario) => scenario.id).filter((id) => !scenarioMap.has(id)),
  }

  const sampleGaps = []
  for (const scenario of SCENARIOS) {
    const entry = scenarioMap.get(scenario.id)
    if (!entry) continue
    for (const arm of ARMS) {
      const runs = entry.runs[arm]
      if (runs.length === 0) {
        sampleGaps.push({ scenario: scenario.id, arm, reason: 'missing-arm' })
        continue
      }
      if (runs.length < 3) {
        sampleGaps.push({ scenario: scenario.id, arm, reason: 'runs<3', n: runs.length })
      }
      const perDeliveryCount = runs.filter((run) => run.perDelivery !== null).length
      if (perDeliveryCount < 3) {
        sampleGaps.push({
          scenario: scenario.id,
          arm,
          reason: 'per-delivery<3',
          n: perDeliveryCount,
        })
      }
    }
  }

  const scenariosComplete = SCENARIOS.every((scenario) => {
    const entry = scenarioMap.get(scenario.id)
    return Boolean(entry) && ARMS.every((arm) => entry.runs[arm].length > 0)
  })
  const sampleSufficient = sampleGaps.length === 0 && scenarioCoverage.missing.length === 0

  const mainMetricImproved = Boolean(
    overallComparisons.A.improved && overallComparisons.A2.improved,
  )

  const scenarioRuleRows = []
  let nonInferiorScenarios = 0
  for (const scenario of SCENARIOS) {
    const result = scenarios[scenario.id]
    const vsA = result?.comparisons.A.withinNoiseBand === true
    const vsA2 = result?.comparisons.A2.withinNoiseBand === true
    const nonInferior = vsA && vsA2
    if (nonInferior) nonInferiorScenarios += 1
    scenarioRuleRows.push({ scenario: scenario.id, vsA, vsA2, nonInferior })
  }
  const scenarioRulePassed = nonInferiorScenarios >= 4

  const qualityCoverage = evaluateQualityCoverage(scenarioMap)
  const canonicalIds = new Set(SCENARIOS.map((scenario) => scenario.id))
  const canonicalQualityRegressions = []
  for (const entry of orderedScenarios) {
    if (!canonicalIds.has(entry.id)) continue
    canonicalQualityRegressions.push(...scenarios[entry.id].qualityGate.regressions)
  }
  const qualityNoRegression = SCENARIOS.every(
    (scenario) => scenarios[scenario.id]?.qualityGate.pass === true,
  )

  const zeroDeliveryBRuns = records.filter(
    (run) => run.arm === 'B' && run.acceptedDeliveries === 0,
  )
  const zeroDeliveriesOk = zeroDeliveryBRuns.length === 0

  const allPassed =
    scenariosComplete &&
    sampleSufficient &&
    mainMetricImproved &&
    scenarioRulePassed &&
    qualityNoRegression &&
    qualityCoverage.complete &&
    zeroDeliveriesOk

  const releaseStatus = allPassed ? 'stable-candidate' : 'experimental'
  const releaseReasons = []
  if (!allPassed) {
    for (const missing of scenarioCoverage.missing) {
      releaseReasons.push(`missing scenario: ${missing}`)
    }
    for (const gap of sampleGaps) {
      if (gap.reason === 'missing-arm') {
        releaseReasons.push(`missing arm: ${gap.scenario}/${gap.arm}`)
      } else if (gap.reason === 'runs<3') {
        releaseReasons.push(`sample<3: ${gap.scenario}/${gap.arm} runs=${gap.n}`)
      } else {
        releaseReasons.push(
          `sample<3 (accepted deliveries): ${gap.scenario}/${gap.arm} n=${gap.n}`,
        )
      }
    }
    if (!mainMetricImproved) {
      for (const baselineArm of BASELINE_ARMS) {
        const comparison = overallComparisons[baselineArm]
        if (!comparison.improved) {
          releaseReasons.push(
            `main metric not improved vs ${baselineArm}: B median=${comparison.bMedian}, ${baselineArm} median=${comparison.baselineMedian}`,
          )
        }
      }
    }
    if (!scenarioRulePassed) {
      releaseReasons.push(
        `scenario rule: ${nonInferiorScenarios}/5 non-inferior within noise band (need 4/5)`,
      )
    }
    if (!qualityNoRegression) {
      releaseReasons.push(`quality regression: ${canonicalQualityRegressions.length} case(s)`)
    }
    if (!qualityCoverage.complete) {
      releaseReasons.push(
        `quality coverage incomplete: ${qualityCoverage.gaps.length} gap(s)`,
      )
    }
    if (!zeroDeliveriesOk) {
      releaseReasons.push(
        `acceptedDeliveries=0 in B: ${zeroDeliveryBRuns.length} run(s)`,
      )
    }
  }

  const gates = {
    scenariosComplete,
    sampleSufficient,
    mainMetricImproved,
    scenarioRule: {
      passed: scenarioRulePassed,
      nonInferiorScenarios,
      required: 4,
      total: 5,
      rows: scenarioRuleRows,
    },
    qualityNoRegression,
    qualityCoverageComplete: qualityCoverage.complete,
    zeroDeliveries: zeroDeliveriesOk,
    allPassed,
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    releaseStatus,
    noiseBand,
    counts: {
      runs: records.length,
      scenarios: orderedScenarios.length,
      byArm: {
        A: overallRuns.A.length,
        A2: overallRuns.A2.length,
        B: overallRuns.B.length,
      },
    },
    gates,
    releaseReasons,
    releaseNotes: allPassed
      ? ['stable-candidate only: this tool never emits stable; a human owns the release decision.']
      : ['experimental: samples, scenarios, quality, or PLAN thresholds are not all satisfied.'],
    scenarioCoverage,
    scenarios,
    overall: {
      arms: overallArms,
      comparisons: overallComparisons,
    },
    attribution: {
      promptEffect: effect('B', 'A2', overallArms),
      setupEffect: effect('A2', 'A', overallArms),
      totalVsA: effect('B', 'A', overallArms),
      byScenario: attributionByScenario,
    },
    quality: {
      pass: qualityNoRegression && qualityCoverage.complete,
      regressions: canonicalQualityRegressions,
      coverageGaps: qualityCoverage.gaps,
    },
  }
}

export function parseCliArgs(argv) {
  let inputPath = null
  let outputPath = null
  let noiseBand = DEFAULT_NOISE_BAND

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--noise-band' || arg.startsWith('--noise-band=')) {
      const value = arg === '--noise-band' ? argv[++i] : arg.slice('--noise-band='.length)
      if (value === undefined || value.length === 0) fail('--noise-band requires a value')
      const parsed = Number(value)
      if (!Number.isFinite(parsed) || parsed < 0) {
        fail(`--noise-band must be a finite number >= 0 (got ${value})`)
      }
      noiseBand = parsed
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      const value = arg === '--output' ? argv[++i] : arg.slice('--output='.length)
      if (value === undefined || value.length === 0) fail('--output requires a path')
      outputPath = value
    } else if (arg === '--help' || arg === '-h') {
      fail(USAGE)
    } else if (arg.startsWith('--')) {
      fail(`unknown option ${arg}; ${USAGE}`)
    } else if (inputPath === null) {
      inputPath = arg
    } else {
      fail(`unexpected extra argument ${arg}; ${USAGE}`)
    }
  }

  if (inputPath === null) {
    fail(`missing <input.json>; ${USAGE}`)
  }
  return { inputPath, outputPath, noiseBand }
}

/** CLI 入口；返回进程退出码，便于测试。 */
export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const args = parseCliArgs(argv)
    let text
    try {
      text = await readFile(args.inputPath, 'utf8')
    } catch (error) {
      throw new AbMetricsError(`cannot read ${args.inputPath}: ${error.message}`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new AbMetricsError(`invalid JSON in ${args.inputPath}: ${error.message}`)
    }
    const result = analyze(parsed, { noiseBand: args.noiseBand })
    const json = JSON.stringify(result)
    stdout.write(`${json}\n`)
    if (args.outputPath !== null) {
      try {
        await writeFile(args.outputPath, `${json}\n`)
      } catch (error) {
        throw new AbMetricsError(`cannot write ${args.outputPath}: ${error.message}`)
      }
    }
    return 0
  } catch (error) {
    const message =
      error instanceof AbMetricsError
        ? error.message
        : `unexpected error: ${error?.message ?? String(error)}`
    stderr.write(`ab-metrics: ${message}\n`)
    return 1
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
