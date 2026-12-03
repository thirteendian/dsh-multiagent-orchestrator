/**
 * End-to-end registration/execute coverage for the Session workspace fix.
 *
 * These tests deliberately run against the real filesystem and a real child
 * process (`pwd`), with the Host process cwd changed to a different directory
 * than the Session workspace. They register through the real
 * `registerProbeVerifyTools` path and call the returned tool definitions, so a
 * helper-only test cannot pass while the tools still resolve against the Host
 * cwd.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { registerProbeVerifyTools } from '../src/tools/probe-verify.js'

/** Real-filesystem adapter shaped like the Host `fs` service. */
function createFs() {
  return {
    async resolve(target, options = {}) {
      return path.isAbsolute(target) ? target : path.resolve(options.cwd ?? '/', target)
    },
    processPath(target) {
      return target
    },
    async stat(target) {
      try {
        const stat = await fsp.stat(target)
        return {
          type: stat.isDirectory() ? 'directory' : 'file',
          size: stat.size,
          version: String(stat.mtimeMs),
        }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      return fsp.readFile(target, 'utf8')
    },
    async listDir(target) {
      const entries = await fsp.readdir(target, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
        target: path.join(target, entry.name),
      }))
    },
  }
}

/** Real-process adapter shaped like the Host `subprocess` service. */
function createSubprocess() {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec)
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: spec.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const chunks = { stdout: [], stderr: [] }
      child.stdout.on('data', (chunk) => chunks.stdout.push(chunk))
      child.stderr.on('data', (chunk) => chunks.stderr.push(chunk))
      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (exitCode, exitSignal) => resolve({ exitCode, signal: exitSignal }))
      })
      const reader = (name) => ({
        readFrom() {
          const text = Buffer.concat(chunks[name]).toString('utf8')
          return { text, nextOffset: Buffer.byteLength(text), lossy: false }
        },
      })
      return {
        done,
        collected: { stdout: reader('stdout'), stderr: reader('stderr') },
        terminate: async () => {
          child.kill('SIGTERM')
        },
      }
    },
  }
}

function registerTools({ workspace, fs = createFs(), subprocess = createSubprocess() } = {}) {
  const definitions = new Map()
  const workingDirectory = workspace === undefined
    ? undefined
    : {
        get(session) {
          assert.equal(session.id, 'root')
          return workspace
        },
      }
  const scope = {
    fs,
    subprocess,
    get(name) {
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'fs') return fs
      if (name === 'subprocess') return subprocess
      return undefined
    },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => {}
      },
    },
  }
  const dispose = registerProbeVerifyTools(scope)
  return { definitions, scope, dispose, fs, subprocess }
}

async function makeFixture() {
  const root = await fsp.mkdtemp(path.join(tmpdir(), 'dma-session-workspace-'))
  const sessionDir = path.join(root, 'session')
  const hostDir = path.join(root, 'host')
  await fsp.mkdir(path.join(sessionDir, 'nested', 'deeper'), { recursive: true })
  await fsp.mkdir(hostDir, { recursive: true })
  await fsp.writeFile(path.join(sessionDir, 'a.txt'), 'session content\n')
  await fsp.writeFile(path.join(hostDir, 'a.txt'), 'host content\n')
  await fsp.writeFile(path.join(sessionDir, 'nested', 'one.txt'), 'one\n')
  await fsp.writeFile(path.join(sessionDir, 'nested', 'two.txt'), 'two\n')
  return { root, sessionDir, hostDir }
}

async function withHostCwd(dir, callback) {
  const previous = process.cwd()
  process.chdir(dir)
  try {
    return await callback()
  } finally {
    process.chdir(previous)
  }
}

