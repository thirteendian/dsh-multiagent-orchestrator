/**
 * Bounded evidence tools for a root agent.
 *
 * `code_probe` reads a small, high-signal slice of the workspace through
 * `scope.fs` / `scope.subprocess`; `verify` runs one command through
 * `scope.subprocess` and reports the exit code plus a bounded failure summary.
 * Neither tool bypasses the sandbox with `node:fs` or `node:child_process`.
 *
 * Registration is intentionally scope-local: the caller passes the root
 * agent's `agent.ctx` so both tools are visible to that agent (and its scoped
 * view) only. `registerProbeVerifyTools` returns a synchronous disposer.
 *
 * Full probe results are only spilled through an explicit `deps.spill` sink;
 * the default is to report what was omitted instead of inventing a file path.
 * `verify` relies on the subprocess service's own selected-output spill files.
 */

import path from 'node:path'

import { requireSessionWorkspace } from '../session-workspace.js'

export const PROBE_VERIFY_TOOL_NAMES = Object.freeze(['code_probe', 'verify'])

const MIN_BUDGET_BYTES = 8 * 1024
const MAX_BUDGET_BYTES = 16 * 1024
const DEFAULT_BUDGET_BYTES = 12 * 1024
const MAX_READ_BYTES = 512 * 1024
const MAX_MATCH_LINE_BYTES = 400
const MAX_SCAN_FILES = 2000
const MAX_SCAN_DEPTH = 10
const COLLECT_BYTES = 128 * 1024
const SPILL_BYTES = 8 * 1024 * 1024
const MAX_DIRECTORY_ENTRIES = 200
const DEFAULT_TIMEOUT_MS = 120 * 1000
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_GRACE_MS = 3000
const STDOUT_TAIL_BYTES = 5 * 1024
const STDERR_TAIL_BYTES = 5 * 1024
const FAILURE_SUMMARY_BYTES = 2 * 1024

const PROBE_KINDS = Object.freeze(['read', 'grep', 'glob', 'git-diff', 'outline'])

/** Directories whose contents are noisy for an evidence probe. */
const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cache',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'dist',
  'build',
  'node_modules',
])

const OUTLINE_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\b/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/,
  /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/,
  /^#{1,6}\s+\S/,
  /^\s*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/,
]

const FAILURE_LINE = /error|failed|failure|not ok|assert|exception|cannot|unable|enoent|eacces|npm ERR!|✗/i

function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

function truncateUtf8(text, maxBytes) {
  const source = String(text ?? '')
  const total = byteLength(source)
  if (total <= maxBytes) return { text: source, omittedBytes: 0, truncated: false }
  let low = 0
  let high = source.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (byteLength(source.slice(0, mid)) <= maxBytes) low = mid
    else high = mid - 1
  }
  let cut = low
  if (cut > 0) {
    const previous = source.charCodeAt(cut - 1)
    if (previous >= 0xd800 && previous <= 0xdbff) cut -= 1
  }
  if (cut < source.length) {
    const next = source.charCodeAt(cut)
    if (next >= 0xdc00 && next <= 0xdfff) cut -= 1
  }
  const kept = source.slice(0, Math.max(0, cut))
  return {
    text: kept,
    omittedBytes: total - byteLength(kept),
    truncated: true,
  }
}

function tailUtf8(text, maxBytes) {
  const source = String(text ?? '')
  const total = byteLength(source)
  if (total <= maxBytes) return { text: source, omittedBytes: 0, truncated: false }
  let low = 0
  let high = source.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (byteLength(source.slice(mid)) <= maxBytes) high = mid
    else low = mid + 1
  }
  let start = low
  if (start < source.length) {
    const code = source.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
  }
  const kept = source.slice(start)
  return {
    text: kept,
    omittedBytes: total - byteLength(kept),
    truncated: true,
  }
}

