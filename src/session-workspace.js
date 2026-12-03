/**
 * Resolve and describe the Session workspace shared by delegation, `code_probe`,
 * `verify`, and the P2 read-only diagnostics.
 *
 * The live source is the `workingDirectory` projection
 * (`workingDirectory.get(session)`, dsh-working-directory/lib/index.js:96-99);
 * the durable origin is the Session header (`session.header.cwd`,
 * dsh-session/src/types.ts:106). There is deliberately no `process.cwd()`
 * fallback: an absent workspace is reported as `WORKSPACE_UNKNOWN` by the
 * callers instead of silently resolving against the DSH desktop process.
 *
 * The priority order lives in exactly one place (`inspectSessionWorkspace`).
 * `resolveSessionWorkspace`, `requireSessionWorkspace`, and
 * `describeSessionWorkspace` are projections of that single inspection, so the
 * tools and the diagnostics can never drift into two different fallback orders.
 */

import path from 'node:path'

export const WORKSPACE_UNKNOWN = 'WORKSPACE_UNKNOWN'

export const WORKSPACE_SOURCE = Object.freeze({
  PROJECTION: 'workingDirectory',
  HEADER: 'session.header.cwd',
  NONE: 'none',
})

function serviceOf(agentCtx, name) {
  try {
    return agentCtx?.get?.(name)
  } catch {
    return undefined
  }
}

/**
 * Attempt the live `workingDirectory` projection. This is a read-only call;
 * the projection's absence, a thrown lookup, or a non-string value degrades to
 * the durable Session header instead of failing the caller.
 */
function readProjection(agentCtx, session) {
  const workingDirectory = serviceOf(agentCtx, 'workingDirectory')
  if (workingDirectory === undefined || workingDirectory === null
    || typeof workingDirectory.get !== 'function') {
    return { outcome: 'unavailable' }
  }
  try {
    const value = workingDirectory.get(session)
    if (typeof value !== 'string') return { outcome: 'invalid' }
    return { outcome: 'read', value }
  } catch (error) {
    return {
      outcome: 'threw',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Inspect the Session workspace without resolving anything against the Host.
 *
 * @param {object} agent - Agent whose Session owns the workspace.
 * @param {object} [agentCtx] - Agent-scoped context (defaults to `agent.ctx`).
 * @returns {{sessionId: string|null, source: string, workspace: string,
 *   absolute: boolean, code: string|null, attempts: ReadonlyArray<object>}}
 *   `workspace` is the raw value of the winning source ('' when none) and
 *   `code` is `WORKSPACE_UNKNOWN` unless the value is an absolute path.
 */
export function inspectSessionWorkspace(agent, agentCtx = agent?.ctx) {
  const session = agent?.session
  const attempts = []
  const projection = readProjection(agentCtx, session)
  attempts.push({
    source: WORKSPACE_SOURCE.PROJECTION,
    outcome: projection.outcome,
    ...(projection.error === undefined ? {} : { error: projection.error }),
  })

  let source = WORKSPACE_SOURCE.NONE
  let workspace = ''
  if (projection.outcome === 'read' && projection.value !== '') {
    source = WORKSPACE_SOURCE.PROJECTION
    workspace = projection.value
  } else {
    const headerCwd = session?.header?.cwd
    const headerRead = typeof headerCwd === 'string' && headerCwd !== ''
    attempts.push({
      source: WORKSPACE_SOURCE.HEADER,
      outcome: headerRead ? 'read' : typeof headerCwd === 'string' ? 'empty' : 'unavailable',
    })
    if (headerRead) {
      source = WORKSPACE_SOURCE.HEADER
      workspace = headerCwd
    }
  }

  const absolute = workspace !== '' && path.isAbsolute(workspace)
  return Object.freeze({
    sessionId: typeof session?.id === 'string' ? session.id : null,
    source,
    workspace,
    absolute,
    code: absolute ? null : WORKSPACE_UNKNOWN,
    attempts: Object.freeze(attempts.map(attempt => Object.freeze({ ...attempt }))),
  })
}

/**
 * Resolve the absolute Session workspace for an agent.
 *
 * @param {object} agent - Agent whose Session owns the workspace.
 * @param {object} [agentCtx] - Agent-scoped context (defaults to `agent.ctx`).
 * @returns {string} Absolute workspace, or '' when the Session has none.
 */
export function resolveSessionWorkspace(agent, agentCtx = agent?.ctx) {
  return inspectSessionWorkspace(agent, agentCtx).workspace
}

/**
 * Describe the Session workspace for read-only diagnostics.
 *
 * The report exposes the winning source and either the absolute workspace or
 * `WORKSPACE_UNKNOWN`; it never claims the Host process cwd as a fallback.
 *
 * @param {object} agent - Agent whose Session owns the workspace.
 * @param {object} [agentCtx] - Agent-scoped context (defaults to `agent.ctx`).
 * @returns {object} Stable diagnostic record.
 */
export function describeSessionWorkspace(agent, agentCtx = agent?.ctx) {
  const inspection = inspectSessionWorkspace(agent, agentCtx)
  return {
    sessionId: inspection.sessionId,
    workspaceSource: inspection.source,
    workspace: inspection.absolute ? inspection.workspace : WORKSPACE_UNKNOWN,
    absolute: inspection.absolute,
    code: inspection.code,
    attempts: inspection.attempts.map(attempt => ({ ...attempt })),
    hostCwdFallback: false,
  }
}

/**
 * Require an absolute Session workspace, failing closed with a typed error.
 *
 * @param {object} agent - Agent whose Session owns the workspace.
 * @param {object} [agentCtx] - Agent-scoped context (defaults to `agent.ctx`).
 * @param {string} tool - Tool/component name used in the error message.
 * @returns {string} Absolute workspace.
 * @throws {Error} `code === 'WORKSPACE_UNKNOWN'` when no absolute workspace exists.
 */
export function requireSessionWorkspace(agent, agentCtx, tool) {
  const workspace = resolveSessionWorkspace(agent, agentCtx)
  if (typeof workspace !== 'string' || workspace.length === 0 || !path.isAbsolute(workspace)) {
    const error = new Error(
      `WORKSPACE_UNKNOWN: ${tool} needs the Session workspace; neither the workingDirectory projection `
        + 'nor session.header.cwd resolved to an absolute path (the Host process cwd is not a fallback)',
    )
    error.name = 'WorkspaceUnknownError'
    error.code = 'WORKSPACE_UNKNOWN'
    throw error
  }
  return workspace
}
