import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRouteSpec } from '../scripts/e2e-session-assert.mjs';

const ZSTD = '/opt/local/bin/zstd';
const CLI = fileURLToPath(new URL('../scripts/e2e-session-assert.mjs', import.meta.url));
const SESSION_ID = 'fixture-session-0001';
const PARENT_ID = 'session-fixture-parent-0001';
const SECRET_MARKER = 'SECRET_NOISE_MARKER_DO_NOT_ECHO';

const FIXTURE_TOOL = {
  name: 'fixture_echo',
  description: 'Echo a value for acceptance tests.',
  parameters: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};

function sessionLine(overrides = {}) {
  return JSON.stringify({
    type: 'session',
    version: 4,
    id: SESSION_ID,
    createdAt: 1796000000000,
    cwd: '/tmp/redacted-workspace',
    parentSession: PARENT_ID,
    isSeeded: false,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: 'standard',
    ...overrides,
  });
}

function policyLine(allowedModels = [{ provider: 'test-provider', model: 'test-model' }]) {
  return JSON.stringify({
    type: 'subagent/model-selection-policy',
    seq: 4,
    time: 1796000000050,
    data: { allowedModels },
  });
}

function headerLine({ seq = 15, config = {}, adapterDefaults = {}, tools = [FIXTURE_TOOL] } = {}) {
  return JSON.stringify({
    type: 'request/header',
    seq,
    time: 1796000000100,
    data: {
      header: {
        config: {
          provider: 'test-provider',
          model: 'test-model',
          maxTokens: 4096,
          reasoningEffort: 'high',
          ...config,
        },
        adapterDefaults: {
          reasoningEffort: true,
          maxTokens: true,
          ...adapterDefaults,
        },
        tools,
      },
    },
  });
}

function noiseLine(text = SECRET_MARKER) {
  return JSON.stringify({
    type: 'system/message',
    seq: 9,
    time: 1796000000200,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'system', content: [{ type: 'text', text }] },
    },
  });
}

function defaultFrames(header = {}) {
  return [
    `${sessionLine()}\n${policyLine()}\n`,
    `${noiseLine()}\n`,
    // No trailing newline: also exercises the final buffered line flush.
    headerLine(header),
  ];
}

function zstdFrame(text) {
  assert.ok(
    existsSync(ZSTD),
    `fixture writer requires ${ZSTD}; install zstd or point the test at a local zstd`,
  );
  const result = spawnSync(ZSTD, ['-q', '-c'], { input: Buffer.from(text, 'utf8') });
  assert.equal(result.status, 0, `failed to compress fixture frame: ${String(result.stderr)}`);
  assert.ok(result.stdout.length > 0, 'zstd produced an empty frame');
  return result.stdout;
}

function writeFrames(file, frames) {
  writeFileSync(file, Buffer.concat(frames.map((frame) => zstdFrame(frame))));
}