function limitLines(lines, maxBytes) {
  const kept = []
  let bytes = 0
  let omitted = 0
  for (const line of lines) {
    const size = byteLength(line) + 1
    if (bytes + size <= maxBytes) {
      kept.push(line)
      bytes += size
    } else {
      omitted += 1
    }
  }
  return { text: kept.join('\n'), omitted }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`)
  }
  return value
}

function clampInteger(value, fallback, min, max) {
  if (!Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function now(deps) {
  return typeof deps.now === 'function' ? deps.now() : Date.now()
}

function loggerOf(scope, deps) {
  const logger = deps.logger ?? scope?.logger
  return logger !== null && typeof logger === 'object' ? logger : undefined
}

function serviceOf(scope, deps, name) {
  const injected = deps[name]
  const service = injected ?? scope?.[name]
  if (service === null || service === undefined || typeof service !== 'object') {
    throw new Error(
      `code_probe/verify require the "${name}" service: pass scope.${name} or deps.${name}`,
    )
  }
  return service
}

function describeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function lineOf(text, limit = MAX_MATCH_LINE_BYTES) {
  return truncateUtf8(String(text).trim(), limit).text
}

function displayLeaf(target) {
  const display = String(target?.displayPath ?? target?.targetKey ?? 'target')
  const pieces = display.split(/[\\/]/)
  return pieces[pieces.length - 1] || display
}

function buildSearchRegex(query) {
  try {
    return new RegExp(query, 'i')
  } catch {
    // An invalid regular expression is still a useful literal probe.
    return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  }
}

function globToRegExp(glob) {
  let pattern = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1
        if (glob[index + 1] === '/') {
          index += 1
          pattern += '(?:.*/)?'
        } else {
          pattern += '.*'
        }
      } else {
        pattern += '[^/]*'
      }
    } else if (char === '?') {
      pattern += '[^/]'
    } else if (char === '/') {
      pattern += '/'
    } else {
      pattern += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${pattern}$`)
}

function resolveBudget(value) {
  const requested = Number.isInteger(value) ? value : DEFAULT_BUDGET_BYTES
  return Math.min(MAX_BUDGET_BYTES, Math.max(MIN_BUDGET_BYTES, requested))
}

function resolveTimeout(value, deps) {
  const requested = Number.isInteger(value) ? value : (deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS)
  return clampInteger(requested, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
}

function workspaceOf(exec, scope, deps) {
  // `deps.cwd` is a test seam / explicit internal override only. Production
  // resolves the Session workspace from the executing agent; it never falls
  // back to the Host process cwd.
  if (typeof deps.cwd === 'string' && deps.cwd.length > 0) return deps.cwd
  return requireSessionWorkspace(exec?.agent, scope ?? exec?.agent?.ctx, 'code_probe/verify')
}

function absoluteTargetPath(workspace, target) {
  return path.isAbsolute(target) ? target : path.resolve(workspace, target)
}

async function resolveTarget(fs, workspace, target, signal) {
  if (typeof fs.resolve !== 'function') throw new Error('scope.fs.resolve is required')
  return fs.resolve(absoluteTargetPath(workspace, target), signal === undefined ? {} : { signal })
}

async function resolveCwd(fs, workspace, requested, signal) {
  const target = await resolveTarget(fs, workspace, requested ?? '.', signal)
  const processPath = typeof fs.processPath === 'function' ? fs.processPath(target) : undefined
  const cwd = typeof processPath === 'string' && processPath.length > 0
    ? processPath
    : target?.displayPath
  if (typeof cwd !== 'string' || cwd.length === 0 || !path.isAbsolute(cwd)) {
    throw new Error(`could not resolve an absolute process path for cwd "${requested ?? workspace}"`)
  }
  return cwd
}

async function writeSpill(deps, name, content) {
  const sink = deps.spill
  if (typeof sink === 'function') {
    return normalizeSpillPath(await sink({ name, content }))
  }
  if (sink !== null && typeof sink === 'object' && typeof sink.write === 'function') {
    return normalizeSpillPath(await sink.write({ name, content }))
  }
  return undefined
}

function normalizeSpillPath(value) {
  if (typeof value === 'string' && value.length > 0) return value
  if (value !== null && typeof value === 'object' && typeof value.path === 'string' && value.path) {
    return value.path
  }
  return undefined
}

function spillName(tool, target, deps) {
  const safe = String(target ?? 'probe').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  return `${tool}-${(safe || 'probe').slice(0, 60)}-${now(deps)}.txt`
}

function combineNotes(...notes) {
  const kept = notes.filter((note) => typeof note === 'string' && note.length > 0)
  return kept.length > 0 ? kept.join('; ') : undefined
}

async function readFileBounded(fs, target, signal) {
  const text = await fs.readText(target, signal)
  const bounded = truncateUtf8(text, MAX_READ_BYTES)
  return { text: bounded.text, truncated: bounded.truncated }
}

async function collectFiles(fs, root, info, options) {
  if (info?.type !== 'directory') {
    return { files: [{ target: root, rel: displayLeaf(root) }], truncated: false }
  }
  const files = []
  const queue = [{ target: root, rel: '', depth: 0 }]
  let truncated = false
  while (queue.length > 0) {
    if (files.length >= options.maxFiles) {
      truncated = true
      break
    }
    const current = queue.shift()
    let entries
    try {
      entries = await fs.listDir(current.target, options.signal)
    } catch (error) {
      if (options.signal?.aborted) throw error
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (files.length >= options.maxFiles) {
        truncated = true
        break
      }
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name
      if (entry.type === 'directory') {
        if (current.depth >= options.maxDepth) {
          truncated = true
        } else if (!IGNORED_DIRECTORIES.has(entry.name)) {
          queue.push({ target: entry.target, rel, depth: current.depth + 1 })
        }
      } else if (entry.type === 'file') {
        files.push({ target: entry.target, rel })
      }
    }
  }
  return { files, truncated }
}

function outlineLines(lines) {
  const outline = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (OUTLINE_PATTERNS.some((pattern) => pattern.test(line))) {
      outline.push(`${index + 1}: ${lineOf(line)}`)
    }
  }
  return outline
}

