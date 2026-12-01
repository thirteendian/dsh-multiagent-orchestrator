/**
 * Pure data helpers for the setup & diagnostics page.
 *
 * Everything in this module is React-free and DOM-free on purpose: the page
 * stays readable when the Host reports partial data, and the same normalizers
 * can be exercised from Node without a browser. The Host response shapes are
 * intentionally read tolerantly (several plausible field names) because the
 * narrow HTTP contract is owned by the Host; the page must never turn an
 * unknown shape into a fabricated success.
 */
import { TOKEN_BUCKET_KEYS, USAGE_STATUS, normalizeTokenUsage } from '../usage.js'

export const APPLIED_STATUSES = new Set(['applied', 'ok', 'success', 'noop', 'no-op', 'unchanged'])
export const BOUND_STATUSES = new Set(['bound', 'ok', 'success'])
export const SNAPSHOT_STATUSES = new Set(['recorded', 'saved', 'ok', 'success'])

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function pick(record, keys) {
  if (!isRecord(record)) return undefined
  for (const key of keys) {
    if (Object.hasOwn(record, key) && record[key] !== undefined) return record[key]
  }
  return undefined
}

export function pickString(record, keys) {
  const value = pick(record, keys)
  return typeof value === 'string' ? value : undefined
}

export function pickNumber(record, keys) {
  const value = pick(record, keys)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function pickBoolean(record, keys) {
  const value = pick(record, keys)
  return typeof value === 'boolean' ? value : undefined
}

export function firstRecord(value) {
  return isRecord(value) ? value : null
}

export function describeError(error) {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const message = pickString(error, ['message', 'reason', 'detail'])
    if (message) return message
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

export function textList(value) {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') {
    const text = value.trim()
    return text === '' ? [] : [text]
  }
  if (Array.isArray(value)) return value.flatMap((item) => textList(item))
  if (isRecord(value)) {
    const label = pickString(value, ['label', 'title', 'message', 'reason', 'detail', 'key', 'field', 'name'])
    if (label) return [label]
    try {
      return [JSON.stringify(value)]
    } catch {
      return []
    }
  }
  return [String(value)]
}

export function formatCount(value) {
  return isCount(value) ? new Intl.NumberFormat('en-US').format(value) : '—'
}

export function formatValue(value) {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/* ------------------------------------------------------------------ routes */

export const ROUTE_KEYS = Object.freeze(['provider', 'model', 'reasoningEffort'])

export function emptyRoute() {
  return { provider: '', model: '', reasoningEffort: '' }
}

export function normalizeRoute(value) {
  if (!isRecord(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider : ''
  const model = typeof value.model === 'string' ? value.model : ''
  const reasoningEffort =
    typeof value.reasoningEffort === 'string'
      ? value.reasoningEffort
      : typeof value.effort === 'string'
        ? value.effort
        : ''
  if (provider === '' && model === '' && reasoningEffort === '') return null
  return { provider, model, reasoningEffort }
}

export function routeFrom(record, keys) {
  for (const key of keys) {
    const value = isRecord(record) ? record[key] : undefined
    const route = normalizeRoute(value)
    if (route) return route
  }
  return null
}

export function selectionRoute(value) {
  const direct = normalizeRoute(value)
  if (direct) return direct
  if (!isRecord(value)) return null
  return routeFrom(value, ['currentSelection', 'selection', 'route', 'modelSelection'])
}

export function isRouteComplete(route) {
  return isRecord(route) && typeof route.provider === 'string' && route.provider.trim() !== ''
    && typeof route.model === 'string' && route.model.trim() !== ''
}

function hasRouteTarget(route) {
  return route?.provider?.trim?.() || route?.model?.trim?.()
}

export function cleanRoute(route) {
  const normalized = normalizeRoute(route) ?? emptyRoute()
  const cleaned = {
    provider: normalized.provider.trim(),
    model: normalized.model.trim(),
  }
  const effort = normalized.reasoningEffort.trim()
  if (effort !== '') cleaned.reasoningEffort = effort
  return cleaned
}

export function routeKey(route) {
  const cleaned = cleanRoute(route)
  return `${cleaned.provider}\u0000${cleaned.model}\u0000${cleaned.reasoningEffort ?? ''}`
}

export function routeLabel(route) {
  if (!isRecord(route)) return '未设置'
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  const effort = typeof route.reasoningEffort === 'string' ? route.reasoningEffort.trim() : ''
  const base = provider !== '' && model !== '' ? `${provider} / ${model}` : model || provider || '未设置'
  return effort === '' ? base : `${base} · ${effort}`
}

export function workerRoutesFrom(record, keys) {
  for (const key of keys) {
    const value = isRecord(record) ? record[key] : undefined
    if (Array.isArray(value)) {
      return value.map((item) => normalizeRoute(item)).filter((item) => item !== null)
    }
  }
  return null
}

/**
 * Host readback groups settings by namespace (`root` / `subagent` / `worker`),
 * each entry possibly wrapping the effective value in `{ value }`. Older
 * flat shapes put the routes directly on `settings`; both are accepted.
 */
function settingSlices(settings) {
  if (!isRecord(settings)) return { root: null, sub: null, worker: null }
  const slice = (keys) => {
    const entry = firstRecord(pick(settings, keys))
    if (!entry) return null
    return firstRecord(pick(entry, ['value'])) ?? entry
  }
  return {
    root: slice(['root', 'agent']),
    sub: slice(['subagent', 'sub']),
    worker: slice(['worker']),
  }
}

function workerRoutesFromSub(sub) {
  return workerRoutesFrom(sub, ['allowedModels', 'workerRoutes', 'workers'])
}

function workerEffortFrom(...records) {
  for (const record of records) {
    const value = pickString(record, ['defaultWorkerReasoningEffort', 'reasoningEffort', 'effort'])
    if (value !== undefined) return value
  }
  return ''
}

export function validateForm({ coordinatorRoute, workerRoutes, routeLockEnabled }) {
  const errors = []
  if (!isRouteComplete(coordinatorRoute)) errors.push('协调者路由需要填写 provider 与 model。')
  const workers = Array.isArray(workerRoutes) ? workerRoutes : []
  if (routeLockEnabled !== false && !workers.some(hasRouteTarget)) errors.push('至少需要一个 worker 路由。')
  workers.forEach((route, index) => {
    if (hasRouteTarget(route) && !isRouteComplete(route)) errors.push(`Worker 路由 ${index + 1} 需要填写 provider 与 model。`)
  })
  return errors
}

/* ------------------------------------------------------------------ usage */

function notRun(reason) {
  return { status: USAGE_STATUS.NOT_RUN, buckets: null, total: null, reason }
}

function sumBuckets(buckets) {
  let total = 0
  for (const key of TOKEN_BUCKET_KEYS) {
    total += buckets[key]
    if (!Number.isSafeInteger(total)) return null
  }
  return total
}

export function readBuckets(value) {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) return null
  if (value.status === USAGE_STATUS.NOT_RUN || value.status === 'not_run') {
    return notRun(typeof value.reason === 'string' ? value.reason : 'Host 报告该范围为 not_run')
  }
  if (isRecord(value.buckets)) {
    const buckets = {}
    for (const key of TOKEN_BUCKET_KEYS) {
      const count = value.buckets[key]
      if (!isCount(count)) return notRun(`token buckets.${key} 缺失或不是非负安全整数`)
      buckets[key] = count
    }
    const total = isCount(value.total) ? value.total : sumBuckets(buckets)
    return total === null ? notRun('四类 token 合计超出安全整数') : { status: USAGE_STATUS.OK, buckets, total, reason: null }
  }
  if (isRecord(value.tokenUsage)) return readBuckets(value.tokenUsage)
  const normalized = normalizeTokenUsage(value)
  if (normalized.status === USAGE_STATUS.OK) {
    return { status: USAGE_STATUS.OK, buckets: normalized.buckets, total: normalized.total, reason: null }
  }
  return notRun(normalized.reason ?? 'tokenUsage 投影不可用')
}

function readCount(record, keys) {
  const value = pick(record, keys)
  return isCount(value) ? value : null
}

export function normalizeUsage(raw) {
  if (!isRecord(raw)) return null
  const totals = firstRecord(pick(raw, ['totals'])) ?? raw
  const part = (key) => readBuckets(pick(raw, [key])) ?? readBuckets(pick(totals, [key]))
  const root = part('root')
  const workers = part('workers')
  const system = part('system')
  if (root === null && workers === null && system === null) return null
  const counts = firstRecord(pick(raw, ['counts'])) ?? firstRecord(pick(totals, ['counts'])) ?? {}
  const count = (keys) => readCount(counts, keys) ?? readCount(raw, keys)
  return {
    root,
    workers,
    system,
    scenario: pickString(raw, ['scenario', 'scenarioId', 'group']) ?? null,
    wave: pickString(raw, ['wave', 'waveId']) ?? null,
    capturedAt: pickString(raw, ['capturedAt', 'updatedAt', 'at']) ?? null,
    status: pickString(raw, ['status', 'state']) ?? null,
    counts: {
      rootRequests: count(['rootRequests', 'requests', 'requestCount']),
      acceptedDeliveries: count(['acceptedDeliveries', 'deliveries']),
      redispatches: count(['redispatches', 'redispatch']),
      workerFailures: count(['workerFailures', 'failures']),
      rawToolReads: count(['rawToolReads', 'toolReads']),
    },
  }
}

/* ------------------------------------------------------------ diagnostics */

const CHECK_LABELS = Object.freeze({
  routeLock: '路由锁',
  routeLockState: '路由锁状态',
  modelCatalog: '模型目录',
  agentOptions: 'Agent 选项',
  sharedProjection: '共享投影',
  projectionVersion: '投影版本',
  stateVersion: '状态版本',
  oldRouteLock: '旧路由锁冲突',
  settingsDescriptor: '设置描述符',
  settings: '全局设置',
  bind: 'Session 绑定',
  bindSupport: 'Session 绑定',
  snapshot: '快照记录',
  snapshotSupport: '快照记录',
  capabilities: 'Host 能力',
  version: 'Host 版本',
})

function checkState(item) {
  if (typeof item === 'boolean') return item ? 'ok' : 'fail'
  if (typeof item === 'string') return 'info'
  if (!isRecord(item)) return 'unknown'
  const status = pickString(item, ['status', 'state'])
  if (status) {
    if (['ok', 'pass', 'passed', 'success', 'ready', 'enabled'].includes(status)) return 'ok'
    if (['fail', 'failed', 'error', 'blocked', 'missing', 'disabled'].includes(status)) return 'fail'
    return 'info'
  }
  const ok = pickBoolean(item, ['ok', 'pass', 'supported', 'available', 'enabled'])
  if (typeof ok === 'boolean') return ok ? 'ok' : 'fail'
  return 'unknown'
}

function checkDetail(item) {
  if (typeof item === 'string') return item
  if (!isRecord(item)) return ''
  const detail = pickString(item, ['detail', 'message', 'reason', 'description', 'note'])
  if (detail) return detail
  const value = pick(item, ['value'])
  if (value !== undefined && value !== null && typeof value !== 'object') return String(value)
  return ''
}

export function normalizeChecks(value) {
  if (value === undefined || value === null) return []
  if (isRecord(value) && Array.isArray(value.checks)) return normalizeChecks(value.checks)
  if (isRecord(value) && isRecord(value.capabilities)) return normalizeChecks(value.capabilities)
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const label = isRecord(item)
        ? pickString(item, ['label', 'title', 'name', 'id', 'key']) ?? `检查 ${index + 1}`
        : `检查 ${index + 1}`
      return { label: CHECK_LABELS[label] ?? label, state: checkState(item), detail: checkDetail(item) }
    })
  }
  return isRecord(value)
    ? Object.entries(value).map(([key, item]) => ({
        label: CHECK_LABELS[key] ?? key,
        state: checkState(item),
        detail: checkDetail(item),
      }))
    : []
}

