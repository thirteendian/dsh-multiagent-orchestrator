#!/usr/bin/env node
// Repeatable setup-HTTP probe for the V03 A/A2/B experiment.
//
// It verifies the owner-only setup route itself, not a hand-edited profile:
//   1. start (or reuse) an isolated web Host for profile `dma-v02web`;
//   2. authenticate with its one-time token and GET the setup route;
//   3. PREVIEW a worker default effort of `medium` and record the exact
//      rejection (the current deepseek-flash adapter exposes low/high/max only);
//   4. PREVIEW/APPLY a supported default effort through the volatile
//      `multiagent-orchestrator` namespace, with root/subagent unchanged;
//   5. GET the route again — proving HTTP stayed alive — and compare the
//      descriptor/readback value;
//   6. write raw evidence to reports/ab-e2e-v03-setup.json.
//
// No model is called. The script never touches ~/.dsh or the real desktop
// profile. It only changes the isolated `dma-v02web` profile through the
// plugin's own HTTP setup service.

import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const REPORTS_DIR = join(REPO_ROOT, 'reports')
const OUT_PATH = join(REPORTS_DIR, 'ab-e2e-v03-setup.json')
const DEFAULT_DSH_HOME = '/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu'
const PROFILE = 'dma-v02web'
const API = '/api/multiagent-orchestrator'

function fail(message, details = null) {
  const error = new Error(message)
  error.code = 'V03_SETUP_ERROR'
  error.details = details
  throw error
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

function parseArgs(argv) {
  const options = {
    dshHome: DEFAULT_DSH_HOME,
    port: 8799,
    url: null,
    token: null,
    effort: 'high',
    rejectedEffort: 'medium',
    coordinatorRoute: 'deepseek-account/deepseek-flash',
    workerRoute: 'deepseek-account/deepseek-flash',
    start: false,
    keepHost: false,
    timeoutMs: 60_000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) fail(`${arg} requires a value`)
      return value
    }
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`Usage: node scripts/run-ab-e2e-v03-setup.mjs [options]\n
  --start               start the isolated dma-v02web Host
  --url <url>           reuse a running Host URL (e.g. http://127.0.0.1:8799)
  --token <token>       one-time token for --url
  --port <n>            port for --start (default 8799)
  --effort <v>          supported default worker effort to apply (default high)
  --rejected-effort <v> effort to probe first (default medium)
  --coordinator <r>     coordinator route (default deepseek-account/deepseek-flash)
  --worker-route <r>    worker route for the rejection probe (default deepseek-account/deepseek-flash)
  --keep-host           leave a Host started by this script running
  --dsh-home <path>     isolated DSH_HOME (default ${DEFAULT_DSH_HOME})
`)
      process.exit(0)
    } else if (arg === '--start') options.start = true
    else if (arg === '--keep-host') options.keepHost = true
    else if (arg === '--url') options.url = next()
    else if (arg === '--token') options.token = next()
    else if (arg === '--port') options.port = Number(next())
    else if (arg === '--effort') options.effort = next()
    else if (arg === '--rejected-effort') options.rejectedEffort = next()
    else if (arg === '--coordinator') options.coordinatorRoute = next()
    else if (arg === '--worker-route') options.workerRoute = next()
    else if (arg === '--dsh-home') options.dshHome = resolve(next())
    else fail(`unknown option ${arg}; use --help`)
  }
  if (resolve(options.dshHome) === resolve(homedir(), '.dsh')) {
    fail('refusing the real desktop DSH_HOME; pass an isolated --dsh-home')
  }
  if (!options.url && !options.start) fail('pass --start or --url (with --token)')
  return options
}

async function waitForUrl(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      if (response.status > 0) return
    } catch (error) {
      last = error
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 300))
  }
  fail(`Host did not answer ${url} within ${timeoutMs}ms`, { last: String(last?.message ?? last) })
}