test('Host cwd differs from Session workspace: verify/probe use the Session workspace', async (t) => {
  const fixture = await makeFixture()
  t.after(() => fsp.rm(fixture.root, { recursive: true, force: true }))
  const signal = new AbortController().signal
  const physicalSession = await fsp.realpath(fixture.sessionDir)
  const physicalHost = await fsp.realpath(fixture.hostDir)
  const tools = registerTools({ workspace: fixture.sessionDir })
  // The header cwd is deliberately stale: the live workingDirectory projection
  // must win over it.
  const agent = {
    session: { id: 'root', header: { origin: 'root', cwd: fixture.hostDir } },
    ctx: tools.scope,
  }

  await withHostCwd(fixture.hostDir, async () => {
    assert.equal(await fsp.realpath(process.cwd()), physicalHost)

    const verified = await tools.definitions.get('verify').execute(
      { command: 'pwd' },
      { agent, signal },
    )
    assert.equal(verified.exitCode, 0)
    assert.equal(verified.cwd, fixture.sessionDir)
    assert.equal(verified.stdoutTail.trim(), physicalSession)
    assert.notEqual(verified.stdoutTail.trim(), physicalHost)

    const read = await tools.definitions.get('code_probe').execute(
      { target: 'a.txt', kind: 'read' },
      { agent, signal },
    )
    assert.match(read.text, /session content/)
    assert.doesNotMatch(read.text, /host content/)

    const absoluteRead = await tools.definitions.get('code_probe').execute(
      { target: path.join(fixture.hostDir, 'a.txt'), kind: 'read' },
      { agent, signal },
    )
    assert.match(absoluteRead.text, /host content/, 'an absolute target is used as given')

    const relative = await tools.definitions.get('verify').execute(
      { command: 'pwd', cwd: 'nested' },
      { agent, signal },
    )
    assert.equal(relative.cwd, path.join(fixture.sessionDir, 'nested'))
    assert.equal(relative.stdoutTail.trim(), path.join(physicalSession, 'nested'))

    const absolute = await tools.definitions.get('verify').execute(
      { command: 'pwd', cwd: fixture.hostDir },
      { agent, signal },
    )
    assert.equal(absolute.cwd, fixture.hostDir)
    assert.equal(absolute.stdoutTail.trim(), physicalHost)
  })
})

test('directory read returns one bounded listing through the real execute path', async (t) => {
  const fixture = await makeFixture()
  t.after(() => fsp.rm(fixture.root, { recursive: true, force: true }))
  const signal = new AbortController().signal
  const tools = registerTools({ workspace: fixture.sessionDir })
  const agent = { session: { id: 'root', header: {} }, ctx: tools.scope }

  const listing = await tools.definitions.get('code_probe').execute(
    { target: 'nested', kind: 'read' },
    { agent, signal },
  )
  assert.equal(listing.found, true)
  assert.equal(listing.truncated, false)
  assert.equal(listing.scannedFiles, 3)
  assert.match(listing.text, /dir\s+deeper/)
  assert.match(listing.text, /file\s+one\.txt/)
  assert.match(listing.text, /file\s+two\.txt/)

  const outline = await tools.definitions.get('code_probe').execute(
    { target: 'nested', kind: 'outline' },
    { agent, signal },
  )
  assert.match(outline.text, /is a directory/)
  assert.match(outline.text, /kind "read"/)
})

test('no Session workspace and no header cwd reports WORKSPACE_UNKNOWN', async () => {
  const signal = new AbortController().signal
  const tools = registerTools({ workspace: undefined })
  const agent = { session: { id: 'root', header: {} }, ctx: tools.scope }

  await assert.rejects(
    tools.definitions.get('code_probe').execute({ target: 'a.txt' }, { agent, signal }),
    (error) => error.code === 'WORKSPACE_UNKNOWN' && /WORKSPACE_UNKNOWN/.test(error.message),
  )
  await assert.rejects(
    tools.definitions.get('verify').execute({ command: 'pwd' }, { agent, signal }),
    (error) => error.code === 'WORKSPACE_UNKNOWN' && /WORKSPACE_UNKNOWN/.test(error.message),
  )
  assert.equal(tools.subprocess.calls.length, 0, 'no command runs without a workspace')
})