function routeLockState(value) {
  if (typeof value === 'boolean') return value ? 'enabled' : 'disabled'
  if (typeof value === 'string') return value
  if (isRecord(value)) return pickString(value, ['state', 'status', 'value', 'mode']) ?? null
  return null
}

function normalizeSnapshotRow(item, index) {
  if (!isRecord(item)) return null
  const counts = firstRecord(pick(item, ['counts', 'measurements']))
  const totals = firstRecord(pick(item, ['totals']))
  const usage = readBuckets(pick(totals, ['root']))
    ?? readBuckets(pick(item, ['root']))
    ?? readBuckets(item)
  return {
    id: pickString(item, ['id', 'snapshotId', 'key']) ?? `snapshot-${index + 1}`,
    arm: pickString(item, ['arm', 'group', 'groupArm']) ?? null,
    fixture: pickString(item, ['fixture', 'fixtureId', 'fixtureName']) ?? null,
    scenario: pickString(item, ['scenario', 'scenarioId', 'group']) ?? null,
    replicate: pickNumber(item, ['replicate', 'replicateIndex', 'run', 'round']) ?? null,
    wave: pickString(item, ['wave', 'waveId']) ?? null,
    phase: pickString(item, ['phase', 'stage', 'kind']) ?? null,
    status: pickString(item, ['status', 'state']) ?? null,
    capturedAt: pickString(item, ['capturedAt', 'createdAt', 'at', 'time']) ?? null,
    acceptedDeliveries:
      pickNumber(item, ['acceptedDeliveries']) ?? pickNumber(counts, ['acceptedDeliveries']) ?? null,
    total: usage !== null && usage.status === USAGE_STATUS.OK ? usage.total : null,
  }
}

