/**
 * Read-only P2 diagnostics (NEXT-REFACTOR-PLAN.md §8.7, §9 P2).
 *
 * This module only formats data other components already own:
 * - Host capability booleans from `src/host-capabilities.js`;
 * - Session workspace inspection from `src/session-workspace.js`;
 * - `delegation.diagnostics()` batch/task counters (no new database or event bus);
 * - worker sandbox and preset-compaction-overlay diagnostics;
 * - a user-configurable `handoffAtTokens` threshold evaluated against
 *   caller-provided signals.
 *
 * Rules:
 * - `handoffAtTokens` is a threshold, not a measurement. No token, currency,
 *   cache-hit, or cost metrics are collected or inferred here.
 * - Missing capability or data is reported as `'unknown'`, never guessed and
 *   never collapsed into a success.
 * - No prompt text, keys, or private content is copied into the output.
 * - Handoff is detection only: the plugin never writes `handoff.md`, never
 *   creates a root Session, and never switches roots.
 */

import { PRUNER_ID, PRUNER_NAME } from './preset-compaction-overlay.js'
import {
  WORKSPACE_UNKNOWN,
  describeSessionWorkspace,
} from './session-workspace.js'

/** User-editable handoff threshold in tokens (NEXT-REFACTOR-PLAN.md §5.1, §12). */
export const HANDOFF_AT_TOKENS_DEFAULT = 500000

/** Stable trigger order shared by evaluation and reporting. */
export const HANDOFF_TRIGGER_IDS = Object.freeze([
  'context_threshold',
  'repeated_compaction',
  'stage_switch',
  'budget_exhausted',
  'drift',
  'user_request',
])

export const UNKNOWN = 'unknown'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function numberOrUnknown(value) {
  return finiteNumber(value) ?? UNKNOWN
}

function boolOrUnknown(value) {
  return typeof value === 'boolean' ? value : UNKNOWN
}

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Normalize the configured threshold without silently accepting bad values. */
function normalizeThreshold(value) {
  if (value === undefined || value === null) {
    return { thresholdTokens: HANDOFF_AT_TOKENS_DEFAULT, thresholdSource: 'default' }
  }
  const numeric = finiteNumber(value)
  if (numeric !== undefined && numeric > 0) {
    return { thresholdTokens: numeric, thresholdSource: 'config' }
  }
  return { thresholdTokens: HANDOFF_AT_TOKENS_DEFAULT, thresholdSource: 'invalid_config' }
}

function budgetPair(budget, usedKey, limitKey) {
  const used = numberOrUnknown(budget?.[usedKey])
  const limit = numberOrUnknown(budget?.[limitKey])
  const exhausted = typeof used === 'number' && typeof limit === 'number'
    ? used >= limit
    : UNKNOWN
  return { used, limit, exhausted }
}

function normalizeBudget(budget) {
  if (!isRecord(budget)) {
    return {
      steps: budgetPair(undefined, 'stepsUsed', 'stepLimit'),
      time: budgetPair(undefined, 'elapsedMs', 'timeLimitMs'),
      toolCalls: budgetPair(undefined, 'toolCalls', 'toolCallLimit'),
      exhausted: UNKNOWN,
      provided: false,
    }
  }
  const steps = budgetPair(budget, 'stepsUsed', 'stepLimit')
  const time = budgetPair(budget, 'elapsedMs', 'timeLimitMs')
  const toolCalls = budgetPair(budget, 'toolCalls', 'toolCallLimit')
  const pairs = [steps, time, toolCalls]
  const exhausted = pairs.some(pair => pair.exhausted === true)
    ? true
    : pairs.every(pair => pair.exhausted === UNKNOWN)
      ? UNKNOWN
      : false
  return { steps, time, toolCalls, exhausted, provided: true }
}

function normalizeDrift(signal) {
  const declared = typeof signal?.drift === 'boolean' ? signal.drift : undefined
  const rawSignals = Array.isArray(signal?.driftSignals) ? signal.driftSignals : undefined
  const signals = rawSignals === undefined
    ? undefined
    : rawSignals
        .filter(item => typeof item === 'string' && item !== '')
        .map(item => (item.length > 120 ? `${item.slice(0, 120)}…` : item))
  if (declared !== undefined) {
    return { detected: declared, signals: signals ?? (declared ? ['reported'] : []) }
  }
  if (signals !== undefined) return { detected: signals.length > 0, signals }
  return { detected: UNKNOWN, signals: UNKNOWN }
}