function probeResult(fields) {
  return {
    kind: fields.kind,
    target: fields.target,
    found: fields.found !== false,
    text: fields.text ?? '',
    truncated: fields.truncated === true,
    omittedBytes: Number.isInteger(fields.omittedBytes) ? fields.omittedBytes : 0,
    omittedItems: Number.isInteger(fields.omittedItems) ? fields.omittedItems : 0,
    scannedFiles: Number.isInteger(fields.scannedFiles) ? fields.scannedFiles : 0,
    matchedItems: Number.isInteger(fields.matchedItems) ? fields.matchedItems : 0,
    ...(fields.code !== undefined ? { code: fields.code } : {}),
    ...(fields.spillPath !== undefined ? { spillPath: fields.spillPath } : {}),
    ...(fields.note !== undefined ? { note: fields.note } : {}),
  }
}

async function executeCodeProbe(args, exec, scope, deps) {
  const kind = args.kind === undefined ? 'read' : args.kind
  if (!PROBE_KINDS.includes(kind)) {
    throw new TypeError(`kind must be one of ${PROBE_KINDS.join(', ')}`)
  }
  const target = requireString(args.target, 'target')
  const budgetBytes = resolveBudget(args.budgetBytes)
  const signal = exec?.signal
  if (signal?.aborted) throw signal.reason ?? new Error('code_probe aborted')

  const fs = serviceOf(scope, deps, 'fs')
  const workspace = workspaceOf(exec, scope, deps)
  if (kind === 'git-diff') {
    return executeGitDiff({ target, budgetBytes, scope, deps, signal, workspace })
  }

  const resolved = await resolveTarget(fs, workspace, target, signal)
  const info = await fs.stat(resolved, signal)
  if (info === undefined) {
    return probeResult({
      kind,
      target,
      found: false,
      text: `target not found: ${target}`,
      note: 'scope.fs could not stat this target',
    })
  }

  if (kind === 'read' || kind === 'outline') {
    if (info.type === 'directory') {
      if (kind === 'outline') {
        return probeResult({
          kind,
          target,
          found: true,
          text: `${target} is a directory; outline reads a regular file `
            + '(use kind "read" for a one-level listing, or "grep"/"glob" to search files)',
          note: 'outline requires a regular file',
        })
      }
      return readDirectoryListing(fs, target, resolved, signal)
    }
    if (info.type !== 'file') {
      return probeResult({
        kind,
        target,
        found: true,
        text: `${target} is a ${info.type}; only regular files can be read`,
        note: 'read requires a regular file or a directory',
      })
    }
    const raw = await fs.readText(resolved, signal)
    const lines = String(raw).split(/\r?\n/)
    const fullLines = kind === 'outline'
      ? outlineLines(lines)
      : lines.map((line, index) => `${index + 1}: ${lineOf(line)}`)
    const fullText = fullLines.join('\n')
    const limited = limitLines(fullLines, budgetBytes)
    const truncated = limited.omitted > 0
    const spillPath = truncated
      ? await spillProbe(deps, scope, { target, fullText })
      : undefined
    return probeResult({
      kind,
      target,
      found: true,
      text: limited.text || (kind === 'outline' ? '(no outline symbols found)' : ''),
      truncated,
      omittedBytes: truncated ? byteLength(fullText) - byteLength(limited.text) : 0,
      omittedItems: limited.omitted,
      scannedFiles: 1,
      matchedItems: kind === 'outline' ? fullLines.length : 0,
      ...(spillPath !== undefined ? { spillPath } : {}),
      note: combineNotes(
        truncated && spillPath === undefined
          ? 'full result omitted: no spill sink was injected'
          : undefined,
        kind === 'outline' && fullLines.length === 0 ? 'no outline symbols matched' : undefined,
      ),
    })
  }

  const query = requireString(args.query, 'query')
  const scanned = await collectFiles(fs, resolved, info, {
    signal,
    maxFiles: deps.maxFiles ?? MAX_SCAN_FILES,
    maxDepth: deps.maxDepth ?? MAX_SCAN_DEPTH,
  })
  const matcher = kind === 'grep' ? buildSearchRegex(query) : globToRegExp(query)
  const matches = []
  let truncatedFiles = 0
  for (const file of scanned.files) {
    if (signal?.aborted) throw signal.reason ?? new Error('code_probe aborted')
    if (kind === 'glob') {
      if (matcher.test(file.rel)) matches.push(file.rel)
      continue
    }
    let read
    try {
      read = await readFileBounded(fs, file.target, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      continue
    }
    if (read.truncated) truncatedFiles += 1
    const lines = read.text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      if (!matcher.test(lines[index])) continue
      matches.push(`${file.rel}:${index + 1}: ${lineOf(lines[index])}`)
    }
  }
  const fullText = matches.join('\n')
  const limited = limitLines(matches, budgetBytes)
  const truncated = limited.omitted > 0 || scanned.truncated
  const spillPath = limited.omitted > 0
    ? await spillProbe(deps, scope, { target, fullText })
    : undefined
  return probeResult({
    kind,
    target,
    found: true,
    text: limited.text || '(no matches)',
    truncated,
    omittedBytes: limited.omitted > 0 ? byteLength(fullText) - byteLength(limited.text) : 0,
    omittedItems: limited.omitted,
    scannedFiles: scanned.files.length,
    matchedItems: matches.length,
    ...(spillPath !== undefined ? { spillPath } : {}),
    note: combineNotes(
      scanned.truncated ? `scan stopped at ${scanned.files.length} file(s)` : undefined,
      truncatedFiles > 0 ? `${truncatedFiles} file(s) exceeded the ${MAX_READ_BYTES}-byte read cap` : undefined,
      limited.omitted > 0 && spillPath === undefined
        ? 'additional matches omitted: no spill sink was injected'
        : undefined,
    ),
  })
}