export function extractSnapshots(raw) {
  const value = pick(raw, ['snapshots', 'scenarioSnapshots', 'measurements'])
  if (!Array.isArray(value)) return []
  return value.map((item, index) => normalizeSnapshotRow(item, index)).filter((item) => item !== null)
}

export function extractDiagnostics(raw) {
  const root = isRecord(raw) ? raw : {}
  const readback = firstRecord(pick(root, ['readback', 'verification']))
  const settings =
    firstRecord(pick(root, ['settings', 'setup', 'config']))
    ?? firstRecord(pick(readback, ['settings', 'setup', 'config']))
  const actual = firstRecord(pick(root, ['actualRoutes', 'routes', 'actual', 'routeState']))
  const slices = settingSlices(settings)
  const routeRoot = slices.root ?? settings
  const rootEntry = firstRecord(pick(settings, ['root', 'agent']))

  const coordinatorRoute =
    routeFrom(routeRoot, ['coordinatorRoute', 'coordinator', 'rootRoute'])
    ?? normalizeRoute(slices.root)
    ?? routeFrom(readback, ['coordinatorRoute', 'coordinator', 'rootRoute'])
  const workerRoutes =
    workerRoutesFromSub(slices.sub)
    ?? workerRoutesFrom(settings, ['workerRoutes', 'workers'])
    ?? []

  const actualCoordinator =
    routeFrom(actual, ['root', 'coordinator', 'rootRoute'])
    ?? routeFrom(readback, ['currentSelection', 'selection', 'agentDefaultModel'])
  const actualWorkers = workerRoutesFrom(actual, ['workers', 'workerRoutes']) ?? []
  const actualRouteLock = routeLockState(pick(actual, ['routeLock', 'routeLockState', 'lock']))

  return {
    raw: root,
    settings,
    readback,
    actual,
    coordinatorRoute,
    workerRoutes,
    defaultWorkerReasoningEffort:
      workerEffortFrom(slices.worker)
      || pickString(settings, ['defaultWorkerReasoningEffort'])
      || pickString(readback, ['defaultWorkerReasoningEffort'])
      || '',
    routeLockEnabled:
      pickBoolean(slices.sub, ['enabled', 'routeLockEnabled', 'routeLock'])
      ?? pickBoolean(settings, ['routeLockEnabled', 'routeLock'])
      ?? null,
    actualCoordinator,
    actualWorkers,
    actualRouteLock,
    settingsRevision:
      pickNumber(rootEntry, ['revision', 'rev'])
      ?? pickNumber(slices.root, ['revision', 'rev'])
      ?? pickNumber(settings, ['revision', 'rev'])
      ?? null,
    settingsSource:
      pickString(rootEntry, ['source', 'layer', 'owner'])
      ?? pickString(slices.root, ['source', 'layer', 'owner'])
      ?? pickString(settings, ['source', 'layer', 'owner'])
      ?? null,
    usage: normalizeUsage(pick(root, ['usage', 'tokens', 'tokenUsage', 'measurement'])),
    checks: normalizeChecks(pick(root, ['capabilities', 'checks', 'diagnostics', 'host'])),
    hostVersion: pickString(root, ['hostVersion', 'dshVersion', 'version']) ?? pickString(settings, ['hostVersion', 'version']) ?? null,
    projectionVersion: pickString(root, ['projectionVersion', 'stateVersion']) ?? pickString(settings, ['projectionVersion', 'stateVersion']) ?? null,
    updatedAt: pickString(root, ['updatedAt', 'readbackAt', 'capturedAt', 'at']) ?? null,
    scenario: pickString(root, ['scenario', 'scenarioId']) ?? null,
    wave: pickString(root, ['wave', 'waveId']) ?? null,
    notice: pickString(root, ['notice', 'message']) ?? null,
    snapshots: extractSnapshots(root),
  }
}

