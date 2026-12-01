#!/usr/bin/env node
// 真实 DSH session.v4.jsonl.zstd 验收器。
//
// 为什么需要独立脚本：端到端验收必须核对 Session 日志里的结构化事实
// （session 元数据、request/header.config、adapterDefaults、model-selection-policy
// 以及 tool schema 摘要），不能依赖某次模型回答的散文。DSH 会把日志写成
// zstd 压缩的多 frame JSONL；这里通过本机 `zstd -dc` 流式解压，逐行、有界地
// 解析，只保留需要的记录，绝不把整份日志打印出来。
//
// 退出码：0 全部断言通过；1 输入/解压/解析失败，或任一期望不匹配。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ZSTD_BIN = '/opt/local/bin/zstd'
// 单行上限只约束内存；正常 request/header 行约 200 KiB，16 MiB 已很宽松。
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024
const STDERR_CAP_BYTES = 8 * 1024

const USAGE = `Usage: node scripts/e2e-session-assert.mjs --file <path> [options]

Read a real DSH session.v4.jsonl.zstd (possibly multiple concatenated zstd
frames) through "${DEFAULT_ZSTD_BIN} -dc", stream-parse its JSONL with a bounded
line size, and print JSON evidence. Exit 0 only when every requested
expectation matches.

Options:
  --file <path>                    session.v4.jsonl.zstd to inspect (required)
  --expect-route <provider/model>  repeatable; every expected route must appear
                                   in a request/header, and no other route may
                                   appear
  --expect-depth <N>               expected session delegationDepth
  --expect-origin <value>          expected session origin (for example subagent)
  --expect-parent <sessionId>      expected parentSession
  --expect-no-parent               expected parentSession to be absent
  --expect-session <sessionId>     expected session id
  --expect-effort <value>          expected request/header config.reasoningEffort
  --expect-no-parent-effort        each request/header must be marked
                                   adapterDefaults.reasoningEffort=true or carry
                                   no effort, i.e. the resolved effort is a
                                   worker/adapter default rather than an
                                   explicit inherited parent selection
  --expect-tool <name>             repeatable; tool name must exist in the
                                   request header tool schema summary
  --zstd-bin <path>                zstd executable (default ${DEFAULT_ZSTD_BIN})
  --compact                        single-line JSON output
  --help                           show this help
`

/** Attach a stable machine-readable code to an Error. */
function cliError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function firstLine(text) {
  const line = String(text)
    .split('\n')
    .find((entry) => entry.trim() !== '')
  return line === undefined ? '' : line.trim().slice(0, 300)
}

function dedupe(values) {
  return [...new Set(values)]
}

/** Parse `provider/model`, splitting on the first slash so model names may contain slashes. */
export function parseRouteSpec(raw) {
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash === raw.length - 1) {
    throw cliError('USAGE', `--expect-route expects provider/model, got ${JSON.stringify(raw)}`)
  }
  return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
}

export function parseArgs(argv) {
  const options = {
    file: null,
    zstdBin: DEFAULT_ZSTD_BIN,
    expectRoutes: [],
    expectDepth: null,
    expectOrigin: null,
    expectParent: null,
    expectNoParent: false,
    expectSession: null,
    expectEffort: null,
    expectNoParentEffort: false,
    expectTools: [],
    compact: false,
    help: false,
  }

  const valueFor = (index, option) => {
    const value = argv[index]
    if (value === undefined || value === '') {
      throw cliError('USAGE', `${option} requires a value`)
    }
    return value
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true
        break
      case '--compact':
        options.compact = true
        break
      case '--expect-no-parent':
        options.expectNoParent = true
        break
      case '--expect-no-parent-effort':
        options.expectNoParentEffort = true
        break
      case '--file':
        options.file = valueFor((index += 1), '--file')
        break
      case '--zstd-bin':
        options.zstdBin = valueFor((index += 1), '--zstd-bin')
        break
      case '--expect-route':
        options.expectRoutes.push(parseRouteSpec(valueFor((index += 1), '--expect-route')))
        break
      case '--expect-depth': {
        const raw = valueFor((index += 1), '--expect-depth')
        if (!/^\d+$/.test(raw)) {
          throw cliError('USAGE', `--expect-depth expects a non-negative integer, got ${JSON.stringify(raw)}`)
        }
        options.expectDepth = Number(raw)
        break
      }
      case '--expect-origin':
        options.expectOrigin = valueFor((index += 1), '--expect-origin')
        break
      case '--expect-parent':
        options.expectParent = valueFor((index += 1), '--expect-parent')
        break
      case '--expect-session':
        options.expectSession = valueFor((index += 1), '--expect-session')
        break
      case '--expect-effort':
        options.expectEffort = valueFor((index += 1), '--expect-effort')
        break
      case '--expect-tool':
        options.expectTools.push(valueFor((index += 1), '--expect-tool'))
        break
      default:
        throw cliError('USAGE', `unknown argument: ${arg}`)
    }
  }

  if (options.expectParent !== null && options.expectNoParent) {
    throw cliError('USAGE', '--expect-parent and --expect-no-parent cannot be combined')
  }
  if (!options.help && options.file === null) {
    throw cliError('USAGE', '--file <path> is required (use --help for usage)')
  }
  return options
}