async function readDirectoryListing(fs, target, resolved, signal) {
  if (typeof fs.listDir !== 'function') {
    return probeResult({
      kind: 'read',
      target,
      found: false,
      code: 'FS_LISTDIR_UNAVAILABLE',
      text: `cannot list ${target}: scope.fs.listDir is unavailable`,
      note: 'the fs service cannot enumerate directories',
    })
  }
  const entries = await fs.listDir(resolved, signal)
  const sorted = [...entries].sort((left, right) => String(left.name).localeCompare(String(right.name)))
  const kept = sorted.slice(0, MAX_DIRECTORY_ENTRIES)
  const truncated = sorted.length > kept.length
  const text = kept
    .map((entry) => `${entry.type === 'directory' ? 'dir ' : entry.type === 'file' ? 'file' : (entry.type ?? 'entry')} ${entry.name}`)
    .join('\n')
  return probeResult({
    kind: 'read',
    target,
    found: true,
    text: text || '(empty directory)',
    truncated,
    omittedItems: sorted.length - kept.length,
    scannedFiles: sorted.length,
    matchedItems: kept.length,
    note: combineNotes(
      truncated ? `directory listing stopped at ${MAX_DIRECTORY_ENTRIES} entries` : undefined,
      sorted.length === 0 ? 'directory is empty' : undefined,
    ),
  })
}