export function formFromDiagnostics(diagnostics) {
  if (!diagnostics) {
    return { coordinatorRoute: emptyRoute(), workerRoutes: [emptyRoute()], defaultWorkerReasoningEffort: '', routeLockEnabled: true }
  }
  const workers = Array.isArray(diagnostics.workerRoutes) && diagnostics.workerRoutes.length > 0
    ? diagnostics.workerRoutes.map((route) => ({ ...normalizeRoute(route) }))
    : [emptyRoute()]
  return {
    coordinatorRoute: diagnostics.coordinatorRoute ? { ...normalizeRoute(diagnostics.coordinatorRoute) } : emptyRoute(),
    workerRoutes: workers,
    defaultWorkerReasoningEffort: typeof diagnostics.defaultWorkerReasoningEffort === 'string'
      ? diagnostics.defaultWorkerReasoningEffort
      : '',
    routeLockEnabled: diagnostics.routeLockEnabled !== false,
  }
}

/* ---------------------------------------------------------------- preview */

function normalizeChange(item, index) {
  if (typeof item === 'string') return { key: `item-${index}`, label: item, before: undefined, after: undefined, detail: '' }
  if (!isRecord(item)) return { key: `item-${index}`, label: `变更 ${index + 1}`, before: item, after: item, detail: '' }
  const key = String(pick(item, ['key', 'field', 'id', 'name']) ?? `item-${index}`)
  return {
    key,
    label: pickString(item, ['label', 'title', 'field', 'key', 'name']) ?? key,
    before: pick(item, ['before', 'from', 'old', 'current']),
    after: pick(item, ['after', 'to', 'new', 'target']),
    detail: pickString(item, ['detail', 'description', 'note']) ?? '',
  }
}