function parseSessionRecord(record) {
  if (!isNonEmptyString(record.id)) {
    throw cliError('INVALID_SESSION', 'the session record has no non-empty id')
  }
  return {
    sessionId: record.id,
    version: record.version ?? null,
    createdAt: record.createdAt ?? null,
    cwd: isNonEmptyString(record.cwd) ? record.cwd : null,
    parentSession: isNonEmptyString(record.parentSession) ? record.parentSession : null,
    isSeeded: record.isSeeded === true,
    origin: isNonEmptyString(record.origin) ? record.origin : null,
    depth:
      Number.isInteger(record.delegationDepth) && record.delegationDepth >= 0
        ? record.delegationDepth
        : null,
    agentPreset: isNonEmptyString(record.agentPreset) ? record.agentPreset : null,
  }
}

function summarizeTools(tools) {
  if (!Array.isArray(tools)) return null
  const names = []
  let parameterCount = 0
  let requiredCount = 0
  for (const tool of tools) {
    if (isNonEmptyString(tool?.name)) names.push(tool.name)
    const parameters = tool?.parameters
    if (parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)) {
      if (
        parameters.properties !== null &&
        typeof parameters.properties === 'object' &&
        !Array.isArray(parameters.properties)
      ) {
        parameterCount += Object.keys(parameters.properties).length
      }
      if (Array.isArray(parameters.required)) requiredCount += parameters.required.length
    }
  }
  const json = JSON.stringify(tools)
  return {
    count: tools.length,
    names,
    parameterCount,
    requiredCount,
    schemaBytes: Buffer.byteLength(json, 'utf8'),
    schemaSha256: createHash('sha256').update(json).digest('hex'),
  }
}

function parseRequestHeader(record) {
  const header = record.data?.header
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw cliError(
      'INVALID_REQUEST_HEADER',
      `request/header seq=${record.seq ?? '?'} has no header object`,
    )
  }
  const config = header.config
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw cliError(
      'INVALID_REQUEST_HEADER',
      `request/header seq=${record.seq ?? '?'} has no config object`,
    )
  }
  if (!isNonEmptyString(config.provider) || !isNonEmptyString(config.model)) {
    throw cliError(
      'INVALID_REQUEST_HEADER',
      `request/header seq=${record.seq ?? '?'} has no provider/model`,
    )
  }
  if (
    config.reasoningEffort !== undefined &&
    config.reasoningEffort !== null &&
    typeof config.reasoningEffort !== 'string'
  ) {
    throw cliError(
      'INVALID_REQUEST_HEADER',
      `request/header seq=${record.seq ?? '?'} has a non-string reasoningEffort`,
    )
  }
  const adapterDefaults = header.adapterDefaults
  return {
    seq: Number.isInteger(record.seq) ? record.seq : null,
    provider: config.provider,
    model: config.model,
    reasoningEffort: typeof config.reasoningEffort === 'string' ? config.reasoningEffort : null,
    maxTokens: Number.isFinite(config.maxTokens) ? config.maxTokens : null,
    adapterDefaults: {
      reasoningEffort: adapterDefaults?.reasoningEffort === true,
      maxTokens: adapterDefaults?.maxTokens === true,
    },
    tools: summarizeTools(header.tools),
  }
}

function parsePolicyRecord(record) {
  const allowed = record.data?.allowedModels
  const allowedModels = []
  let invalidEntries = 0
  if (Array.isArray(allowed)) {
    for (const entry of allowed) {
      if (isNonEmptyString(entry?.provider) && isNonEmptyString(entry?.model)) {
        allowedModels.push({ provider: entry.provider, model: entry.model })
      } else {
        invalidEntries += 1
      }
    }
  }
  return { allowedModels, invalidEntries }
}

