import Schema from '@deepseek-ai/schemastery'
import {
  SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
  readSubagentModelSelectionPolicy,
  registerSubagentModelSelectionPolicy,
} from './src/session-model-policy.js'
import { installRouteActivation } from './src/route-activation.js'
import { selectPromptForIdentity } from './src/prompts.js'
import { PLUGIN_VERSION } from './src/version.js'
import { createSetupHttp } from './src/setup-http.js'
import { buildUsageSnapshot } from './src/usage.js'
import { detectHostCapabilities } from './src/host-capabilities.js'
import { buildP2Diagnostics } from './src/diagnostics-0-5.js'
import { installPresetCompactionOverlay } from './src/preset-compaction-overlay.js'
import { installWatchdog } from './src/watchdog.js'
import { installWorkerSandbox } from './src/worker-sandbox.js'
import { DELEGATION_TOOL_NAMES, registerDelegationTools } from './src/tools/delegation.js'
import { PROBE_VERIFY_TOOL_NAMES, registerProbeVerifyTools } from './src/tools/probe-verify.js'
import { resolveSessionWorkspace } from './src/session-workspace.js'

export const name = 'multiagent-orchestrator'

// This namespace owns only orchestrator behaviour. The official Session
// policy remains the sole source of worker provider/model allowlists.
// Volatile fields are live-read through the public settings service, so
// changing the default worker effort does not rewrite the profile directly.
export const Config = Schema.object({
  prompts: Schema.boolean().default(true),
  defaultWorkerReasoningEffort: Schema.string().default(''),
  // User-editable handoff threshold (tokens). This is a trigger threshold, not
  // a usage metric: the plugin only detects and reports, never writes handoff
  // and never creates or switches a root Session.
  handoffAtTokens: Schema.number().default(500000),
  modelTools: Schema.boolean().default(true),
  watchdog: Schema.boolean().default(true),
  watchdogIntervalMs: Schema.number().default(30000),
  watchdogStallMs: Schema.number().default(300000),
  watchdogNotify: Schema.boolean().default(false),
}).volatile()

// Only route-critical services are required. Setup, HTTP and model catalog
// capabilities are detected independently so headless Hosts remain usable.
export const inject = [
  'sessionProjections',
  'subagents',
  'llm',
  'agents',
  // The worker sandbox pins subagents to workspace-write and reads their
  // standing mode; without this service every worker guard fails closed.
  'sandboxPolicy',
]

/** The four model-visible tools registered on root agents only. */
export const MODEL_TOOL_NAMES = Object.freeze([
  ...PROBE_VERIFY_TOOL_NAMES,
  ...DELEGATION_TOOL_NAMES,
])

// `SubagentActivationSpec.provider` is required, so delegate_many needs the
// name the built-in in-process provider registers itself under:
// @deepseek-ai/dsh-subagent-spawn-in-process exposes `providerName` defaulting
// to 'spawn' and registers it in `apply`; the base bundle binds the built-in
// subagent tool with `provider: spawn`. resolveProviderName() would otherwise
// throw at the first delegate_many call.
export const SUBAGENT_TOOL_PROVIDER = 'spawn'

function parentSessionOf(parent) {
  return parent?.session ?? parent
}

function makeAuditLogger(ctx, entries) {
  return (event, payload) => {
    entries.push({ event, ...payload })
    if (entries.length > 100) entries.splice(0, entries.length - 100)
    const level = payload?.level === 'error' ? 'error' : payload?.level === 'warn' ? 'warn' : 'info'
    const sink = ctx.logger?.[level]
    if (typeof sink === 'function') sink.call(ctx.logger, event, payload)
  }
}

