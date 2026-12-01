/**
 * Session usage evidence collector.
 *
 * Resolves the active root Session and walks its subagent tree without
 * estimating anything:
 *
 * 1. `sessions.refresh()` and require catalog `phase === 'ready'`;
 * 2. the active view is the unique row with `retainedBy.mainView > 0`;
 * 3. walk `parentId` up only while the cursor has `origin === 'subagent'`; a
 *    normal fork that keeps a `parentId` must not promote its source to root;
 * 4. `refreshProjections(rootId)` and require `state === 'ready'`;
 * 5. `values.subagentCatalog` is the authoritative child list; a missing root
 *    key is an error (never "no children"), `external` children are skipped;
 * 6. recurse into every ready child's own `subagentCatalog`; non-ready
 *    children stay `{ id }` (not_run), duplicate/cyclic ids are visited once.
 *
 * Any failure throws before the caller builds or POSTs a snapshot payload.
 */
import { describeError, isRecord } from './model.js'

export const MAX_PARENT_DEPTH = 64

function readList(sessions) {
  if (!sessions || typeof sessions.list?.getSnapshot !== 'function') {
    throw new Error('sessions 服务不可用：无法读取 Session 列表。')
  }
  const snapshot = sessions.list.getSnapshot()
  if (!isRecord(snapshot)) throw new Error('sessions.list.getSnapshot() 没有返回 Session 列表快照。')
  return snapshot
}

export async function collectSessionUsage(sessions) {
  if (!sessions || typeof sessions.refresh !== 'function' || typeof sessions.refreshProjections !== 'function') {
    throw new Error('sessions 服务不可用：无法读取 Session 与 projections（需要 ctx.sessions）。')
  }

  try {
    await sessions.refresh()
  } catch (error) {
    throw new Error(`Session 列表刷新失败：${describeError(error)}`)
  }

  const first = readList(sessions)
  if (first.phase !== 'ready') {
    throw new Error(`Session 列表未就绪（phase=${String(first.phase ?? 'missing')}）；不能用不完整列表判断根。`)
  }

  const byId = isRecord(first.byId) ? first.byId : {}
  const active = Object.entries(byId).filter(([, row]) => {
    const count = isRecord(row?.retainedBy) ? row.retainedBy.mainView : undefined
    return typeof count === 'number' && count > 0
  })
  if (active.length === 0) {
    throw new Error('没有找到活动根 Session：mainView>0 的行必须是 1 行（当前 0 行）。')
  }
  if (active.length > 1) {
    throw new Error(
      `活动根 Session 不唯一：mainView>0 有 ${active.length} 行（${active
        .map(([id]) => id)
        .join(', ')}）。请只保留一个活动视图。`,
    )
  }

  let rootId = active[0][0]
  let cursor = active[0][1]
  let depth = 0
  const seen = new Set([rootId])
  while (cursor.origin === 'subagent' && cursor.parentId !== undefined && cursor.parentId !== null && cursor.parentId !== '') {
    const parentId = String(cursor.parentId)
    depth += 1
    if (depth > MAX_PARENT_DEPTH) throw new Error(`parentId 链超过 ${MAX_PARENT_DEPTH} 层，拒绝猜测根 Session。`)
    if (seen.has(parentId)) throw new Error(`parentId 链存在环（${[...seen].join(' → ')} → ${parentId}）。`)
    const parent = byId[parentId]
    if (!isRecord(parent)) throw new Error(`parentId ${parentId} 不在 Session 列表快照中，无法确定根 Session。`)
    seen.add(parentId)
    rootId = parentId
    cursor = parent
  }

  try {
    await sessions.refreshProjections(rootId)
  } catch (error) {
    throw new Error(`根 Session ${rootId} 的 projections 读取失败：${describeError(error)}`)
  }
  let projection = readList(sessions).projectionsBySession?.[rootId]
  if (!isRecord(projection)) throw new Error(`根 Session ${rootId} 没有 projection 快照；不能提交空证据。`)
  if (projection.state !== 'ready') {
    const detail = projection.error ? `：${describeError(projection.error)}` : ''
    throw new Error(`根 Session ${rootId} 的 projections 状态为 ${projection.state}，不是 ready${detail}；不能提交。`)
  }
  if (!isRecord(projection.values)) throw new Error(`根 Session ${rootId} 的 projections.values 缺失；不能提交。`)
  const rootValues = projection.values
  if (!Object.hasOwn(rootValues, 'subagentCatalog')) {
    throw new Error(`根 Session ${rootId} 的 projections 缺少 subagentCatalog 键；不能当作空 children。`)
  }
  if (!Array.isArray(rootValues.subagentCatalog)) {
    throw new Error(`根 Session ${rootId} 的 subagentCatalog 不是数组；不能推断 worker 列表。`)
  }

  const workers = []
  const visited = new Set([rootId])

  async function visit(entries, level, ownerId) {
    if (!Array.isArray(entries)) throw new Error(`Session ${ownerId} 的 subagentCatalog 不是数组；不能推断子 Session。`)
    for (const [index, entry] of entries.entries()) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id === '') {
        throw new Error(`Session ${ownerId} 的 subagentCatalog[${index}] 缺少有效 id；不能跳过或猜测。`)
      }
      if (entry.mode === 'external' || visited.has(entry.id)) continue
      if (level > MAX_PARENT_DEPTH) {
        throw new Error(`subagent 层级超过 ${MAX_PARENT_DEPTH} 层（Session ${entry.id}）；拒绝继续。`)
      }
      visited.add(entry.id)
      try {
        await sessions.refreshProjections(entry.id)
      } catch (error) {
        throw new Error(`Worker Session ${entry.id} 的 projections 读取失败：${describeError(error)}`)
      }
      const child = readList(sessions).projectionsBySession?.[entry.id]
      const worker = { id: entry.id }
      workers.push(worker)
      if (isRecord(child) && child.state === 'ready' && isRecord(child.values)) {
        worker.projections = child.values
        if (Object.hasOwn(child.values, 'subagentCatalog')) {
          await visit(child.values.subagentCatalog, level + 1, entry.id)
        }
      }
    }
  }

  await visit(rootValues.subagentCatalog, 1, rootId)

  return {
    root: { id: rootId, projections: rootValues },
    workers,
  }
}

export function createSessionUsageCollector(sessions) {
  return {
    collect: () => collectSessionUsage(sessions),
  }
}