export function normalizePreview(raw) {
  if (!isRecord(raw)) {
    return {
      status: 'error', error: 'Host 未返回预览结果', rows: [], warnings: [], blockers: [], impact: [],
      planHash: null, changed: null, canApply: false, sessionNotice: null, raw: null,
    }
  }
  const planHash = pickString(raw, ['planHash', 'plan_hash']) ?? null
  const changes = pick(raw, ['changes', 'diff', 'operations', 'steps', 'fields', 'edits'])
  let rows = []
  if (Array.isArray(changes)) {
    rows = changes.map((item, index) => normalizeChange(item, index))
  } else if (isRecord(changes)) {
    rows = Object.entries(changes).map(([key, value], index) => (
      isRecord(value) && ('before' in value || 'after' in value)
        ? normalizeChange({ key, ...value }, index)
        : normalizeChange({ key, before: value, after: value }, index)
    ))
  }
  if (rows.length === 0 && (raw.before !== undefined || raw.after !== undefined)) {
    rows = [normalizeChange({ key: 'settings', label: '全局设置', before: raw.before, after: raw.after }, 0)]
  }
  const blockers = textList(pick(raw, ['blockers', 'blocking', 'errors', 'problems']))
  const warnings = textList(pick(raw, ['warnings', 'warn']))
  const canApply = pickBoolean(raw, ['canApply', 'applyable']) ?? (planHash !== null && blockers.length === 0)
  const notices = Array.isArray(raw.notices) ? raw.notices : []
  return {
    status: 'ready',
    error: null,
    planHash,
    rows,
    warnings,
    blockers,
    impact: textList(pick(raw, ['impact', 'effects', 'notes'])),
    changed:
      pickBoolean(raw, ['changed', 'hasChanges', 'willChange'])
      ?? (pickBoolean(raw, ['noOp', 'no_op']) === true ? false : null),
    canApply,
    sessionNotice: pickString(raw, ['sessionNotice', 'note'])
      ?? notices.find((item) => typeof item === 'string' && /协调者 Session/.test(item))
      ?? null,
    raw,
  }
}

