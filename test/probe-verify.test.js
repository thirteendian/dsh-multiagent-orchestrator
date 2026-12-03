import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PROBE_VERIFY_TOOL_NAMES,
  registerProbeVerifyTools,
} from '../src/tools/probe-verify.js'

function signal() {
  return new AbortController().signal
}

/** Normalize a virtual path under /w, matching the real fs.resolve shape. */
function normalizePath(path, base = '/w') {
  const raw = String(path).startsWith('/') ? String(path) : `${base}/${path}`
  const parts = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * Minimal `ctx.fs` fixture: resolve/processPath/stat/readText/listDir over an
 * in-memory tree. It deliberately has no node:fs access.
 */
function makeFs(tree = {}) {
  const files = new Map()
  const directories = new Set(['/w', '/'])
  for (const [path, content] of Object.entries(tree)) {
    const absolute = normalizePath(path)
    files.set(absolute, String(content))
    let parent = absolute.slice(0, absolute.lastIndexOf('/')) || '/'
    while (parent !== '/') {
      directories.add(parent)
      parent = parent.slice(0, parent.lastIndexOf('/')) || '/'
    }
  }

  function entry(parent, name, type) {
    const targetKey = parent === '/' ? `/${name}` : `${parent}/${name}`
    return { name, type, target: { targetKey, displayPath: targetKey } }
  }

  return {
    async resolve(path, options = {}) {
      const absolute = normalizePath(path, options.cwd ?? '/w')
      return { targetKey: absolute, displayPath: absolute }
    },
    processPath(target) {
      return target.targetKey
    },
    async stat(target) {
      if (directories.has(target.targetKey)) return { type: 'directory', size: 0, version: '1' }
      if (files.has(target.targetKey)) {
        return { type: 'file', size: Buffer.byteLength(files.get(target.targetKey)), version: '1' }
      }
      return undefined
    },
    async readText(target) {
      if (!files.has(target.targetKey)) {
        const error = new Error(`not found: ${target.targetKey}`)
        error.code = 'FS_NOT_FOUND'
        throw error
      }
      return files.get(target.targetKey)
    },
    async listDir(target) {
      const parent = target.targetKey
      const prefix = parent === '/' ? '/' : `${parent}/`
      const names = new Map()
      for (const directory of directories) {
        if (!directory.startsWith(prefix) || directory === parent) continue
        const rest = directory.slice(prefix.length)
        if (rest.length > 0 && !rest.includes('/')) names.set(rest, 'directory')
      }
      for (const file of files.keys()) {
        if (!file.startsWith(prefix)) continue
        const rest = file.slice(prefix.length)
        if (rest.length > 0 && !rest.includes('/')) names.set(rest, 'file')
      }
      return [...names.entries()]
        .map(([name, type]) => entry(parent, name, type))
        .sort((left, right) => left.name.localeCompare(right.name))
    },
  }
}

/**
 * Minimal `ctx.subprocess` fixture with the real spawn spec / collected-reader
 * / done-handle shape. `hang` leaves `done` pending until terminate().
 */
function makeSubprocess(options = {}) {
  const calls = []
  const state = { terminated: 0 }
  return {
    calls,
    state,
    spawn(spec) {
      calls.push(spec)
      if (options.spawnError !== undefined) throw options.spawnError
      let resolveDone
      let rejectDone
      const done = new Promise((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      const stdout = options.stdout ?? ''
      const stderr = options.stderr ?? ''
      const handle = {
        collected: {
          stdout: {
            readFrom: () => ({
              text: stdout,
              nextOffset: Buffer.byteLength(stdout),
              lossy: options.lossy === true,
              ...(options.stdoutSpill ? { spillPath: options.stdoutSpill } : {}),
            }),
          },
          stderr: {
            readFrom: () => ({
              text: stderr,
              nextOffset: Buffer.byteLength(stderr),
              lossy: false,
              ...(options.stderrSpill ? { spillPath: options.stderrSpill } : {}),
            }),
          },
        },
        done,
        async terminate() {
          state.terminated += 1
          resolveDone({ exitCode: null, signal: 'SIGTERM' })
        },
        async waitForExit() {},
      }
      if (options.doneError !== undefined) {
        queueMicrotask(() => rejectDone(options.doneError))
      } else if (options.hang !== true) {
        queueMicrotask(() => resolveDone({
          exitCode: options.exitCode ?? 0,
          signal: options.signal ?? null,
        }))
      }
      return handle
    },
  }
}

function makeScope(fs, subprocess, options = {}) {
  const definitions = []
  let registrations = 0
  let unregistered = 0
  return {
    fs,
    subprocess,
    definitions,
    get unregistered() {
      return unregistered
    },
    tools: {
      register(definition) {
        registrations += 1
        if (options.failAt === registrations) throw new Error('registration failed')
        definitions.push(definition)
        return () => {
          unregistered += 1
        }
      },
    },
  }
}

function render(definition, value) {
  const parts = definition.output.render({}, value)
  assert.ok(Array.isArray(parts))
  assert.equal(parts[0].type, 'text')
  return parts[0].text
}

test('exports frozen names and registers both tools with a sync idempotent disposer', () => {
  assert.ok(Object.isFrozen(PROBE_VERIFY_TOOL_NAMES))
  assert.deepEqual([...PROBE_VERIFY_TOOL_NAMES], ['code_probe', 'verify'])

  const scope = makeScope(makeFs(), makeSubprocess())
  const dispose = registerProbeVerifyTools(scope)

  assert.equal(typeof dispose, 'function')
  assert.deepEqual(scope.definitions.map((definition) => definition.name), ['code_probe', 'verify'])
  assert.equal(scope.definitions[0].isConcurrencySafe({}), true, 'code_probe is read-only')
  assert.equal(scope.definitions[1].isConcurrencySafe({}), false, 'verify runs commands')

  dispose()
  dispose()
  assert.equal(scope.unregistered, 2)
})

test('code_probe read keeps the rendered result bounded and spills the full text', async () => {
  const content = Array.from(
    { length: 5000 },
    (_value, index) => `const value${index} = ${index}; // filler filler filler`,
  ).join('\n')
  const spills = []
  const scope = makeScope(makeFs({ 'big.js': content }), makeSubprocess())
  registerProbeVerifyTools(scope, {
    cwd: '/w',
    spill: async ({ name, content: full }) => {
      spills.push({ name, content: full })
      return '/tmp/code-probe-spill.txt'
    },
  })
  const probe = scope.definitions[0]

  const value = await probe.execute(
    { target: 'big.js', kind: 'read', budgetBytes: 8192 },
    { signal: signal() },
  )
  const text = render(probe, value)

  assert.equal(value.kind, 'read')
  assert.equal(value.found, true)
  assert.equal(value.truncated, true)
  assert.ok(value.omittedBytes > 0)
  assert.ok(value.omittedItems > 0)
  assert.ok(Buffer.byteLength(value.text) <= 8192, 'body stays inside the requested budget')
  assert.ok(Buffer.byteLength(text) <= 16 * 1024, 'render stays inside the hard cap')
  assert.equal(value.spillPath, '/tmp/code-probe-spill.txt')
  assert.equal(spills.length, 1)
  assert.ok(spills[0].name.startsWith('code-probe-big.js-'))
  assert.ok(spills[0].content.length > value.text.length)
})

test('code_probe reports omission when no safe spill sink is injected', async () => {
  const content = Array.from({ length: 2000 }, (_value, index) => `line ${index} ${'x'.repeat(30)}`).join('\n')
  const scope = makeScope(makeFs({ 'big.txt': content }), makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const value = await probe.execute({ target: 'big.txt', kind: 'read' }, { signal: signal() })

  assert.equal(value.truncated, true)
  assert.equal(value.spillPath, undefined)
  assert.match(value.note ?? '', /no spill sink/i)
  assert.match(render(probe, value), /omitted/)
})

test('code_probe grep and glob return locations without escaping the target', async () => {
  const scope = makeScope(makeFs({
    'src/a.js': 'const a = 1\n// TODO: fix this\n',
    'src/b.js': 'const b = 2\n',
    'node_modules/pkg/c.js': '// TODO: ignored\n',
  }), makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const grep = await probe.execute(
    { target: 'src', kind: 'grep', query: 'TODO' },
    { signal: signal() },
  )
  assert.equal(grep.matchedItems, 1)
  assert.equal(grep.scannedFiles, 2)
  assert.match(grep.text, /a\.js:2:/)
  assert.doesNotMatch(grep.text, /node_modules/)

  const glob = await probe.execute(
    { target: 'src', kind: 'glob', query: '**/*.js' },
    { signal: signal() },
  )
  assert.equal(glob.matchedItems, 2)
  assert.match(glob.text, /a\.js/)
  assert.match(glob.text, /b\.js/)
})

test('code_probe outline keeps line numbers and git-diff uses scope.subprocess', async () => {
  const diffSubprocess = makeSubprocess({ exitCode: 0, stdout: 'diff --git a/x.js b/x.js\n+one\n' })
  const scope = makeScope(makeFs({
    'src/a.js': 'import x from "y"\nexport function hello() {}\nconst value = 1\n',
  }), diffSubprocess)
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const outline = await probe.execute({ target: 'src/a.js', kind: 'outline' }, { signal: signal() })
  assert.ok(outline.matchedItems >= 2)
  assert.match(outline.text, /2: export function hello/)

  const diff = await probe.execute({ target: '.', kind: 'git-diff' }, { signal: signal() })
  assert.equal(diff.kind, 'git-diff')
  assert.match(diff.text, /diff --git/)
  assert.equal(diffSubprocess.calls[0].argv[0], 'git')
})

test('code_probe reports a missing target instead of inventing content', async () => {
  const scope = makeScope(makeFs(), makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]
  const value = await probe.execute({ target: 'missing.js', kind: 'read' }, { signal: signal() })
  assert.equal(value.found, false)
  assert.match(value.text, /not found/)
  assert.match(render(probe, value), /not found/)
})

test('verify returns exit code and bounded tail on success', async () => {
  const subprocess = makeSubprocess({ exitCode: 0, stdout: 'ok\n' })
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { platform: 'linux', cwd: '/w' })
  const verify = scope.definitions[1]

  const value = await verify.execute({ command: 'node --test' }, { signal: signal() })
  const text = render(verify, value)

  assert.equal(value.exitCode, 0)
  assert.equal(value.timedOut, false)
  assert.equal(value.aborted, false)
  assert.equal(value.failureSummary, '')
  assert.equal(value.stdoutTail, 'ok\n')
  assert.equal(value.cwd, '/w')
  assert.match(text, /exitCode: 0/)
  assert.equal(subprocess.calls.length, 1)
  assert.deepEqual(subprocess.calls[0].argv, ['/bin/sh', '-c', 'node --test'])
  assert.equal(subprocess.calls[0].cwd, '/w')
})

test('verify preserves a failing exit code, failure summary, tails, and spill paths', async () => {
  const subprocess = makeSubprocess({
    exitCode: 1,
    stdout: 'Tests: 1 failed\nnot ok 1 - breaks\n',
    stderr: 'Error: boom\nAssertionError: nope\n',
    stdoutSpill: '/tmp/verify-stdout.log',
    stderrSpill: '/tmp/verify-stderr.log',
  })
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const verify = scope.definitions[1]

  const value = await verify.execute({ command: 'node --test' }, { signal: signal() })
  const text = render(verify, value)

  assert.equal(value.exitCode, 1)
  assert.match(value.failureSummary, /Error: boom/)
  assert.match(value.failureSummary, /not ok 1/)
  assert.equal(value.stdoutSpillPath, '/tmp/verify-stdout.log')
  assert.equal(value.stderrSpillPath, '/tmp/verify-stderr.log')
  assert.match(value.stdoutTail, /not ok 1/)
  assert.match(value.stderrTail, /AssertionError/)
  assert.match(text, /failure summary:/)
  assert.match(text, /stdout spill: \/tmp\/verify-stdout\.log/)
})

test('verify terminates on timeout and reports null exit code', async () => {
  const subprocess = makeSubprocess({ hang: true })
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const verify = scope.definitions[1]

  const value = await verify.execute(
    { command: 'sleep 10', timeoutMs: 20 },
    { signal: signal() },
  )

  assert.equal(value.timedOut, true)
  assert.equal(value.aborted, false)
  assert.equal(value.exitCode, null)
  assert.equal(subprocess.state.terminated, 1)
  assert.match(value.failureSummary, /timed out after 100ms/)
  assert.match(render(verify, value), /timed out/)
})

test('verify reports an abort without starting a process', async () => {
  const subprocess = makeSubprocess()
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const verify = scope.definitions[1]
  const controller = new AbortController()
  controller.abort(new Error('stop requested'))

  const value = await verify.execute({ command: 'echo hi' }, { signal: controller.signal })

  assert.equal(value.aborted, true)
  assert.equal(value.exitCode, null)
  assert.equal(subprocess.calls.length, 0)
  assert.match(value.failureSummary, /aborted/)
  assert.match(render(verify, value), /aborted/)
})

test('verify keeps a spawn failure instead of hiding it', async () => {
  const error = new Error('spawn ENOENT')
  const subprocess = makeSubprocess({ spawnError: error })
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const verify = scope.definitions[1]

  const value = await verify.execute({ command: 'missing-binary' }, { signal: signal() })

  assert.equal(value.exitCode, null)
  assert.match(value.error, /ENOENT/)
  assert.match(value.failureSummary, /ENOENT/)
  assert.match(render(verify, value), /error: Error: spawn ENOENT/)
})

test('a partial registration failure disposes the tools already registered', () => {
  const scope = makeScope(makeFs(), makeSubprocess(), { failAt: 2 })

  assert.throws(() => registerProbeVerifyTools(scope), /registration failed/)
  assert.equal(scope.definitions.length, 1)
  assert.equal(scope.unregistered, 1)
})

test('probe and verify resolve the Session workspace from exec.agent', async () => {
  const scope = makeScope(makeFs({ 'a.txt': 'session content\n' }), makeSubprocess({ stdout: 'ok\n' }))
  const workingDirectory = {
    get(session) {
      assert.equal(session.id, 'root')
      return '/w'
    },
  }
  scope.get = (name) => (name === 'workingDirectory' ? workingDirectory : undefined)
  registerProbeVerifyTools(scope, { platform: 'linux' })
  const agent = { session: { id: 'root', header: { cwd: '/stale' } }, ctx: scope }

  const read = await scope.definitions[0].execute(
    { target: 'a.txt', kind: 'read' },
    { agent, signal: signal() },
  )
  assert.match(read.text, /session content/)

  const verified = await scope.definitions[1].execute(
    { command: 'pwd' },
    { agent, signal: signal() },
  )
  assert.equal(verified.cwd, '/w')
})

test('verify resolves a relative cwd against the workspace and keeps an absolute cwd', async () => {
  const subprocess = makeSubprocess()
  const scope = makeScope(makeFs(), subprocess)
  registerProbeVerifyTools(scope, { cwd: '/w', platform: 'linux' })
  const verify = scope.definitions[1]

  await verify.execute({ command: 'pwd', cwd: 'sub' }, { signal: signal() })
  await verify.execute({ command: 'pwd', cwd: '/abs' }, { signal: signal() })

  assert.equal(subprocess.calls[0].cwd, '/w/sub')
  assert.equal(subprocess.calls[1].cwd, '/abs')
})

test('probe and verify report WORKSPACE_UNKNOWN instead of using the Host cwd', async () => {
  const scope = makeScope(makeFs({ 'a.txt': 'x' }), makeSubprocess())
  registerProbeVerifyTools(scope)
  const agent = { session: { id: 'root', header: {} }, ctx: scope }

  for (const definition of scope.definitions) {
    await assert.rejects(
      definition.execute({ target: 'a.txt', command: 'pwd' }, { agent, signal: signal() }),
      (error) => error.code === 'WORKSPACE_UNKNOWN' && /WORKSPACE_UNKNOWN/.test(error.message),
    )
  }
})

test('code_probe read lists one bounded level of a directory', async () => {
  const scope = makeScope(makeFs({
    'docs/a.md': '# a',
    'docs/b.txt': 'b',
    'docs/inner/c.md': '# c',
  }), makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const value = await probe.execute({ target: 'docs', kind: 'read' }, { signal: signal() })

  assert.equal(value.found, true)
  assert.equal(value.truncated, false)
  assert.equal(value.scannedFiles, 3)
  assert.match(value.text, /dir\s+inner/)
  assert.match(value.text, /file\s+a\.md/)
  assert.doesNotMatch(value.text, /c\.md/, 'directory read does not recurse')
  const names = value.text.split('\n').map((line) => line.split(/\s+/).pop())
  assert.deepEqual(names, [...names].sort((left, right) => left.localeCompare(right)))
  assert.match(render(probe, value), /scanned 3 file\(s\)/)
})

test('code_probe directory read truncates at 200 entries and reports the count', async () => {
  const tree = {}
  for (let index = 0; index < 205; index += 1) {
    tree[`docs/f${String(index).padStart(3, '0')}.txt`] = 'x'
  }
  const scope = makeScope(makeFs(tree), makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const value = await probe.execute({ target: 'docs', kind: 'read' }, { signal: signal() })

  assert.equal(value.truncated, true)
  assert.equal(value.scannedFiles, 205)
  assert.equal(value.text.split('\n').length, 200)
  assert.equal(value.omittedItems, 5)
  assert.match(value.note ?? '', /stopped at 200 entries/)
})

test('code_probe outline points a directory at read and directory read errors without listDir', async () => {
  const fs = makeFs({ 'docs/a.md': '# a' })
  const scope = makeScope(fs, makeSubprocess())
  registerProbeVerifyTools(scope, { cwd: '/w' })
  const probe = scope.definitions[0]

  const outline = await probe.execute({ target: 'docs', kind: 'outline' }, { signal: signal() })
  assert.match(outline.text, /is a directory/)
  assert.match(outline.text, /kind "read"/)
  assert.doesNotMatch(outline.text, /a\.md/)

  delete fs.listDir
  const unlistable = await probe.execute({ target: 'docs', kind: 'read' }, { signal: signal() })
  assert.equal(unlistable.found, false)
  assert.equal(unlistable.code, 'FS_LISTDIR_UNAVAILABLE')
  assert.match(unlistable.text, /listDir is unavailable/)
  assert.match(render(probe, unlistable), /FS_LISTDIR_UNAVAILABLE/)
})