function startHost(options) {
  const child = spawn(
    'dsh',
    ['--profile', PROFILE, '--no-open', '--port', String(options.port), '--host', '127.0.0.1'],
    {
      cwd: '/tmp',
      env: { ...process.env, DSH_HOME: options.dshHome, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
  const deadline = Date.now() + options.timeoutMs
  return new Promise((resolveHost, rejectHost) => {
    const timer = setInterval(() => {
      const match = /dsh web:\s+(http:\/\/[^\s]+)/.exec(stdout)
      if (match) {
        clearInterval(timer)
        resolveHost({ child, url: match[1], stdout, stderr })
      } else if (Date.now() > deadline) {
        clearInterval(timer)
        child.kill('SIGTERM')
        rejectHost(new Error(`Host did not print a URL within ${options.timeoutMs}ms; stderr=${stderr.slice(0, 2000)}`))
      } else if (child.exitCode !== null) {
        clearInterval(timer)
        rejectHost(new Error(`Host exited ${child.exitCode}; stderr=${stderr.slice(0, 2000)}`))
      }
    }, 200)
  })
}

async function authenticate(urlWithToken) {
  const response = await fetch(urlWithToken, { redirect: 'manual' })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  return cookies.map((entry) => entry.split(';')[0]).join('; ')
}

async function callApi(baseUrl, cookie, payload) {
  const response = await fetch(`${baseUrl}${API}`, {
    method: payload === null ? 'GET' : 'POST',
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(payload === null ? {} : { 'content-type': 'application/json' }),
    },
    body: payload === null ? undefined : JSON.stringify(payload),
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = { parseError: true, text: text.slice(0, 2000) }
  }
  return { status: response.status, body, headers: Object.fromEntries(response.headers.entries()) }
}

async function preview(baseUrl, cookie, effort, routeLockEnabled, workerRoutes) {
  return await callApi(baseUrl, cookie, {
    action: 'preview',
    coordinatorRoute: routeForCli,
    workerRoutes,
    defaultWorkerReasoningEffort: effort,
    routeLockEnabled,
  })
}

let routeForCli = 'deepseek-account/deepseek-flash'

async function main() {
  const options = parseArgs(process.argv.slice(2))
  routeForCli = options.coordinatorRoute
  await mkdir(REPORTS_DIR, { recursive: true })
  const evidence = {
    schemaVersion: 1,
    status: 'running',
    generatedAt: new Date().toISOString(),
    dshHome: options.dshHome,
    profile: PROFILE,
    targetEffort: options.effort,
    rejectedEffort: options.rejectedEffort,
    steps: [],
    mediumSupported: null,
    httpAliveAfterApply: null,
    readbackMatches: null,
  }

  let host = null
  try {
    if (options.start) {
      host = await startHost(options)
      const token = new URL(host.url).searchParams.get('token')
      if (!token) fail('Host URL did not contain a token')
      options.url = new URL(host.url).origin
      options.token = token
      evidence.host = { started: true, url: options.url, stderrTail: host.stderr.slice(-1000) }
    } else {
      options.url = new URL(options.url).origin
      evidence.host = { started: false, url: options.url }
    }
    await waitForUrl(`${options.url}/`, options.timeoutMs)
    const cookie = await authenticate(`${options.url}/?token=${encodeURIComponent(options.token)}`)
    if (!cookie) fail('authentication did not return a cookie')
    evidence.cookieObtained = true

    const before = await callApi(options.url, cookie, null)
    evidence.steps.push({
      step: 'get_before',
      status: before.status,
      ok: before.body?.ok === true,
      worker: before.body?.readback?.settings?.worker?.value ?? null,
      root: before.body?.readback?.settings?.root?.value ?? null,
      subagent: before.body?.readback?.settings?.subagent?.value ?? null,
    })
    if (before.status !== 200 || before.body?.ok !== true) fail('GET before apply failed', before.body)

    const rejectedPreview = await preview(options.url, cookie, options.rejectedEffort, true, [options.workerRoute])
    evidence.steps.push({
      step: 'preview_rejected_effort',
      effort: options.rejectedEffort,
      status: rejectedPreview.status,
      ok: rejectedPreview.body?.ok === true,
      code: rejectedPreview.body?.error?.code ?? null,
      message: rejectedPreview.body?.error?.message ?? null,
    })
    evidence.mediumSupported = rejectedPreview.body?.ok === true
    if (rejectedPreview.body?.ok === true) {
      evidence.mediumSupported = true
      // The requested/default effort is supported by this adapter; apply it
      // directly with a full route lock instead of the fallback.
      const plan = rejectedPreview.body
      const applied = await callApi(options.url, cookie, {
        action: 'apply',
        confirm: true,
        clientRequestId: `v03-setup-${Date.now()}`,
        planHash: plan.planHash,
        coordinatorRoute: options.coordinatorRoute,
        workerRoutes: [options.workerRoute],
        defaultWorkerReasoningEffort: options.rejectedEffort,
        routeLockEnabled: true,
      })
      evidence.steps.push({
        step: 'apply_rejected_effort',
        status: applied.status,
        ok: applied.body?.ok === true,
        code: applied.body?.error?.code ?? null,
        message: applied.body?.error?.message ?? null,
      })
      if (applied.status !== 200 || applied.body?.ok !== true) fail('apply of supported effort failed', applied.body)
    } else {
      // Keep root/subagent unchanged so the only write is the plugin's own
      // volatile worker namespace; this isolates the effort write and avoids
      // the known home-patch conflict on the route-lock namespace.
      const currentEffort =
        before.body?.readback?.settings?.worker?.value?.defaultWorkerReasoningEffort ?? null
      if (currentEffort === options.effort) {
        // Prove this is a real write, not a no-op readback: move to the other
        // supported effort first, then move back to the target.
        const prepEffort = options.effort === 'low' ? 'high' : 'low'
        const prepPreview = await preview(options.url, cookie, prepEffort, false, [])
        evidence.steps.push({
          step: 'preview_preparation_effort',
          effort: prepEffort,
          status: prepPreview.status,
          ok: prepPreview.body?.ok === true,
          planHash: prepPreview.body?.planHash ?? null,
          noOp: prepPreview.body?.noOp ?? null,
          code: prepPreview.body?.error?.code ?? null,
          message: prepPreview.body?.error?.message ?? null,
        })
        if (prepPreview.status !== 200 || prepPreview.body?.ok !== true) {
          fail('preparation preview failed', prepPreview.body)
        }
        const prepApply = await callApi(options.url, cookie, {
          action: 'apply',
          confirm: true,
          clientRequestId: `v03-setup-prep-${Date.now()}`,
          planHash: prepPreview.body.planHash,
          coordinatorRoute: options.coordinatorRoute,
          workerRoutes: [],
          defaultWorkerReasoningEffort: prepEffort,
          routeLockEnabled: false,
        })
        evidence.steps.push({
          step: 'apply_preparation_effort',
          effort: prepEffort,
          status: prepApply.status,
          ok: prepApply.body?.ok === true,
          readback: prepApply.body?.readback?.settings?.worker?.value ?? null,
          code: prepApply.body?.error?.code ?? null,
          message: prepApply.body?.error?.message ?? null,
        })
        if (prepApply.status !== 200 || prepApply.body?.ok !== true) {
          fail('preparation apply failed', prepApply.body)
        }
      }
      const supportedPreview = await preview(options.url, cookie, options.effort, false, [])
      evidence.steps.push({
        step: 'preview_supported_effort',
        effort: options.effort,
        status: supportedPreview.status,
        ok: supportedPreview.body?.ok === true,
        planHash: supportedPreview.body?.planHash ?? null,
        noOp: supportedPreview.body?.noOp ?? null,
        changes: supportedPreview.body?.changes ?? null,
        code: supportedPreview.body?.error?.code ?? null,
        message: supportedPreview.body?.error?.message ?? null,
      })
      if (supportedPreview.status !== 200 || supportedPreview.body?.ok !== true) {
        fail('preview of supported effort failed', supportedPreview.body)
      }
      const plan = supportedPreview.body
      const applied = await callApi(options.url, cookie, {
        action: 'apply',
        confirm: true,
        clientRequestId: `v03-setup-${Date.now()}`,
        planHash: plan.planHash,
        coordinatorRoute: options.coordinatorRoute,
        workerRoutes: [],
        defaultWorkerReasoningEffort: options.effort,
        routeLockEnabled: false,
      })
      evidence.steps.push({
        step: 'apply_supported_effort',
        status: applied.status,
        ok: applied.body?.ok === true,
        phase: applied.body?.phase ?? null,
        readback: applied.body?.readback?.settings?.worker?.value ?? null,
        code: applied.body?.error?.code ?? null,
        message: applied.body?.error?.message ?? null,
      })
      if (applied.status !== 200 || applied.body?.ok !== true) fail('apply failed', applied.body)
    }

    const after = await callApi(options.url, cookie, null)
    evidence.steps.push({
      step: 'get_after',
      status: after.status,
      ok: after.body?.ok === true,
      worker: after.body?.readback?.settings?.worker?.value ?? null,
      root: after.body?.readback?.settings?.root?.value ?? null,
      subagent: after.body?.readback?.settings?.subagent?.value ?? null,
    })
    evidence.httpAliveAfterApply = after.status === 200 && after.body?.ok === true
    evidence.readbackMatches =
      after.body?.readback?.settings?.worker?.value?.defaultWorkerReasoningEffort === options.effort
    evidence.expectedReadback = { defaultWorkerReasoningEffort: options.effort }
    evidence.status = evidence.httpAliveAfterApply && evidence.readbackMatches ? 'ok' : 'failed'
    if (evidence.status !== 'ok') {
      fail(`setup verification failed: httpAlive=${evidence.httpAliveAfterApply} readbackMatches=${evidence.readbackMatches}`, evidence)
    }
    log(
      `[setup] ${options.rejectedEffort} rejected (${evidence.mediumSupported ? 'unexpectedly supported' : 'unsupported by adapter'}); ` +
        `applied ${options.effort}; HTTP alive=${evidence.httpAliveAfterApply}; readback=${JSON.stringify(after.body?.readback?.settings?.worker?.value)}`,
    )
  } catch (error) {
    evidence.status = 'error'
    evidence.error = { message: String(error?.message ?? error), details: error?.details ?? null }
    await writeFile(OUT_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    throw error
  } finally {
    if (host && !options.keepHost) {
      host.child.kill('SIGTERM')
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 300))
      evidence.host.stderrTail = host.stderr.slice(-2000)
    }
  }

  await writeFile(OUT_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  log(`[setup] wrote ${OUT_PATH}`)
}

main().catch((error) => {
  process.stderr.write(`v02-setup: ${error?.message ?? error}\n`)
  process.exitCode = 1
})