/**
 * Evaluate the known handoff triggers from caller-provided signals.
 *
 * Every trigger is three-valued: `true` (fired), `false` (known not fired), or
 * `'unknown'` (no signal). The function is pure and never writes anything.
 *
 * @param {object} [signal]
 * @param {number} [signal.handoffAtTokens] Configured threshold.
 * @param {number} [signal.contextTokens] Reported context usage, if the Host
 *   exposes it. This is an input only; nothing here meters usage.
 * @param {number} [signal.compactions] Observed compaction count.
 * @param {string} [signal.stage] Current stage label.
 * @param {string} [signal.previousStage] Previous stage label.
 * @param {object} [signal.budget] `stepsUsed/stepLimit`, `elapsedMs/timeLimitMs`,
 *   `toolCalls/toolCallLimit`.
 * @param {boolean} [signal.drift] Explicit drift flag.
 * @param {string[]} [signal.driftSignals] Short drift labels (truncated).
 * @param {boolean} [signal.userRequested] User explicitly asked for handoff.
 * @returns {{thresholdTokens: number, thresholdSource: string,
 *   triggers: string[], unknown: string[], fired: boolean|string,
 *   active: Record<string, boolean|string>}}
 */
export function evaluateHandoffTriggers(signal = {}) {
  const safe = isRecord(signal) ? signal : {}
  const { thresholdTokens, thresholdSource } = normalizeThreshold(safe.handoffAtTokens)
  const contextTokens = finiteNumber(safe.contextTokens)
  const compactions = finiteNumber(safe.compactions)
  const stage = nonEmptyString(safe.stage)
  const previousStage = nonEmptyString(safe.previousStage)
  const budget = normalizeBudget(safe.budget)
  const drift = normalizeDrift(safe)
  const active = {
    context_threshold: contextTokens === undefined ? UNKNOWN : contextTokens >= thresholdTokens,
    repeated_compaction: compactions === undefined ? UNKNOWN : compactions >= 2,
    stage_switch: stage === undefined || previousStage === undefined ? UNKNOWN : stage !== previousStage,
    budget_exhausted: budget.exhausted,
    drift: drift.detected,
    user_request: typeof safe.userRequested === 'boolean' ? safe.userRequested : UNKNOWN,
  }
  const triggers = HANDOFF_TRIGGER_IDS.filter(id => active[id] === true)
  const unknown = HANDOFF_TRIGGER_IDS.filter(id => active[id] === UNKNOWN)
  const fired = triggers.length > 0 ? true : unknown.length > 0 ? UNKNOWN : false
  return { thresholdTokens, thresholdSource, triggers, unknown, fired, active }
}

/**
 * Build the handoff section of diagnostics.
 *
 * Unknown signals stay explicitly `'unknown'`; the threshold itself is always
 * reported so a user can see which value would trigger detection.
 */
export function buildHandoffDiagnostics({ handoffAtTokens, signal } = {}) {
  const safeSignal = isRecord(signal) ? signal : {}
  const evaluation = evaluateHandoffTriggers({ ...safeSignal, handoffAtTokens })
  const contextTokens = finiteNumber(safeSignal.contextTokens)
  const ratio = typeof contextTokens === 'number'
    ? Number((contextTokens / evaluation.thresholdTokens).toFixed(4))
    : UNKNOWN
  const budget = normalizeBudget(safeSignal.budget)
  const drift = normalizeDrift(safeSignal)
  return {
    thresholdTokens: evaluation.thresholdTokens,
    thresholdSource: evaluation.thresholdSource,
    context: {
      usedTokens: contextTokens ?? UNKNOWN,
      reached: contextTokens === undefined ? UNKNOWN : contextTokens >= evaluation.thresholdTokens,
      ratio,
    },
    compactions: numberOrUnknown(safeSignal.compactions),
    rounds: numberOrUnknown(safeSignal.rounds),
    stage: {
      current: nonEmptyString(safeSignal.stage) ?? UNKNOWN,
      previous: nonEmptyString(safeSignal.previousStage) ?? UNKNOWN,
    },
    budget,
    drift,
    userRequested: typeof safeSignal.userRequested === 'boolean' ? safeSignal.userRequested : UNKNOWN,
    triggers: {
      fired: evaluation.fired,
      list: evaluation.triggers,
      unknown: evaluation.unknown,
      active: evaluation.active,
    },
    precision: contextTokens === undefined
      ? 'context usage is unknown; handoff must use rounds/steps/stage/budget or an explicit user request'
      : 'context usage was reported by the caller; the plugin does not meter it',
    note: 'detection only: the plugin never writes handoff.md and never creates or switches a root Session',
  }
}

function sumNumbers(sources, read) {
  let total = 0
  for (const source of sources) {
    const value = finiteNumber(read(source))
    if (value === undefined) return UNKNOWN
    total += value
  }
  return total
}

function mergeNumberMaps(sources, read) {
  const merged = {}
  for (const source of sources) {
    const map = read(source)
    if (!isRecord(map)) return UNKNOWN
    for (const [key, value] of Object.entries(map)) {
      const numeric = finiteNumber(value)
      if (numeric === undefined) return UNKNOWN
      merged[key] = (finiteNumber(merged[key]) ?? 0) + numeric
    }
  }
  return merged
}