function withFixture({ frames = null, header = {} } = {}, callback) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-session-assert-'));
  try {
    const file = join(dir, 'session.v4.jsonl.zstd');
    writeFrames(file, frames ?? defaultFrames(header));
    return callback({ dir, file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // Tests that expect a non-JSON invocation (--help) can inspect stdout directly.
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

function failureKinds(json) {
  return (json?.failures ?? []).map((failure) => failure.kind);
}

test('parseRouteSpec splits at the first slash so model ids may contain slashes', () => {
  assert.deepEqual(parseRouteSpec('openrouter/anthropic/claude-3.5'), {
    provider: 'openrouter',
    model: 'anthropic/claude-3.5',
  });
  assert.throws(() => parseRouteSpec('not-a-route'), /provider\/model/);
});

test('reads every zstd frame and reports route, depth, policy, and tool evidence', () => {
  withFixture({}, ({ file }) => {
    const result = runCli([
      '--file',
      file,
      '--expect-route',
      'test-provider/test-model',
      '--expect-depth',
      '1',
      '--expect-origin',
      'subagent',
      '--expect-parent',
      PARENT_ID,
      '--expect-effort',
      'high',
      '--expect-no-parent-effort',
      '--expect-tool',
      'fixture_echo',
    ]);

    assert.equal(result.status, 0, result.stderr);
    const { json } = result;
    assert.equal(json.ok, true);
    assert.equal(json.sessionId, SESSION_ID);
    assert.equal(json.origin, 'subagent');
    assert.equal(json.depth, 1);
    assert.equal(json.parentSession, PARENT_ID);
    assert.deepEqual(json.route, {
      provider: 'test-provider',
      model: 'test-model',
      reasoningEffort: 'high',
      adapterDefaultEffort: true,
    });
    assert.deepEqual(json.adapterDefaults, { reasoningEffort: true, maxTokens: true });
    assert.deepEqual(json.allowedModels, [{ provider: 'test-provider', model: 'test-model' }]);
    assert.deepEqual(json.modelSelectionPolicy, {
      allowedModels: [{ provider: 'test-provider', model: 'test-model' }],
      invalidEntries: 0,
    });
    assert.equal(json.tools.count, 1);
    assert.deepEqual(json.tools.names, ['fixture_echo']);
    assert.equal(json.tools.parameterCount, 1);
    assert.equal(json.tools.requiredCount, 1);
    assert.match(json.tools.schemaSha256, /^[0-9a-f]{64}$/);
    assert.equal(json.stats.lines, 4);
    assert.ok(json.stats.decompressedBytes > 0);
    assert.equal(json.stats.requestHeaders, 1);
    assert.equal(json.stats.modelSelectionPolicyRecords, 1);
    assert.equal(json.toolSetVariants, 1);
    assert.deepEqual(json.failures, []);
    // The full record bodies (including system text) must not be echoed.
    assert.doesNotMatch(result.stdout, new RegExp(SECRET_MARKER));
  });
});

test('accepts repeated --expect-route and verifies every request header', () => {
  const frames = [
    `${sessionLine()}\n${policyLine()}\n`,
    `${headerLine({ seq: 15 })}\n`,
    headerLine({
      seq: 22,
      config: {
        provider: 'test-provider-alt',
        model: 'test-model-alt',
        reasoningEffort: 'high',
      },
    }),
  ];

  withFixture({ frames }, ({ file }) => {
    const result = runCli([
      '--file',
      file,
      '--expect-route',
      'test-provider/test-model',
      '--expect-route',
      'test-provider-alt/test-model-alt',
      '--expect-no-parent-effort',
    ]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.requests.length, 2);
    assert.deepEqual(result.json.routesSeen, [
      'test-provider/test-model',
      'test-provider-alt/test-model-alt',
    ]);
    assert.deepEqual(result.json.failures, []);
  });
});

test('fails on route mismatch and reports the actual route', () => {
  withFixture({}, ({ file }) => {
    const result = runCli([
      '--file',
      file,
      '--expect-route',
      'test-provider/other-model',
    ]);

    assert.equal(result.status, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.route.provider, 'test-provider');
    assert.equal(result.json.route.model, 'test-model');
    assert.deepEqual(result.json.routesSeen, ['test-provider/test-model']);
    assert.ok(failureKinds(result.json).includes('route'));
    assert.match(result.stderr, /FAIL route:/);
  });
});

test('fails on depth, origin, and parent mismatches', () => {
  withFixture({}, ({ file }) => {
    const result = runCli([
      '--file',
      file,
      '--expect-depth',
      '2',
      '--expect-origin',
      'root',
      '--expect-parent',
      'session-someone-else',
    ]);

    assert.equal(result.status, 1);
    assert.equal(result.json.depth, 1);
    assert.equal(result.json.origin, 'subagent');
    assert.equal(result.json.parentSession, PARENT_ID);
    const kinds = failureKinds(result.json);
    assert.ok(kinds.includes('depth'));
    assert.ok(kinds.includes('origin'));
    assert.ok(kinds.includes('parent'));
  });
});

test('fails --expect-no-parent-effort when effort is explicitly selected', () => {
  withFixture(
    { header: { adapterDefaults: { reasoningEffort: false } } },
    ({ file }) => {
      const result = runCli(['--file', file, '--expect-no-parent-effort']);

      assert.equal(result.status, 1);
      assert.equal(result.json.ok, false);
      assert.equal(result.json.route.reasoningEffort, 'high');
      assert.equal(result.json.adapterDefaults.reasoningEffort, false);
      assert.ok(failureKinds(result.json).includes('no_parent_effort'));
    },
  );
});

test('fails on an unexpected effort and a missing tool schema name', () => {
  withFixture({}, ({ file }) => {
    const result = runCli([
      '--file',
      file,
      '--expect-effort',
      'max',
      '--expect-tool',
      'missing_tool',
    ]);

    assert.equal(result.status, 1);
    const kinds = failureKinds(result.json);
    assert.ok(kinds.includes('effort'));
    assert.ok(kinds.includes('tool'));
  });
});

test('reports invalid JSONL with the decompressed line number', () => {
  const frames = [
    `${sessionLine()}\n`,
    '{ this is not JSON }\n',
    `${policyLine()}\n${headerLine()}`,
  ];

  withFixture({ frames }, ({ file }) => {
    const result = runCli(['--file', file]);

    assert.equal(result.status, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.error.code, 'INVALID_JSONL');
    assert.match(result.json.error.message, /decompressed line 2/);
    assert.match(result.stderr, /INVALID_JSONL/);
  });
});

test('fails clearly when the zstd executable is missing', () => {
  withFixture({}, ({ dir, file }) => {
    const missingZstd = join(dir, 'does-not-exist-zstd');
    const result = runCli(['--file', file, '--zstd-bin', missingZstd]);

    assert.equal(result.status, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.error.code, 'ZSTD_NOT_FOUND');
    assert.match(result.json.error.message, /zstd executable not found or not executable/);
    assert.ok(result.json.error.message.includes(missingZstd));
  });
});

test('fails clearly on a corrupt zstd payload', () => {
  withFixture({ frames: ['unused'] }, ({ file }) => {
    writeFileSync(file, Buffer.from('this is not a zstd frame', 'utf8'));
    const result = runCli(['--file', file]);

    assert.equal(result.status, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.error.code, 'ZSTD_FAILED');
    assert.match(result.json.error.message, /zstd exited with/);
  });
});

test('fails clearly on empty files and missing required records', () => {
  withFixture({ frames: ['seed'] }, ({ dir, file }) => {
    writeFileSync(file, Buffer.alloc(0));
    let result = runCli(['--file', file]);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'EMPTY_FILE');

    const noSession = join(dir, 'no-session.zstd');
    writeFrames(noSession, [`${noiseLine()}\n`, `${headerLine()}`]);
    result = runCli(['--file', noSession]);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'SESSION_RECORD_MISSING');

    const noHeader = join(dir, 'no-header.zstd');
    writeFrames(noHeader, [`${sessionLine()}\n${policyLine()}`]);
    result = runCli(['--file', noHeader]);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'REQUEST_HEADER_MISSING');
  });
});

test('rejects invalid CLI arguments with a JSON error and exit 1', () => {
  withFixture({}, ({ file }) => {
    let result = runCli(['--file', file, '--expect-depth', 'abc']);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'USAGE');
    assert.match(result.json.error.message, /non-negative integer/);

    result = runCli(['--file', file, '--expect-route', 'not-a-route']);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'USAGE');
    assert.match(result.json.error.message, /provider\/model/);

    result = runCli([]);
    assert.equal(result.status, 1);
    assert.equal(result.json.error.code, 'USAGE');
    assert.match(result.json.error.message, /--file <path> is required/);
  });
});