/** Create the route-critical runtime without touching settings or tools. */
export function createCoreRuntime(ctx, config = {}) {
  const audit = []
  const registration = registerSubagentModelSelectionPolicy(ctx.sessionProjections)
  let readiness = 'pending'
  let readinessError = null
  void registration.ready.then(
    () => { readiness = 'ready' },
    (error) => {
      readiness = 'failed'
      readinessError = error instanceof Error ? error.message : String(error)
    },
  )

  let routeLock
  try {
    routeLock = installRouteActivation({
      subagents: ctx.subagents,
      llm: ctx.llm,
      expectedStateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
      logger: makeAuditLogger(ctx, audit),
      async resolvePolicy({ parent }) {
        // The public settings kill-switch is honored, but worker routes are
        // still read exclusively from the parent Session's durable policy.
        const descriptors = optionalService(ctx, 'settings')?.describe?.()
        const configured = Array.isArray(descriptors)
          ? descriptors.find(entry => entry?.ns === 'subagent-model-selection-settings')?.value
          : undefined
        if (configured?.enabled === false) {
          return {
            enabled: false,
            allowedModels: [],
            stateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
          }
        }
        const defaultReasoningEffort = readDefaultWorkerEffort(ctx, config)
        const handle = await registration.ready
        const session = parentSessionOf(parent)
        if (!session) return null
        const allowedModels = readSubagentModelSelectionPolicy(handle, session)
        if (!allowedModels) return null
        return {
          enabled: true,
          allowedModels,
          ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
          stateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
        }
      },
    })
  } catch (error) {
    void registration.dispose()
    throw error
  }

  let disposed = false
  return {
    registration,
    routeLock,
    diagnostics() {
      return {
        routeReadiness: readiness,
        routeReadinessError: readinessError,
        routeStateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
        audit: audit.map(entry => ({ ...entry })),
      }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      routeLock.dispose()
      await registration.dispose()
    },
  }
}

/** Register byte-stable root/worker sections for newly created agents. */
export function installPromptSections(ctx, config = {}) {
  if (readConfigValue(config, 'prompts') === false || process.env.DMA_PROMPTS === 'off') return null
  return ctx.on('agent/created', ({ agent }) => {
    try {
      const identity = agent?.session?.header?.origin === 'subagent' ? 'worker' : 'root'
      const text = selectPromptForIdentity(identity)
      const baseOrder = agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
      agent.ctx.effect(
        () => agent.ctx.systemPrompt.section({
          name: `multiagent-orchestrator:${identity}`,
          order: baseOrder + (identity === 'root' ? 1 : 2),
          text,
        }),
        `multiagent-orchestrator:${identity}:prompt`,
      )
    } catch (error) {
      // This is a serial event: a prompt-plugin failure must not block agent
      // creation or message delivery. Routing failures remain fail-closed.
      ctx.logger?.warn?.('multiagent-orchestrator prompt registration failed', error)
    }
  })
}

function readConfigValue(config, key) {
  const value = config?.[key]
  return value && typeof value.get === 'function' ? value.get() : value
}

function readDefaultWorkerEffort(ctx, config) {
  const descriptors = optionalService(ctx, 'settings')?.describe?.()
  const descriptor = Array.isArray(descriptors)
    ? descriptors.find(entry => entry?.ns === 'multiagent-orchestrator')
    : undefined
  const configured = descriptor?.value?.defaultWorkerReasoningEffort
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  const fallback = readConfigValue(config, 'defaultWorkerReasoningEffort')
  return typeof fallback === 'string' ? fallback.trim() : ''
}