async function spillProbe(deps, scope, { target, fullText }) {
  if (byteLength(fullText) === 0) return undefined
  try {
    return await writeSpill(deps, spillName('code-probe', target, deps), fullText)
  } catch (error) {
    const logger = loggerOf(scope, deps)
    logger?.warn?.('code_probe: spill write failed', error)
    return undefined
  }
}

async function executeGitDiff({ target, budgetBytes, scope, deps, signal, workspace }) {
  const fs = serviceOf(scope, deps, 'fs')
  const cwd = await resolveCwd(fs, workspace, undefined, signal)
  const argv = ['git', 'diff', '--no-color', '--no-ext-diff']
  if (target !== '.' && target !== './') argv.push('--', target)
  const run = await runCommand({
    scope,
    deps,
    argv,
    cwd,
    timeoutMs: resolveTimeout(undefined, { ...deps, defaultTimeoutMs: deps.gitTimeoutMs ?? 30 * 1000 }),
    signal,
  })
  const source = run.stdout.text.length > 0 ? run.stdout.text : run.stderr.text
  const limited = truncateUtf8(source, budgetBytes)
  const spillPath = run.stdout.spillPath ?? run.stderr.spillPath
  return probeResult({
    kind: 'git-diff',
    target,
    found: true,
    text: limited.text || '(no diff output)',
    truncated: limited.truncated || run.stdout.lossy || run.stderr.lossy,
    omittedBytes: limited.omittedBytes,
    scannedFiles: 0,
    matchedItems: 0,
    ...(spillPath !== undefined ? { spillPath } : {}),
    note: combineNotes(
      run.exitCode !== 0 ? `git diff exited ${run.exitCode === null ? 'null' : run.exitCode}` : undefined,
      run.timedOut ? 'git diff timed out' : undefined,
      run.aborted ? 'git diff aborted' : undefined,
      run.error,
      limited.truncated ? 'diff text truncated' : undefined,
    ),
  })
}

function readCollected(reader) {
  if (reader === null || reader === undefined || typeof reader.readFrom !== 'function') {
    return { text: '', totalBytes: 0, lossy: false, omittedBytes: 0 }
  }
  try {
    const read = reader.readFrom(0)
    const text = typeof read?.text === 'string' ? read.text : ''
    const totalBytes = Number.isInteger(read?.nextOffset) ? read.nextOffset : byteLength(text)
    return {
      text,
      totalBytes,
      lossy: read?.lossy === true,
      omittedBytes: Math.max(0, totalBytes - byteLength(text)),
      ...(typeof read?.spillPath === 'string' ? { spillPath: read.spillPath } : {}),
    }
  } catch {
    return { text: '', totalBytes: 0, lossy: false, omittedBytes: 0 }
  }
}