export function sessionImpactNotice(preview) {
  const flag = isRecord(preview) && isRecord(preview.raw) ? preview.raw.requiresNewCoordinatorSession : undefined
  if (flag === true) return '应用后需新开协调者 Session；旧 Session 不改写。'
  if (flag === false) return '之后的新 worker / 新对话生效；旧 Session 不追溯。'
  if (isRecord(preview) && typeof preview.sessionNotice === 'string' && preview.sessionNotice !== '') {
    return preview.sessionNotice
  }
  return '之后的新对话默认生效；旧 Session 不追溯。'
}

/* --------------------------------------------------------------- readback */

export function normalizeReadback(raw) {
  const present = isRecord(raw)
  const root = isRecord(raw) ? raw : {}
  const settings = firstRecord(pick(root, ['settings', 'setup', 'config'])) ?? root
  const slices = settingSlices(settings)
  const rootEntry = firstRecord(pick(settings, ['root', 'agent']))
  const verification = firstRecord(pick(root, ['readback', 'verification'])) ?? root
  const currentSelection =
    selectionRoute(pick(verification, ['currentSelection', 'selection', 'agentDefaultModel']))
    ?? selectionRoute(pick(root, ['currentSelection', 'selection', 'agentDefaultModel']))
  return {
    raw: root,
    present,
    settings,
    coordinatorRoute:
      routeFrom(slices.root, ['coordinatorRoute', 'coordinator', 'rootRoute'])
      ?? normalizeRoute(slices.root)
      ?? routeFrom(settings, ['coordinatorRoute', 'coordinator', 'rootRoute'])
      ?? null,
    workerRoutes:
      workerRoutesFromSub(slices.sub)
      ?? workerRoutesFrom(settings, ['workerRoutes', 'workers'])
      ?? [],
    defaultWorkerReasoningEffort:
      workerEffortFrom(slices.worker)
      || pickString(settings, ['defaultWorkerReasoningEffort'])
      || '',
    routeLockEnabled:
      pickBoolean(slices.sub, ['enabled', 'routeLockEnabled', 'routeLock'])
      ?? pickBoolean(settings, ['routeLockEnabled', 'routeLock'])
      ?? null,
    currentSelection,
    matched: present
      ? pickBoolean(root, ['matched', 'matches', 'settingsMatch', 'verified']) ?? null
      : null,
    revision:
      pickNumber(rootEntry, ['revision', 'rev'])
      ?? pickNumber(slices.root, ['revision', 'rev'])
      ?? pickNumber(settings, ['revision', 'rev'])
      ?? null,
    source:
      pickString(rootEntry, ['source', 'layer', 'owner'])
      ?? pickString(slices.root, ['source', 'layer', 'owner'])
      ?? pickString(settings, ['source', 'layer', 'owner'])
      ?? null,
    checkedAt: pickString(root, ['checkedAt', 'readbackAt', 'updatedAt', 'at']) ?? null,
    error: null,
  }
}

/* ------------------------------------------------------------------ apply */

export function normalizeApply(raw) {
  const root = isRecord(raw) ? raw : {}
  const status = pickString(root, ['status', 'state', 'result']) ?? null
  const errorValue = pick(root, ['error', 'failure'])
  return {
    raw: root,
    status,
    confirmed: (status !== null && APPLIED_STATUSES.has(status)) || pickBoolean(root, ['applied', 'committed']) === true,
    applied: textList(pick(root, ['applied', 'writes', 'changes'])),
    readback: normalizeReadback(pick(root, ['readback', 'verification']) ?? null),
    rollback: normalizeRollback(pick(root, ['rollback', 'restore', 'recovery'])),
    gaps: textList(pick(root, ['gaps', 'restoreGap', 'warnings'])),
    error: errorValue === undefined ? null : describeError(errorValue),
  }
}

function normalizeRollback(value) {
  if (!isRecord(value)) return null
  return {
    status: pickString(value, ['status', 'state']) ?? null,
    restored: textList(pick(value, ['restored', 'items', 'steps'])),
    gaps: textList(pick(value, ['gaps', 'missing', 'warnings'])),
    error: pick(value, ['error', 'failure']) === undefined ? null : describeError(pick(value, ['error', 'failure'])),
  }
}

/* ------------------------------------------------------------------- bind */