function consumeLine(line, lineNumber, state) {
  let record
  try {
    record = JSON.parse(line)
  } catch {
    // Do not echo the parser message: JSON.parse includes a source excerpt.
    throw cliError('INVALID_JSONL', `invalid JSON on decompressed line ${lineNumber}`)
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw cliError('INVALID_JSONL', `decompressed line ${lineNumber} is not a JSON object`)
  }
  if (typeof record.type !== 'string') return

  switch (record.type) {
    case 'session':
      state.sessionRecords += 1
      if (state.session === null) state.session = parseSessionRecord(record)
      break
    case 'subagent/model-selection-policy':
      state.policyRecords += 1
      // DSH keeps the first policy event as the session policy.
      if (state.policy === null) state.policy = parsePolicyRecord(record)
      break
    case 'request/header':
      state.requestHeaders.push(parseRequestHeader(record))
      break
    default:
      break
  }
}

/**
 * Stream `zstd -dc` output and call onLine for each non-empty line.
 * The line buffer and stderr capture are bounded; nothing is collected per line
 * unless onLine keeps it.
 */
function readZstdLines({ file, zstdBin, maxLineBytes, onLine }) {
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawn(zstdBin, ['-dc', '--', file], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(cliError('ZSTD_SPAWN_FAILED', `failed to start zstd: ${error.message}`))
      return
    }

    let buffer = ''
    let stderr = ''
    let failure = null
    let settled = false
    let lines = 0
    let bytes = 0

    const consume = (raw) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.trim() === '') return
      lines += 1
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (lineBytes > maxLineBytes) {
        throw cliError(
          'LINE_TOO_LARGE',
          `decompressed line ${lines} is ${lineBytes} bytes; limit is ${maxLineBytes}`,
        )
      }
      onLine(line, lines)
    }

    const fail = (error) => {
      if (failure !== null) return
      failure = error
      try {
        child.kill('SIGKILL')
      } catch {
        // The process may already have exited; close will report the failure.
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (failure !== null) return
      bytes += Buffer.byteLength(chunk, 'utf8')
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const raw = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          consume(raw)
        } catch (error) {
          fail(error)
          return
        }
      }
      // Any line with more characters than the byte limit necessarily also
      // exceeds it; this bounds the pending buffer before the newline arrives.
      if (buffer.length > maxLineBytes) {
        fail(
          cliError(
            'LINE_TOO_LARGE',
            `decompressed line ${lines + 1} exceeds ${maxLineBytes} bytes without a newline`,
          ),
        )
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderr.length >= STDERR_CAP_BYTES) return
      stderr += chunk.slice(0, STDERR_CAP_BYTES - stderr.length)
    })

    child.on('error', (error) => {
      fail(cliError('ZSTD_SPAWN_FAILED', `failed to start zstd at ${zstdBin}: ${error.message}`))
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true

      if (failure === null && buffer.length > 0) {
        try {
          consume(buffer)
        } catch (error) {
          failure = error
        }
        buffer = ''
      }

      if (failure !== null) {
        reject(failure)
        return
      }
      if (code !== 0) {
        const detail = firstLine(stderr)
        reject(
          cliError(
            'ZSTD_FAILED',
            `zstd exited with ${signal === null ? `code ${code}` : `signal ${signal}`}${
              detail === '' ? '' : `: ${detail}`
            }`,
          ),
        )
        return
      }
      resolvePromise({ lines, bytes })
    })
  })
}

