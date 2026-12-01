import Schema from '@deepseek-ai/schemastery'
import {
  SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
  readSubagentModelSelectionPolicy,
  registerSubagentModelSelectionPolicy,
} from './src/session-model-policy.js'
import { installRouteActivation } from './src/route-activation.js'
import { selectPromptForIdentity } from './src/prompts.js'
import { createSetupHttp } from './src/setup-http.js'
import { buildUsageSnapshot } from './src/usage.js'
import { detectHostCapabilities } from './src/host-capabilities.js'

export const name = 'multiagent-orchestrator'

// This namespace owns only orchestrator behaviour. The official Session
// policy remains the sole source of worker provider/model allowlists.
// Volatile fields are live-read through the public settings service, so
// changing the default worker effort does not rewrite the profile directly.
export const Config = Schema.object({
  prompts: Schema.boolean().default(true),
  defaultWorkerReasoningEffort: Schema.string().default(''),
}).volatile()

// Only route-critical services are required. Setup, HTTP and model catalog
// capabilities are detected independently so headless Hosts remain usable.
export const inject = [
  'sessionProjections',
  'subagents',
  'llm',
  'agents',
]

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
        modelToolsAdded: 0,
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

/** Create the owner-only setup/usage API without adding model-visible tools. */
export function createSetupIntegration(ctx, runtime, config = {}) {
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
    version: '0.2.0',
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
        orchestrator: runtime.diagnostics(),
        usage: latestUsage,
        snapshots: snapshots.map(snapshot => ({ ...snapshot })),
      }
    },
  })
  return { http, snapshots, usageHandler }
}

export async function apply(ctx, config = {}) {
  const runtime = createCoreRuntime(ctx, config)
  installPromptSections(ctx, config)
  const setup = createSetupIntegration(ctx, runtime, config)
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