export function normalizeBind(raw) {
  const root = isRecord(raw) ? raw : {}
  const status = pickString(root, ['status', 'state', 'result']) ?? null
  return {
    raw: root,
    status,
    sessionId: pickString(root, ['sessionId', 'session_id']) ?? null,
    bound:
      pickBoolean(root, ['bound', 'ready']) === true
      || (status !== null && BOUND_STATUSES.has(status))
      || (status === null && pickBoolean(root, ['ok']) === true),
    selection: selectionRoute(pick(root, ['currentSelection', 'selection', 'current', 'coordinatorRoute'])),
    verified: pickBoolean(root, ['verified', 'matches', 'modelVerified']) ?? null,
    message: pickString(root, ['message', 'notice']) ?? null,
  }
}

/* --------------------------------------------------------------- snapshot */

export function normalizeSnapshot(raw) {
  const root = isRecord(raw) ? raw : {}
  const status = pickString(root, ['status', 'state', 'result']) ?? null
  return {
    raw: root,
    status,
    recorded: (status !== null && SNAPSHOT_STATUSES.has(status)) || pickBoolean(root, ['recorded', 'saved']) === true,
    snapshot: firstRecord(pick(root, ['snapshot', 'record'])) ?? null,
    message: pickString(root, ['message', 'notice']) ?? null,
  }
}

/* --------------------------------------------------------------- payloads */

export function buildPreviewPayload({
  coordinatorRoute,
  workerRoutes,
  defaultWorkerReasoningEffort,
  routeLockEnabled,
} = {}) {
  return {
    action: 'preview',
    coordinatorRoute: cleanRoute(coordinatorRoute),
    workerRoutes: (Array.isArray(workerRoutes) ? workerRoutes : [])
      .filter(hasRouteTarget)
      .map((route) => {
        const { provider, model } = cleanRoute(route)
        return { provider, model }
      }),
    defaultWorkerReasoningEffort:
      typeof defaultWorkerReasoningEffort === 'string' ? defaultWorkerReasoningEffort.trim() : '',
    routeLockEnabled: routeLockEnabled !== false,
  }
}

export function buildApplyPayload({
  coordinatorRoute,
  workerRoutes,
  defaultWorkerReasoningEffort,
  routeLockEnabled,
  planHash,
  clientRequestId,
} = {}) {
  return {
    ...buildPreviewPayload({ coordinatorRoute, workerRoutes, defaultWorkerReasoningEffort, routeLockEnabled }),
    action: 'apply',
    confirm: true,
    clientRequestId,
    planHash,
  }
}

export function buildBindPayload({ sessionId, coordinatorRoute, clientRequestId } = {}) {
  return {
    action: 'bind',
    sessionId,
    coordinatorRoute: cleanRoute(coordinatorRoute),
    clientRequestId,
  }
}

const SNAPSHOT_COUNT_FIELDS = [
  ['acceptedDeliveries', 'acceptedDeliveries'],
  ['redispatches', 'redispatches'],
  ['workerFailures', 'workerFailures'],
  ['rootRequests', 'rootRequests'],
  ['rootRawToolResultReads', 'rootRawToolResultReads'],
]

const SNAPSHOT_COUNT_LABELS = {
  acceptedDeliveries: 'acceptedDeliveries',
  redispatches: 'redispatches',
  workerFailures: 'workerFailures',
  rootRequests: 'rootRequests',
  rootRawToolResultReads: 'rootRawToolResultReads',
}

/** Parse an explicit non-negative safe integer from a form text/number value. */
export function parseCountInput(value) {
  if (value === undefined || value === null) return { provided: false, value: null, error: null }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return { provided: true, value, error: null }
    return { provided: true, value: null, error: '必须是非负整数' }
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return { provided: false, value: null, error: null }
    if (!/^\d+$/.test(text)) return { provided: true, value: null, error: '必须是非负整数' }
    const parsed = Number(text)
    if (!Number.isSafeInteger(parsed)) return { provided: true, value: null, error: '数值超出安全整数范围' }
    return { provided: true, value: parsed, error: null }
  }
  return { provided: true, value: null, error: '必须是非负整数' }
}

/**
 * Validate the explicit snapshot labels/counts typed by the user. Counts are
 * never inferred: a missing `acceptedDeliveries` blocks the submission.
 */