function formatValue(value) {
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function mismatch(kind, expected, actual, detail) {
  return {
    kind,
    ok: false,
    expected,
    actual,
    message: detail ?? `${kind}: expected ${formatValue(expected)}, got ${formatValue(actual)}`,
  }
}

/**
 * Turn CLI expectations into explicit, machine-readable assertions.
 * This is the only place that decides pass/fail; record parsing stays pure.
 */
export function evaluateExpectations(evidence, options) {
  const assertions = []

  if (options.expectSession !== null) {
    assertions.push(
      evidence.sessionId === options.expectSession
        ? {
            kind: 'session',
            ok: true,
            expected: options.expectSession,
            actual: evidence.sessionId,
          }
        : mismatch('session', options.expectSession, evidence.sessionId),
    )
  }

  if (options.expectOrigin !== null) {
    assertions.push(
      evidence.origin === options.expectOrigin
        ? {
            kind: 'origin',
            ok: true,
            expected: options.expectOrigin,
            actual: evidence.origin,
          }
        : mismatch('origin', options.expectOrigin, evidence.origin),
    )
  }

  if (options.expectDepth !== null) {
    assertions.push(
      evidence.depth === options.expectDepth
        ? {
            kind: 'depth',
            ok: true,
            expected: options.expectDepth,
            actual: evidence.depth,
          }
        : mismatch(
            'depth',
            options.expectDepth,
            evidence.depth,
            `expected delegationDepth ${options.expectDepth}, got ${
              evidence.depth === null ? 'missing' : evidence.depth
            }`,
          ),
    )
  }

  if (options.expectParent !== null) {
    assertions.push(
      evidence.parentSession === options.expectParent
        ? {
            kind: 'parent',
            ok: true,
            expected: options.expectParent,
            actual: evidence.parentSession,
          }
        : mismatch('parent', options.expectParent, evidence.parentSession),
    )
  }

  if (options.expectNoParent) {
    assertions.push(
      evidence.parentSession === null
        ? { kind: 'no_parent', ok: true, expected: null, actual: null }
        : mismatch(
            'no_parent',
            null,
            evidence.parentSession,
            `expected no parentSession, got ${evidence.parentSession}`,
          ),
    )
  }

  if (options.expectRoutes.length > 0) {
    const expectedRoutes = dedupe(
      options.expectRoutes.map((route) => `${route.provider}/${route.model}`),
    )
    const seenRoutes = evidence.routesSeen
    for (const route of expectedRoutes) {
      assertions.push(
        seenRoutes.includes(route)
          ? { kind: 'route', ok: true, expected: route, actual: seenRoutes }
          : mismatch(
              'route',
              route,
              seenRoutes,
              `expected request route ${route}; saw ${
                seenRoutes.length === 0 ? '(none)' : seenRoutes.join(', ')
              }`,
            ),
      )
    }
    for (const route of seenRoutes) {
      if (!expectedRoutes.includes(route)) {
        assertions.push(
          mismatch(
            'route_unexpected',
            expectedRoutes,
            route,
            `request used route ${route} outside the expected set: ${expectedRoutes.join(', ')}`,
          ),
        )
      }
    }
  }

  if (options.expectEffort !== null) {
    const values = dedupe(evidence.requests.map((request) => request.reasoningEffort))
    const ok =
      evidence.requests.length > 0 &&
      values.length === 1 &&
      values[0] === options.expectEffort
    assertions.push(
      ok
        ? {
            kind: 'effort',
            ok: true,
            expected: options.expectEffort,
            actual: values[0],
          }
        : mismatch(
            'effort',
            options.expectEffort,
            values,
            `expected request effort ${options.expectEffort}, got ${values
              .map((value) => value ?? 'missing')
              .join(', ')}`,
          ),
    )
  }

  if (options.expectNoParentEffort) {
    // `adapterDefaults.reasoningEffort=true` means the resolved effort came from
    // the adapter/worker default, not from an explicit (possibly inherited
    // parent) selection. An absent effort also cannot be a parent effort.
    const offenders = evidence.requests.filter(
      (request) =>
        !(request.adapterDefaults.reasoningEffort === true || request.reasoningEffort === null),
    )
    assertions.push(
      offenders.length === 0
        ? {
            kind: 'no_parent_effort',
            ok: true,
            expected: 'adapter-default effort or no effort',
            actual: 'ok',
          }
        : mismatch(
            'no_parent_effort',
            'adapter-default effort or no effort',
            offenders.map(
              (request) =>
                `${request.provider}/${request.model}:${request.reasoningEffort ?? 'missing'}`,
            ),
            `explicit effort not marked as an adapter default: ${offenders
              .map((request) => `${request.provider}/${request.model}:${request.reasoningEffort}`)
              .join(', ')}`,
          ),
    )
  }

  if (options.expectTools.length > 0) {
    const names = evidence.tools?.names ?? []
    for (const name of dedupe(options.expectTools)) {
      assertions.push(
        names.includes(name)
          ? { kind: 'tool', ok: true, expected: name, actual: `${names.length} tools` }
          : mismatch(
              'tool',
              name,
              `${names.length} tools`,
              `tool ${JSON.stringify(name)} not present in the request header tool schema summary`,
            ),
      )
    }
  }

  return assertions
}

function buildEvidence({ file, state, options }) {
  const requests = state.requestHeaders
  const primary = requests[0]
  const routesSeen = dedupe(requests.map((request) => `${request.provider}/${request.model}`))
  const toolHashes = dedupe(
    requests.map((request) => request.tools?.schemaSha256).filter((hash) => hash !== undefined),
  )

  const evidence = {
    ok: true,
    file,
    session: state.session,
    sessionId: state.session.sessionId,
    origin: state.session.origin,
    depth: state.session.depth,
    parentSession: state.session.parentSession,
    route: {
      provider: primary.provider,
      model: primary.model,
      reasoningEffort: primary.reasoningEffort,
      adapterDefaultEffort: primary.adapterDefaults.reasoningEffort === true,
    },
    requests: requests.map((request) => ({
      seq: request.seq,
      provider: request.provider,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      maxTokens: request.maxTokens,
      adapterDefaults: request.adapterDefaults,
      toolCount: request.tools?.count ?? 0,
      toolSchemaSha256: request.tools?.schemaSha256 ?? null,
    })),
    routesSeen,
    adapterDefaults: primary.adapterDefaults,
    modelSelectionPolicy:
      state.policy === null
        ? null
        : {
            allowedModels: state.policy.allowedModels,
            invalidEntries: state.policy.invalidEntries,
          },
    allowedModels: state.policy?.allowedModels ?? [],
    tools: primary.tools,
    toolSetVariants: toolHashes.length,
    stats: {
      lines: state.stats.lines,
      decompressedBytes: state.stats.decompressedBytes,
      sessionRecords: state.sessionRecords,
      requestHeaders: requests.length,
      modelSelectionPolicyRecords: state.policyRecords,
    },
    assertions: [],
    failures: [],
  }

  evidence.assertions = evaluateExpectations(evidence, options)
  evidence.failures = evidence.assertions.filter((assertion) => !assertion.ok)
  evidence.ok = evidence.failures.length === 0
  return evidence
}

export async function analyzeSession(options) {
  const file = resolve(options.file)

  let fileStat
  try {
    fileStat = statSync(file)
  } catch (error) {
    throw cliError(
      'FILE_NOT_FOUND',
      `cannot read session file ${file}: ${error.code ?? error.message}`,
    )
  }
  if (!fileStat.isFile()) {
    throw cliError('FILE_NOT_FILE', `session path is not a regular file: ${file}`)
  }
  if (fileStat.size === 0) {
    throw cliError('EMPTY_FILE', `session file is empty: ${file}`)
  }

  const zstdBin = options.zstdBin ?? DEFAULT_ZSTD_BIN
  try {
    if (!statSync(zstdBin).isFile()) throw new Error('not a regular file')
    accessSync(zstdBin, constants.X_OK)
  } catch {
    throw cliError(
      'ZSTD_NOT_FOUND',
      `zstd executable not found or not executable at ${zstdBin}; install zstd (expected ${DEFAULT_ZSTD_BIN}) or pass --zstd-bin <path>`,
    )
  }

  const state = {
    session: null,
    sessionRecords: 0,
    requestHeaders: [],
    policy: null,
    policyRecords: 0,
    stats: { lines: 0, decompressedBytes: 0 },
  }

  const stream = await readZstdLines({
    file,
    zstdBin,
    maxLineBytes: DEFAULT_MAX_LINE_BYTES,
    onLine: (line, lineNumber) => consumeLine(line, lineNumber, state),
  })
  state.stats.lines = stream.lines
  state.stats.decompressedBytes = stream.bytes

  if (state.session === null) {
    throw cliError('SESSION_RECORD_MISSING', 'no "session" record found in the decompressed JSONL')
  }
  if (state.requestHeaders.length === 0) {
    throw cliError(
      'REQUEST_HEADER_MISSING',
      'no "request/header" record found; cannot verify the actual route/effort',
    )
  }

  return buildEvidence({ file, state, options })
}

function emitError(file, error) {
  const code = isNonEmptyString(error?.code) ? error.code : 'UNEXPECTED'
  const message = error instanceof Error ? error.message : String(error)
  const evidence = {
    ok: false,
    file,
    error: { code, message },
    sessionId: null,
    origin: null,
    depth: null,
    parentSession: null,
    route: null,
    requests: [],
    adapterDefaults: null,
    modelSelectionPolicy: null,
    allowedModels: [],
    tools: null,
    stats: null,
    assertions: [],
    failures: [{ kind: 'error', code, message }],
  }
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
  process.stderr.write(`[e2e-session-assert] ${code}: ${message}\n`)
  process.exitCode = 1
}

async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    emitError(null, error)
    return
  }

  if (options.help) {
    process.stdout.write(USAGE)
    return
  }

  let evidence
  try {
    evidence = await analyzeSession(options)
  } catch (error) {
    emitError(options.file, error)
    return
  }

  process.stdout.write(`${JSON.stringify(evidence, null, options.compact ? 0 : 2)}\n`)
  if (!evidence.ok) {
    for (const failure of evidence.failures.slice(0, 20)) {
      process.stderr.write(`[e2e-session-assert] FAIL ${failure.kind}: ${failure.message}\n`)
    }
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] === undefined ? null : resolve(process.argv[1])
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  await main()
}