/**
 * Aggregate the existing `delegation.diagnostics()` counters across the
 * registered root agents. No new batch store or event bus is introduced; this
 * is a pass-through with sums, and missing data is `'unknown'`.
 */
export function buildBatchDiagnostics(sources) {
  const list = Array.isArray(sources) ? sources.filter(isRecord) : []
  if (list.length === 0) {
    return {
      available: false,
      status: 'not_installed',
      sources: 0,
      batches: UNKNOWN,
      openBatches: UNKNOWN,
      disposedBatches: UNKNOWN,
      tasks: UNKNOWN,
      worktrees: UNKNOWN,
      reviewers: UNKNOWN,
      note: 'no delegate_many/wait_children registration was observed on this Host',
    }
  }
  const task = key => sumNumbers(list, source => source.tasks?.[key])
  return {
    available: true,
    status: 'known',
    sources: list.length,
    batches: sumNumbers(list, source => source.batches),
    openBatches: sumNumbers(list, source => source.openBatches),
    disposedBatches: sumNumbers(list, source => source.disposedBatches),
    tasks: {
      total: task('total'),
      started: task('started'),
      rejected: task('rejected'),
      unscheduled: task('unscheduled'),
      pending: task('pending'),
      settled: task('settled'),
    },
    worktrees: mergeNumberMaps(list, source => source.worktrees),
    reviewers: mergeNumberMaps(list, source => source.reviewers),
  }
}

/**
 * Report the worker sandbox boundary from `worker-sandbox.diagnostics()`:
 * guard installation, pinned `workspace-write`, and the activation boundary
 * that blocks external CLI delegation for workers.
 */
export function buildSandboxDiagnostics(report) {
  if (!isRecord(report)) {
    return {
      status: UNKNOWN,
      guard: UNKNOWN,
      mode: UNKNOWN,
      workerModePinned: UNKNOWN,
      policy: UNKNOWN,
      attempted: UNKNOWN,
      skippedRoot: UNKNOWN,
      enforced: UNKNOWN,
      failed: UNKNOWN,
      activationBoundary: UNKNOWN,
      externalCli: { blocked: UNKNOWN, basis: UNKNOWN },
      agents: UNKNOWN,
      note: 'the worker sandbox did not report diagnostics',
    }
  }
  const installed = report.installed === true
  const mode = nonEmptyString(report.mode) ?? UNKNOWN
  const boundary = nonEmptyString(report.activationBoundary) ?? UNKNOWN
  const blocked = boundary === 'installed' ? true : boundary === 'disabled' ? false : UNKNOWN
  return {
    status: installed ? 'installed' : 'not_installed',
    guard: installed ? 'installed' : report.enabled === false ? 'disabled' : 'missing',
    mode,
    workerModePinned: mode === UNKNOWN ? UNKNOWN : mode === 'workspace-write',
    policy: nonEmptyString(report.policy) ?? UNKNOWN,
    attempted: numberOrUnknown(report.attempted),
    skippedRoot: numberOrUnknown(report.skippedRoot),
    enforced: numberOrUnknown(report.enforced),
    failed: numberOrUnknown(report.failed),
    activationBoundary: boundary,
    externalCli: {
      blocked,
      basis: boundary === 'installed' ? 'activationBoundary' : boundary,
    },
    agents: Array.isArray(report.agents)
      ? report.agents.map(agent => ({
          id: nonEmptyString(agent?.id) ?? UNKNOWN,
          status: nonEmptyString(agent?.status) ?? UNKNOWN,
          guard: nonEmptyString(agent?.guard) ?? UNKNOWN,
        }))
      : UNKNOWN,
    note: 'workers are pinned to workspace-write; root/local agents are outside this boundary by design',
  }
}

/**
 * Report the preset-compaction overlay by exact target. Only the nested
 * `tool-result-pruner` row is neutralized; every other Host compaction,
 * truncation, or output limit stays `'unknown'` and is never claimed absent.
 */