export function validateSnapshotInput(input = {}) {
  const errors = []
  const counts = {}
  const accepted = parseCountInput(input.acceptedDeliveries)
  if (!accepted.provided) {
    errors.push('必须填写 acceptedDeliveries（本轮被接受的交付数），不能留空或估算。')
  } else if (accepted.error) {
    errors.push(`acceptedDeliveries ${accepted.error}。`)
  } else {
    counts.acceptedDeliveries = accepted.value
  }

  for (const [key] of SNAPSHOT_COUNT_FIELDS) {
    if (key === 'acceptedDeliveries') continue
    const parsed = parseCountInput(input[key])
    if (!parsed.provided) continue
    if (parsed.error) {
      errors.push(`${SNAPSHOT_COUNT_LABELS[key]} ${parsed.error}。`)
      continue
    }
    counts[key] = parsed.value
  }

  const replicate = parseCountInput(input.replicate)
  if (replicate.provided && replicate.error) errors.push(`replicate ${replicate.error}。`)
  if (input.arm !== undefined && input.arm !== null && input.arm !== '') {
    if (!['A', 'A2', 'B'].includes(input.arm)) errors.push('arm 只能是 A、A2 或 B。')
  }

  return {
    errors,
    counts,
    replicate: replicate.provided && !replicate.error ? replicate.value : null,
  }
}

function cleanLabel(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

export function buildSnapshotPayload({
  phase,
  arm,
  fixture,
  scenario,
  replicate,
  wave,
  acceptedDeliveries,
  redispatches,
  workerFailures,
  rootRequests,
  rootRawToolResultReads,
  root,
  workers,
  clientRequestId,
} = {}) {
  const validation = validateSnapshotInput({
    acceptedDeliveries,
    replicate,
    redispatches,
    workerFailures,
    rootRequests,
    rootRawToolResultReads,
    arm,
  })
  const labels = {
    arm: cleanLabel(arm),
    fixture: cleanLabel(fixture),
    scenario: cleanLabel(scenario),
    wave: cleanLabel(wave),
  }
  const payload = {
    action: 'snapshot',
    phase,
    clientRequestId,
    ...Object.fromEntries(Object.entries(labels).filter(([, value]) => value !== undefined)),
    replicate: validation.replicate,
    counts: validation.counts,
  }
  if (Number.isSafeInteger(validation.counts.acceptedDeliveries) && validation.counts.acceptedDeliveries >= 0) {
    payload.acceptedDeliveries = validation.counts.acceptedDeliveries
  }
  if (root !== undefined) payload.root = root
  if (workers !== undefined) payload.workers = Array.isArray(workers) ? workers : []
  return payload
}

/* ----------------------------------------------------------- model catalog */

export function catalogProviders(catalog) {
  if (!isRecord(catalog)) return []
  const providers = new Set()
  if (Array.isArray(catalog.routableProviders)) {
    for (const provider of catalog.routableProviders) {
      if (typeof provider === 'string' && provider !== '') providers.add(provider)
    }
  }
  if (Array.isArray(catalog.groups)) {
    for (const group of catalog.groups) {
      if (isRecord(group) && typeof group.id === 'string' && group.id !== '') providers.add(group.id)
    }
  }
  return [...providers]
}

export function catalogModels(catalog, provider) {
  if (!isRecord(catalog) || !Array.isArray(catalog.groups) || typeof provider !== 'string' || provider === '') return []
  const models = []
  for (const group of catalog.groups) {
    if (!isRecord(group) || group.id !== provider || !Array.isArray(group.models)) continue
    for (const model of group.models) {
      if (!isRecord(model) || typeof model.id !== 'string' || model.id === '') continue
      models.push({
        id: model.id,
        name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
        efforts: isRecord(model.reasoning) && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [],
      })
    }
  }
  return models
}

export function catalogEfforts(catalog, provider, model) {
  const entry = catalogModels(catalog, provider).find((item) => item.id === model)
  if (!entry) return []
  return entry.efforts
    .filter((effort) => isRecord(effort) && typeof effort.id === 'string' && effort.id !== '')
    .map((effort) => ({ id: effort.id, name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id }))
}

export function catalogFailures(catalog) {
  if (!isRecord(catalog) || !Array.isArray(catalog.failures)) return []
  return catalog.failures
    .filter((item) => isRecord(item) && typeof item.message === 'string' && item.message !== '')
    .map((item) => ({
      name: typeof item.name === 'string' && item.name !== '' ? item.name : (typeof item.id === 'string' ? item.id : 'provider'),
      message: item.message,
    }))
}