function optionalService(ctx, name) {
  // Cordis documents ctx.get() as the lookup that does not require inject.
  // Try it before property access: on a real Host, `ctx[name]` throws without
  // inject, and a combined `ctx[name] ?? ctx.get(name)` would jump to catch
  // without ever attempting the documented lookup.
  try {
    const service = ctx.get?.(name)
    if (service !== undefined) return service
  } catch {
    // Fall through to the plain-object test/diagnostic context below.
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function lookupService(scope, name) {
  try {
    const service = scope.get?.(name)
    if (service !== undefined) return service
  } catch {
    // Fall through to the plain-object test/diagnostic context below.
  }
  try {
    return scope[name]
  } catch {
    return undefined
  }
}

function boundedDuration(config, key, fallback) {
  const value = readConfigValue(config, key)
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * Resolve the root Session workspace used as the repo root for worktree batches.
 *
 * rc.5 exposes no `ctx.cwd`; the effective directory is the `workingDirectory`
 * projection (`workingDirectory.get(session)`, dsh-working-directory/lib/index.js:96-99)
 * with the Session header as the durable origin (`dsh-session/src/types.ts:106`).
 * An empty string means "unknown": delegation then fails explicitly for
 * `isolation: "worktree"` only, while shared batches are unaffected.
 *
 * @param {object} agent - Root agent.
 * @param {object} [agentCtx] - Agent-scoped context (defaults to `agent.ctx`).
 * @returns {string} Absolute repository root, or '' when the Session has none.
 */
export function resolveAgentRepoRoot(agent, agentCtx = agent?.ctx) {
  return resolveSessionWorkspace(agent, agentCtx)
}

/**
 * Install the 0.3.0 root-agent extensions: the four model-visible tools on the
 * root agent's own context, plus the log-only Host watchdog.
 *
 * Tools are registered on `agent.ctx.tools`, never on the plugin context:
 * rc.5 exposes the tools service to the agent scope, and the built-in CUA
 * plugin registers per-agent tools through a derived agent scope the same way.
 * Agents whose Session header origin is `subagent` are workers and never get
 * model tools.
 *
 * Registration is all-or-nothing per agent and idempotent across agent-scope
 * disposal and plugin teardown. A failure is logged and reported in
 * diagnostics; it is never counted as added.
 */
export function installHostExtensions(ctx, config = {}) {
  const modelToolsEnabled = readConfigValue(config, 'modelTools') !== false
  const watchdogEnabled = readConfigValue(config, 'watchdog') !== false
  const toolStates = new Map()
  const failures = []
  const agents = []
  const perTool = Object.fromEntries(MODEL_TOOL_NAMES.map(tool => [tool, 0]))
  const counters = {
    attempted: 0,
    added: 0,
    failed: 0,
    duplicates: 0,
    skippedWorkers: 0,
    warnings: 0,
  }
  let disposed = false
  let compactionOverlay = null
  let compactionOverlayError = null

  const warn = (message, error) => {
    counters.warnings += 1
    try {
      ctx.logger?.warn?.(message, error)
    } catch {
      // Logging must never break agent creation.
    }
  }

  // The tool-result pruner lives inside each agent preset's config.plugins, so
  // the root bundle patch cannot reach it by id. Some Host bundles eagerly
  // mount the standard preset before this plugin applies, so the overlay both
  // listens for future preset configs and neutralizes already-mounted services
  // through the Cordis service store.
  try {
    compactionOverlay = installPresetCompactionOverlay(ctx)
    if (!compactionOverlay.installed) {
      throw new Error(compactionOverlay.error ?? 'preset compaction overlay did not install')
    }
  } catch (error) {
    compactionOverlayError = error
    warn('multiagent-orchestrator preset compaction overlay installation failed', error)
    // A visible pruner that cannot be neutralized is a correctness failure:
    // refuse startup instead of returning full results while silently losing
    // their middle later. The no-visible-pruner path stays safe.
    throw error
  }

  const recordFailure = (agentId, stage, error) => {
    counters.failed += 1
    failures.push({
      agentId: agentId ?? null,
      stage,
      error: error instanceof Error ? error.message : String(error),
    })
    if (failures.length > 20) failures.splice(0, failures.length - 20)
    warn('multiagent-orchestrator model tools not registered', error)
  }

  const disposeAgent = (agentId) => {
    const state = toolStates.get(agentId)
    if (state === undefined || state.disposed) return
    state.disposed = true
    toolStates.delete(agentId)
    for (const close of [...state.disposers].reverse()) {
      try {
        close()
      } catch (error) {
        warn(`multiagent-orchestrator model tool cleanup failed for ${agentId}`, error)
      }
    }
  }

  const registerForAgent = (agent) => {
    if (disposed) return
    if (agent === null || typeof agent !== 'object') {
      recordFailure(null, 'agent', 'agent/created delivered no agent')
      return
    }
    if (agent?.session?.header?.origin === 'subagent') {
      counters.skippedWorkers += 1
      return
    }
    const agentId = agent.id ?? agent?.session?.id
    if (typeof agentId !== 'string' || agentId === '') {
      recordFailure(null, 'identity', 'agent has no string id')
      return
    }
    if (toolStates.has(agentId)) {
      counters.duplicates += 1
      return
    }
    const agentCtx = agent.ctx
    if (agentCtx === null || typeof agentCtx !== 'object') {
      recordFailure(agentId, 'context', 'agent.ctx is unavailable')
      return
    }
    const tools = lookupService(agentCtx, 'tools')
    if (tools === null || typeof tools.register !== 'function') {
      recordFailure(agentId, 'tools', 'agent.ctx.tools.register is unavailable')
      return
    }
    const fs = lookupService(agentCtx, 'fs')
    const subprocess = lookupService(agentCtx, 'subprocess')
    if (fs === undefined || subprocess === undefined) {
      recordFailure(agentId, 'services', 'code_probe/verify need the fs and subprocess services on agent.ctx')
      return
    }
    counters.attempted += 1
    const disposers = []
    let delegation
    try {
      // Register probe/verify before delegation: each module only rolls back
      // its own registrations, so the Host closes earlier ones on failure.
      disposers.push(registerProbeVerifyTools(agentCtx, {
        tools,
        fs,
        subprocess,
        logger: ctx.logger,
      }))
      // The agent context is the delegation scope: the worktree manager reads
      // `scope.subprocess` from it (src/worktrees.js:565-568), exactly like the
      // rc.5 plugins that resolve `agent.ctx.get("subprocess")`.
      delegation = registerDelegationTools(agentCtx, {
        tools,
        subagents: ctx.subagents,
        provider: SUBAGENT_TOOL_PROVIDER,
        // Worktree checkouts belong to the root Session workspace, never the
        // DSH desktop process cwd; an unknown workspace yields '' so delegation
        // fails only for `isolation: "worktree"`.
        repoRoot: () => resolveAgentRepoRoot(agent, agentCtx),
        // Verified against rc.5: `SubprocessSpawnSpec.env` exists and explicit
        // entries merge onto the scrubbed parent environment
        // (@deepseek-ai/dsh-subprocess/src/types.ts:99-106, src/index.ts:96-110).
        // The opt-in worktree helper needs ELECTRON_RUN_AS_NODE=1 on Electron and
        // rejects loudly when the capability is missing (src/worktrees.js:403-415).
        worktree: { subprocessEnv: true },
        logger: ctx.logger,
      })
      disposers.push(() => delegation.dispose())
    } catch (error) {
      for (const close of disposers.reverse()) {
        try {
          close()
        } catch {
          // Keep the original registration error.
        }
      }
      recordFailure(agentId, 'register', error)
      return
    }

    toolStates.set(agentId, { agentId, disposers, delegation, disposed: false })
    // Keep the agent reference for read-only cwd diagnostics; the modelTools
    // projection below still exposes only ids and tool names.
    agents.push({ agentId, tools: [...MODEL_TOOL_NAMES], agent })
    if (agents.length > 50) agents.shift()
    counters.added += MODEL_TOOL_NAMES.length
    for (const tool of MODEL_TOOL_NAMES) perTool[tool] += 1
    try {
      if (typeof agentCtx.effect === 'function') {
        // Agent-scope effect: Cordis disposes this when the agent is torn down.
        agentCtx.effect(
          () => () => disposeAgent(agentId),
          `multiagent-orchestrator:model-tools:${agentId}`,
        )
      } else {
        warn('multiagent-orchestrator model tools have no agent-scope cleanup; plugin teardown still removes them')
      }
    } catch (error) {
      // The tools are registered and plugin teardown still removes them.
      warn('multiagent-orchestrator model tool scope cleanup failed', error)
    }
  }

  // Hard boundary: workers are always pinned to workspace-write and guarded.
  // There is no config switch and `modelTools: false` does not skip it; a Host
  // that cannot provide the sandbox fails setup instead of exposing delegates.
  // This runs before any model tool is registered, so delegate_many is never
  // exposed without a guard behind it.
  const workerSandbox = installWorkerSandbox(ctx)
  if (workerSandbox === null || workerSandbox.diagnostics().installed !== true) {
    try {
      workerSandbox?.dispose?.()
    } catch (error) {
      warn('multiagent-orchestrator worker sandbox cleanup failed', error)
    }
    throw new Error('multiagent-orchestrator worker sandbox is not installed; refusing to expose model tools without it')
  }

  let offCreated = null
  if (modelToolsEnabled) {
    try {
      offCreated = ctx.on('agent/created', (payload) => {
        registerForAgent(payload?.agent ?? payload)
      })
    } catch (error) {
      warn('multiagent-orchestrator cannot observe agent/created', error)
    }
    try {
      // Cordis presents already-created agents through the agents service; the
      // event only covers agents created after this plugin applied.
      const existing = ctx.agents?.list?.()
      if (Array.isArray(existing)) {
        for (const agent of existing) registerForAgent(agent)
      }
    } catch (error) {
      warn('multiagent-orchestrator existing agent scan failed', error)
    }
  }

  let watchdog = null
  let watchdogError = null
  try {
    watchdog = installWatchdog(ctx, {
      enabled: watchdogEnabled,
      intervalMs: boundedDuration(config, 'watchdogIntervalMs', 30000),
      stallMs: boundedDuration(config, 'watchdogStallMs', 300000),
      notify: readConfigValue(config, 'watchdogNotify') === true,
      logger: ctx.logger,
    })
  } catch (error) {
    watchdogError = error
    warn('multiagent-orchestrator watchdog installation failed', error)
  }

  return {
    diagnostics() {
      let p2
      try {
        p2 = buildP2Diagnostics({
          capabilities: detectHostCapabilities(ctx),
          agents: agents
            .filter(entry => toolStates.has(entry.agentId))
            .map(entry => ({ agentId: entry.agentId, agent: entry.agent })),
          delegation: [...toolStates.values()]
            .filter(state => state.disposed !== true && typeof state.delegation?.diagnostics === 'function')
            .map(state => state.delegation.diagnostics()),
          sandbox: workerSandbox?.diagnostics?.() ?? null,
          pruner: {
            installed: compactionOverlay?.installed === true,
            ...(compactionOverlay?.diagnostics?.() ?? {}),
          },
          handoffAtTokens: readConfigValue(config, 'handoffAtTokens'),
          modelTools: {
            enabled: modelToolsEnabled,
            added: counters.added,
            attempted: counters.attempted,
            failed: counters.failed,
            duplicates: counters.duplicates,
            skippedWorkers: counters.skippedWorkers,
            agents,
          },
        })
      } catch (error) {
        // Diagnostics must never take down setup or the tool surface: report
        // the failure and keep the rest of the payload readable.
        p2 = {
          status: 'unknown',
          error: error instanceof Error ? error.message : String(error),
        }
      }
      return {
        modelToolsAdded: counters.added,
        modelTools: {
          enabled: modelToolsEnabled,
          toolNames: [...MODEL_TOOL_NAMES],
          provider: SUBAGENT_TOOL_PROVIDER,
          ...counters,
          perTool: { ...perTool },
          agents: agents.map(agent => ({ agentId: agent.agentId, tools: [...agent.tools] })),
          failures: failures.map(failure => ({ ...failure })),
          disposed,
        },
        watchdog: watchdog?.diagnostics?.() ?? {
          enabled: watchdogEnabled,
          installed: false,
          error: watchdogError === null ? null : String(watchdogError),
        },
        workerSandbox: workerSandbox?.diagnostics?.() ?? {
          enabled: false,
          installed: false,
          error: 'worker sandbox installation failed',
        },
        compactionOverlay: {
          installed: compactionOverlay?.installed === true,
          error: compactionOverlay?.error
            ?? compactionOverlay?.diagnostics?.().lastError
            ?? (compactionOverlayError === null ? null : String(compactionOverlayError)),
          ...(compactionOverlay?.diagnostics?.() ?? {
            overlays: 0,
            disabledRows: 0,
            presets: [],
            neutralized: 0,
            storeActive: 0,
            storePatched: 0,
            storePending: 0,
            storeAvailable: false,
            overlayReady: false,
            failures: compactionOverlayError === null ? 0 : 1,
            lastError: compactionOverlayError === null ? null : String(compactionOverlayError),
            healthy: false,
            disposed,
          }),
        },
        p2,
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (typeof offCreated === 'function') {
        try {
          offCreated()
        } catch {
          // Teardown continues; other resources still need cleanup.
        }
      } else if (offCreated !== null && typeof offCreated?.dispose === 'function') {
        try {
          offCreated.dispose()
        } catch {
          // Teardown continues.
        }
      }
      for (const agentId of [...toolStates.keys()]) disposeAgent(agentId)
      try {
        watchdog?.dispose?.()
      } catch (error) {
        warn('multiagent-orchestrator watchdog dispose failed', error)
      }
      try {
        workerSandbox?.dispose?.()
      } catch (error) {
        warn('multiagent-orchestrator worker sandbox dispose failed', error)
      }
      try {
        compactionOverlay?.dispose?.()
      } catch (error) {
        warn('multiagent-orchestrator preset compaction overlay dispose failed', error)
      }
    },
  }
}

/** Delivery counts the client may nest under `counts` in a snapshot request. */
const DELIVERY_COUNT_KEYS = Object.freeze([
  'acceptedDeliveries',
  'redispatches',
  'workerFailures',
  'rootRequests',
  'rootRawToolResultReads',
])

/**
 * Lift the delivery counts a wire payload nests under `counts` to the top level
 * that `buildUsageSnapshot` reads. Only these five keys are copied, a top-level
 * value always wins, and values are passed through untouched so the existing
 * validator decides `not_run` instead of this shim inventing a number.
 */
function withDeliveryCounts(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input
  const counts = input.counts
  if (counts === null || typeof counts !== 'object' || Array.isArray(counts)) return input
  let merged = null
  for (const key of DELIVERY_COUNT_KEYS) {
    if (input[key] !== undefined || counts[key] === undefined) continue
    if (merged === null) merged = { ...input }
    merged[key] = counts[key]
  }
  return merged ?? input
}

/**
 * Create the owner-only setup/usage API. The integrations own model-visible
 * tools; this API only reports their real registration state.
 */
export function createSetupIntegration(ctx, runtime, config = {}, extensions = null) {
  const snapshots = []
  let latestUsage = null
  let http
  const usageHandler = (input) => {
    const usageInput = withDeliveryCounts(input)
    const snapshot = buildUsageSnapshot({
      ...usageInput,
      capturedAt: usageInput.capturedAt ?? new Date().toISOString(),
    })
    const record = {
      ...snapshot,
      recorded: true,
      phase: input.phase ?? null,
      clientRequestId: input.clientRequestId ?? null,
      arm: input.arm ?? null,
      fixture: input.fixture ?? null,
      replicate: input.replicate ?? null,
    }
    snapshots.push(record)
    if (snapshots.length > 50) snapshots.splice(0, snapshots.length - 50)
    latestUsage = record
    return record
  }

  http = createSetupHttp({
    ctx: {
      // Cordis may provide `connection` after this plugin's apply has started.
      // Keep a live lookup so registration can run when that service is ready.
      get connection() {
        return optionalService(ctx, 'connection')
      },
      get settings() {
        return optionalService(ctx, 'settings')
      },
      get agentDefaultModel() {
        return optionalService(ctx, 'agentDefaultModel')
      },
      get configEditor() {
        return optionalService(ctx, 'configEditor')
      },
      get sessions() {
        return optionalService(ctx, 'sessions')
      },
    },
    llm: ctx.llm,
    agents: ctx.agents,
    logger: ctx.logger,
    version: PLUGIN_VERSION,
    autoRegister: false,
    usageHandler,
    diagnosticsHandler(_request, readback) {
      const coordinatorRoute = readback?.settings?.root?.value ?? null
      const subagent = readback?.settings?.subagent?.value ?? {}
      const workerRoutes = Array.isArray(subagent.allowedModels) ? subagent.allowedModels : []
      const defaultWorkerReasoningEffort = readback?.settings?.worker?.value
        ?.defaultWorkerReasoningEffort ?? readDefaultWorkerEffort(ctx, config)
      const host = detectHostCapabilities(ctx)
      return {
        settings: {
          coordinatorRoute,
          workerRoutes,
          defaultWorkerReasoningEffort,
          routeLockEnabled: subagent.enabled ?? null,
        },
        actualRoutes: {
          root: readback?.agentDefaultModel?.currentSelection ?? coordinatorRoute,
          workers: workerRoutes,
          defaultWorkerReasoningEffort,
          routeLock: subagent.enabled ?? null,
        },
        revisions: {
          root: readback?.settings?.root?.revision ?? null,
          subagent: readback?.settings?.subagent?.revision ?? null,
          worker: readback?.settings?.worker?.revision ?? null,
        },
        capabilities: {
          ...http.service.capabilities(),
          ...host.capabilities,
        },
        orchestrator: extensions === null
          ? runtime.diagnostics()
          : {
              ...runtime.diagnostics(),
              ...extensions.diagnostics(),
            },
        usage: latestUsage,
        snapshots: snapshots.map(snapshot => ({ ...snapshot })),
      }
    },
  })
  return { http, snapshots, usageHandler }
}

export async function apply(ctx, config = {}) {
  const runtime = createCoreRuntime(ctx, config)
  let extensions
  try {
    extensions = installHostExtensions(ctx, config)
    installPromptSections(ctx, config)
  } catch (error) {
    try {
      extensions?.dispose()
    } catch {
      // Preserve the setup error.
    }
    try {
      await runtime.dispose()
    } catch {
      // Preserve the setup error.
    }
    throw error
  }
  const setup = createSetupIntegration(ctx, runtime, config, extensions)
  const registerHttp = () => {
    try {
      const pending = setup.http.register()
      if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
        pending.catch((error) => {
          ctx.logger?.warn?.('multiagent-orchestrator setup HTTP is unavailable', error)
        })
      }
    } catch (error) {
      // Headless Hosts may have no HTTP transport. Keep route locking active
      // and report the missing capability instead of disabling the plugin.
      ctx.logger?.warn?.('multiagent-orchestrator setup HTTP is unavailable', error)
    }
  }
  if (typeof ctx.inject === 'function') {
    // Do not add `connection` to the core plugin's required injections: the
    // route lock also supports headless Hosts. Register only this optional
    // integration when the desktop connection service becomes available.
    ctx.inject(['connection'], registerHttp)
  } else {
    registerHttp()
  }
  ctx.effect(() => async () => {
    const failures = []
    try {
      extensions.dispose()
    } catch (error) {
      failures.push(error)
    }
    try {
      await setup.http.dispose()
    } catch (error) {
      failures.push(error)
    }
    try {
      await runtime.dispose()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, 'multiagent-orchestrator: teardown failed')
    }
  }, 'multiagent-orchestrator:core')
}