async function runCommand({ scope, deps, argv, cwd, timeoutMs, signal }) {
  const subprocess = serviceOf(scope, deps, 'subprocess')
  const controller = new AbortController()
  const startedAt = now(deps)
  let timedOut = false
  let outerAborted = signal?.aborted === true

  const abortWith = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason)
  }
  const onOuterAbort = () => {
    outerAborted = true
    abortWith(signal.reason)
  }
  if (signal?.aborted) onOuterAbort()
  else signal?.addEventListener?.('abort', onOuterAbort, { once: true })

  const aborted = new Promise((resolve) => {
    if (controller.signal.aborted) resolve()
    else controller.signal.addEventListener('abort', () => resolve(), { once: true })
  })

  const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout
  const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout
  let timer
  if (!controller.signal.aborted) {
    timer = setTimer(() => {
      timedOut = true
      abortWith(new Error(`command timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  }

  let handle
  let spawnError
  try {
    if (controller.signal.aborted && !timedOut) {
      // The caller aborted before dispatch: do not start a process.
    } else {
      handle = subprocess.spawn({
        argv,
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: COLLECT_BYTES, spill: { maxBytes: SPILL_BYTES } },
          stderr: { maxBytes: COLLECT_BYTES, spill: { maxBytes: SPILL_BYTES } },
        },
        graceMs: deps.graceMs ?? DEFAULT_GRACE_MS,
        signal: controller.signal,
        ...(deps.env !== undefined ? { env: deps.env } : {}),
      })
    }
  } catch (error) {
    spawnError = error
  }

  let outcome
  let waitError
  if (handle !== undefined) {
    const done = Promise.resolve(handle.done).then(
      (value) => ({ type: 'exit', value }),
      (error) => ({ type: 'error', error }),
    )
    const winner = await Promise.race([done, aborted.then(() => ({ type: 'abort' }))])
    if (winner.type === 'abort') {
      try {
        await handle.terminate?.()
      } catch {
        // Termination failure is reported through the wait result when one exists.
      }
      const settled = await Promise.race([
        done,
        new Promise((resolve) => setTimeout(resolve, 250)),
      ])
      if (settled?.type === 'exit') outcome = settled.value
      else if (settled?.type === 'error') waitError = settled.error
    } else if (winner.type === 'exit') {
      outcome = winner.value
    } else {
      waitError = winner.error
    }
  }

  if (timer !== undefined) clearTimer(timer)
  signal?.removeEventListener?.('abort', onOuterAbort)

  const stdout = readCollected(handle?.collected?.stdout)
  const stderr = readCollected(handle?.collected?.stderr)
  const error = spawnError !== undefined
    ? describeError(spawnError)
    : waitError !== undefined
      ? describeError(waitError)
      : undefined

  return {
    exitCode: Number.isInteger(outcome?.exitCode) ? outcome.exitCode : null,
    signal: typeof outcome?.signal === 'string' ? outcome.signal : null,
    timedOut,
    aborted: outerAborted && !timedOut,
    durationMs: Math.max(0, Math.round(now(deps) - startedAt)),
    stdout,
    stderr,
    ...(error !== undefined ? { error } : {}),
  }
}

function summarizeFailure(stdout, stderr, exitCode, extras) {
  if (extras.timedOut) return `command timed out after ${extras.timeoutMs}ms`
  if (extras.aborted) return 'command aborted'
  if (extras.error !== undefined) return extras.error
  if (exitCode === 0) return ''
  const lines = []
  const seen = new Set()
  for (const source of [stderr, stdout]) {
    for (const line of String(source).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || trimmed.length > 500) continue
      if (!FAILURE_LINE.test(trimmed)) continue
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      lines.push(trimmed)
      if (lines.length >= 8) return truncateUtf8(lines.join('\n'), FAILURE_SUMMARY_BYTES).text
    }
  }
  if (lines.length > 0) return truncateUtf8(lines.join('\n'), FAILURE_SUMMARY_BYTES).text
  const fallback = tailUtf8(String(stderr || stdout).trim(), 1000)
  return fallback.text || `command exited with code ${exitCode === null ? 'null' : exitCode}`
}

async function executeVerify(args, exec, scope, deps) {
  const command = requireString(args.command, 'command')
  const timeoutMs = resolveTimeout(args.timeoutMs, deps)
  const signal = exec?.signal
  const fs = serviceOf(scope, deps, 'fs')
  const workspace = workspaceOf(exec, scope, deps)
  // Resolve cwd even for an already-aborted call; runCommand then reports the
  // abort without starting a process, so the result keeps timedOut/aborted.
  const cwd = await resolveCwd(fs, workspace, args.cwd, signal?.aborted ? undefined : signal)
  const platform = deps.platform ?? process.platform
  const argv = platform === 'win32'
    ? ['cmd.exe', '/d', '/s', '/c', command]
    : ['/bin/sh', '-c', command]

  const run = await runCommand({ scope, deps, argv, cwd, timeoutMs, signal })
  const failureSummary = summarizeFailure(run.stdout.text, run.stderr.text, run.exitCode, {
    timedOut: run.timedOut,
    aborted: run.aborted,
    error: run.error,
    timeoutMs,
  })
  const stdoutTail = tailUtf8(run.stdout.text, STDOUT_TAIL_BYTES)
  const stderrTail = tailUtf8(run.stderr.text, STDERR_TAIL_BYTES)
  const omittedBytes = run.stdout.omittedBytes + run.stderr.omittedBytes
    + stdoutTail.omittedBytes + stderrTail.omittedBytes

  return {
    command,
    cwd,
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    aborted: run.aborted,
    durationMs: run.durationMs,
    failureSummary,
    stdoutTail: stdoutTail.text,
    stderrTail: stderrTail.text,
    omittedBytes,
    ...(run.stdout.spillPath !== undefined ? { stdoutSpillPath: run.stdout.spillPath } : {}),
    ...(run.stderr.spillPath !== undefined ? { stderrSpillPath: run.stderr.spillPath } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    note: combineNotes(
      run.timedOut ? `timeoutMs=${timeoutMs}` : undefined,
      run.aborted ? 'aborted through the tool execution signal' : undefined,
      (run.stdout.lossy || run.stderr.lossy) && run.stdout.spillPath === undefined && run.stderr.spillPath === undefined
        ? 'collected output was lossy and no spill path was returned'
        : undefined,
      run.exitCode === 0 ? 'process exit code 0 is evidence, not acceptance' : undefined,
    ),
  }
}

function renderProbe(value) {
  const lines = [`code_probe ${value.kind}: ${value.target}`]
  if (!value.found) {
    lines.push(value.text || 'target not found')
    if (value.code) lines.push(`[code: ${value.code}]`)
    if (value.note) lines.push(`[note: ${value.note}]`)
    return lines.join('\n')
  }
  lines.push(value.text || '(no output)')
  if (value.code) lines.push(`[code: ${value.code}]`)
  if (value.truncated) {
    lines.push(`[truncated: ${value.omittedItems} item(s), ${value.omittedBytes} byte(s) omitted]`)
  }
  if (value.spillPath) lines.push(`[full result: ${value.spillPath}]`)
  if (value.note) lines.push(`[note: ${value.note}]`)
  if (value.scannedFiles > 0 || value.matchedItems > 0) {
    lines.push(`[scanned ${value.scannedFiles} file(s); ${value.matchedItems} match(es)]`)
  }
  return lines.join('\n')
}

function renderVerify(value) {
  const status = [
    `exitCode: ${value.exitCode === null ? 'null' : value.exitCode}`,
    value.signal ? `signal: ${value.signal}` : undefined,
    value.timedOut ? 'timed out' : undefined,
    value.aborted ? 'aborted' : undefined,
    `${value.durationMs}ms`,
  ].filter(Boolean).join(', ')
  const lines = [`verify: ${value.command}`, status]
  if (value.error) lines.push(`error: ${value.error}`)
  if (value.failureSummary) lines.push(`failure summary:\n${value.failureSummary}`)
  if (value.stdoutTail) lines.push(`stdout tail:\n${value.stdoutTail}`)
  if (value.stderrTail) lines.push(`stderr tail:\n${value.stderrTail}`)
  if (value.stdoutSpillPath) lines.push(`stdout spill: ${value.stdoutSpillPath}`)
  if (value.stderrSpillPath) lines.push(`stderr spill: ${value.stderrSpillPath}`)
  if (value.note) lines.push(`note: ${value.note}`)
  return lines.join('\n')
}

const PROBE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: {
      type: 'string',
      description: 'File or directory to inspect, relative to the workspace or absolute.',
    },
    query: {
      type: 'string',
      description: 'Regular expression for grep, glob pattern for glob.',
    },
    kind: {
      type: 'string',
      enum: [...PROBE_KINDS],
      description: 'read (default) | grep | glob | git-diff | outline.',
    },
    budgetBytes: {
      type: 'integer',
      description: 'Bounded render budget: clamped to 8192..16384 bytes (default 12288).',
    },
  },
  required: ['target'],
}

const VERIFY_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: {
      type: 'string',
      description: 'Shell command to execute once, for example "node --test test/foo.test.js".',
    },
    cwd: {
      type: 'string',
      description: 'Working directory, relative to the workspace or absolute.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Timeout in milliseconds (100..600000, default 120000).',
    },
  },
  required: ['command'],
}

const PROBE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string' },
    target: { type: 'string' },
    found: { type: 'boolean' },
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    omittedBytes: { type: 'integer' },
    omittedItems: { type: 'integer' },
    scannedFiles: { type: 'integer' },
    matchedItems: { type: 'integer' },
    code: { type: 'string' },
    spillPath: { type: 'string' },
    note: { type: 'string' },
  },
  required: [
    'kind',
    'target',
    'found',
    'text',
    'truncated',
    'omittedBytes',
    'omittedItems',
    'scannedFiles',
    'matchedItems',
  ],
}

const VERIFY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string' },
    cwd: { type: 'string' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    aborted: { type: 'boolean' },
    durationMs: { type: 'integer' },
    failureSummary: { type: 'string' },
    stdoutTail: { type: 'string' },
    stderrTail: { type: 'string' },
    omittedBytes: { type: 'integer' },
    stdoutSpillPath: { type: 'string' },
    stderrSpillPath: { type: 'string' },
    error: { type: 'string' },
    note: { type: 'string' },
  },
  required: [
    'command',
    'cwd',
    'exitCode',
    'signal',
    'timedOut',
    'aborted',
    'durationMs',
    'failureSummary',
    'stdoutTail',
    'stderrTail',
    'omittedBytes',
  ],
}

function codeProbeDefinition(scope, deps) {
  return {
    name: 'code_probe',
    description: 'Read a small, high-signal slice of the workspace for root verification. '
      + 'Returns a bounded summary with omitted counts and a spill path when one is available; '
      + 'it never scans an unbounded tree silently.',
    parameters: PROBE_PARAMETERS,
    output: {
      schema: PROBE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderProbe(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return executeCodeProbe(args, exec, scope, deps)
    },
  }
}

function verifyDefinition(scope, deps) {
  return {
    name: 'verify',
    description: 'Run one shell command and return its exit code, a bounded failure summary, '
      + 'necessary output tails, and spill paths for the complete streams. '
      + 'A process exit is evidence only, not acceptance.',
    parameters: VERIFY_PARAMETERS,
    output: {
      schema: VERIFY_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderVerify(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return executeVerify(args, exec, scope, deps)
    },
  }
}

/**
 * Register `code_probe` and `verify` in the scope that owns the root agent.
 *
 * @param {object} scope - root `agent.ctx`; must expose `tools.register`.
 * @param {object} [deps] - optional test seams: `fs`, `subprocess`, `logger`,
 *   `now`, `setTimeout`, `clearTimeout`, `spill`, `cwd` (test-only workspace
 *   override; production uses `exec.agent`), `platform`, `env`,
 *   `graceMs`, `defaultTimeoutMs`, `gitTimeoutMs`, `maxFiles`, `maxDepth`.
 * @returns {() => void} synchronous, idempotent disposer.
 */
export function registerProbeVerifyTools(scope, deps = {}) {
  if (scope === null || typeof scope !== 'object') {
    throw new TypeError('registerProbeVerifyTools requires the root agent.ctx')
  }
  const tools = scope.tools
  if (tools === null || typeof tools !== 'object' || typeof tools.register !== 'function') {
    throw new TypeError('registerProbeVerifyTools requires scope.tools.register')
  }
  const disposers = []
  try {
    for (const create of [codeProbeDefinition, verifyDefinition]) {
      const registered = tools.register(create(scope, deps)) // dma:allow-model-tool: authorized P1 probe/verify registration
      disposers.push(typeof registered === 'function' ? registered : () => {})
    }
  } catch (error) {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        // Keep the registration failure as the one the caller sees.
      }
    }
    throw error
  }
  let disposed = false
  return function disposeProbeVerifyTools() {
    if (disposed) return
    disposed = true
    for (const dispose of [...disposers].reverse()) {
      dispose()
    }
  }
}