export function buildPrunerDiagnostics(overlay) {
  const target = { id: PRUNER_ID, name: PRUNER_NAME }
  if (!isRecord(overlay)) {
    return {
      status: UNKNOWN,
      installed: UNKNOWN,
      target,
      disabledRows: UNKNOWN,
      presets: UNKNOWN,
      store: UNKNOWN,
      overlayReady: UNKNOWN,
      failures: UNKNOWN,
      lastError: UNKNOWN,
      exactClosure: UNKNOWN,
      otherCompaction: UNKNOWN,
      note: `exact target only: ${PRUNER_ID} (${PRUNER_NAME}); other Host compaction is unknown`,
    }
  }
  const installed = overlay.installed === true
  const disabledRows = numberOrUnknown(overlay.disabledRows)
  const storePatched = numberOrUnknown(overlay.storePatched)
  return {
    status: installed ? (overlay.healthy === false ? 'installed_degraded' : 'installed') : 'not_installed',
    installed,
    target,
    disabledRows,
    presets: Array.isArray(overlay.presets) ? overlay.presets.filter(item => typeof item === 'string') : UNKNOWN,
    store: {
      active: numberOrUnknown(overlay.storeActive),
      patched: storePatched,
      pending: numberOrUnknown(overlay.storePending),
      available: boolOrUnknown(overlay.storeAvailable),
    },
    overlayReady: boolOrUnknown(overlay.overlayReady),
    failures: numberOrUnknown(overlay.failures),
    lastError: overlay.lastError === undefined || overlay.lastError === null
      ? (overlay.error === undefined || overlay.error === null ? null : String(overlay.error))
      : String(overlay.lastError),
    exactClosure: installed
      ? (disabledRows === UNKNOWN && storePatched === UNKNOWN
          ? UNKNOWN
          : disabledRows > 0 || storePatched > 0)
      : UNKNOWN,
    otherCompaction: UNKNOWN,
    note: `exact target only: ${PRUNER_ID} (${PRUNER_NAME}); other Host compaction/truncation is unknown and not claimed absent`,
  }
}

/**
 * Describe the Session workspace of every registered root agent. Relative or
 * missing workspaces are `WORKSPACE_UNKNOWN`; the Host process cwd is never a
 * fallback.
 */
export function buildCwdDiagnostics(agents, options = {}) {
  const list = Array.isArray(agents) ? agents : []
  const entries = list.map((entry) => {
    const record = isRecord(entry) ? entry : {}
    const agent = record.agent ?? record
    const agentId = nonEmptyString(record.agentId)
      ?? (typeof agent?.id === 'string' && agent.id !== '' ? agent.id : UNKNOWN)
    return {
      agentId,
      ...describeSessionWorkspace(agent, record.agentCtx),
    }
  })
  return {
    hostCwdFallback: false,
    projectionCapability: boolOrUnknown(options.projectionCapability),
    agents: entries,
    unknown: entries.filter(entry => entry.code === WORKSPACE_UNKNOWN).length,
    note: 'relative paths resolve from each Session workspace; the Host process cwd is never used',
  }
}

function buildToolRegistration(modelTools) {
  const source = isRecord(modelTools) ? modelTools : {}
  return {
    source: 'modelTools',
    enabled: boolOrUnknown(source.enabled),
    added: numberOrUnknown(source.added ?? source.modelToolsAdded),
    attempted: numberOrUnknown(source.attempted),
    failed: numberOrUnknown(source.failed),
    duplicates: numberOrUnknown(source.duplicates),
    skippedWorkers: numberOrUnknown(source.skippedWorkers),
    agents: Array.isArray(source.agents) ? source.agents.length : UNKNOWN,
  }
}

/**
 * Compose the P2 sections for the existing diagnostics handler. This adds no
 * model tool and no runtime store; it is a bounded, read-only projection.
 *
 * @param {object} [input]
 * @param {object} [input.capabilities] Report from `detectHostCapabilities`.
 * @param {Array} [input.agents] Registered root agents `{agentId, agent}`.
 * @param {Array} [input.delegation] `delegation.diagnostics()` results.
 * @param {object} [input.sandbox] `worker-sandbox.diagnostics()` result.
 * @param {object} [input.pruner] Preset overlay report.
 * @param {number} [input.handoffAtTokens] Configured threshold.
 * @param {object} [input.handoffSignal] Optional caller-provided handoff signals.
 * @param {object} [input.modelTools] Existing modelTools counters (reused).
 */
export function buildP2Diagnostics({
  capabilities,
  agents,
  delegation,
  sandbox,
  pruner,
  handoffAtTokens,
  handoffSignal,
  modelTools,
} = {}) {
  const capabilityReport = isRecord(capabilities) ? capabilities : {}
  const capabilityMap = isRecord(capabilityReport.capabilities) ? capabilityReport.capabilities : {}
  return {
    cwd: buildCwdDiagnostics(agents, {
      projectionCapability: capabilityMap['workingDirectory.get'],
    }),
    batch: buildBatchDiagnostics(delegation),
    sandbox: buildSandboxDiagnostics(sandbox),
    pruner: buildPrunerDiagnostics(pruner),
    handoff: buildHandoffDiagnostics({ handoffAtTokens, signal: handoffSignal }),
    toolRegistration: buildToolRegistration(modelTools),
    capabilities: {
      'workingDirectory.get': boolOrUnknown(capabilityMap['workingDirectory.get']),
      'sandboxPolicy.resolve': boolOrUnknown(capabilityMap['sandboxPolicy.resolve']),
    },
  }
}
