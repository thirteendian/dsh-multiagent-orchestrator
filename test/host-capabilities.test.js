import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HOST_CAPABILITY_GROUPS,
  HOST_CAPABILITY_SPECS,
  OPTIONAL_CAPABILITY_IDS,
  REQUIRED_CAPABILITY_IDS,
  HostCapabilityError,
  assertHostCapabilities,
  detectHostCapabilities,
  readToolSchemas,
} from '../src/host-capabilities.js';

function unavailable() {
  return () => {
    throw new Error('capability must not be invoked during detection');
  };
}

/**
 * A fully featured Host fixture. Every method throws to prove that detection
 * only inspects method presence. Individual services are replaced by passing
 * overrides, which keeps each test focused on the capability it removes.
 */
function makeHost(overrides = {}) {
  return {
    sessionProjections: { register: unavailable() },
    subagents: { startActivation: unavailable() },
    settings: { describe: unavailable(), update: unavailable() },
    configEditor: { edit: unavailable() },
    llm: {
      resolveCallConfig: unavailable(),
      listProviders: unavailable(),
      listModels: unavailable(),
    },
    connection: { fetch: { register: unavailable() } },
    agents: { get: unavailable(), resume: unavailable() },
    agentDefaultModel: { currentSelection: unavailable() },
    workingDirectory: { get: unavailable() },
    sandboxPolicy: { resolve: unavailable() },
    tools: { schemas: unavailable() },
    ...overrides,
  };
}

test('detectHostCapabilities reports a complete Host without invoking services', () => {
  const report = detectHostCapabilities(makeHost());

  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(Object.keys(report), [
    'ok',
    'capabilities',
    'missing',
    'routeLockAvailable',
    'setupAvailable',
    'clientApiAvailable',
  ]);

  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.capabilities), true);
  assert.equal(Object.isFrozen(report.missing), true);

  for (const spec of HOST_CAPABILITY_SPECS) {
    assert.equal(report.capabilities[spec.id], true, spec.id);
  }
  assert.equal(report.routeLockAvailable, true);
  assert.equal(report.setupAvailable, true);
  assert.equal(report.clientApiAvailable, true);
});

test('detectHostCapabilities lists every missing required capability once', () => {
  const report = detectHostCapabilities(makeHost({
    sessionProjections: undefined,
    settings: undefined,
    configEditor: undefined,
    llm: undefined,
    connection: undefined,
    agentDefaultModel: undefined,
  }));

  assert.equal(report.ok, false);
  assert.deepEqual([...report.missing], [
    'sessionProjections.register',
    'settings.describe',
    'settings.update',
    'configEditor.edit',
    'llm.resolveCallConfig',
    'connection.fetch.register',
    'agentDefaultModel.currentSelection',
  ]);
  assert.equal(new Set(report.missing).size, report.missing.length);

  assert.equal(report.routeLockAvailable, false);
  assert.equal(report.setupAvailable, false);
  assert.equal(report.clientApiAvailable, false);

  // Capabilities that were not removed stay true and are not reported missing.
  assert.equal(report.capabilities['subagents.startActivation'], true);
  assert.equal(report.capabilities['agents.get|resume'], true);
  assert.equal(report.capabilities['tools.schemas'], true);
  assert.equal(report.missing.includes('subagents.startActivation'), false);
  assert.equal(report.missing.includes('tools.schemas'), false);
});

test('a partially implemented service still reports the exact missing method', () => {
  const report = detectHostCapabilities(makeHost({
    settings: { describe: unavailable() },
    llm: { resolveCallConfig: unavailable(), listModels: unavailable() },
    connection: { fetch: {} },
  }));

  assert.equal(report.ok, false);
  assert.deepEqual([...report.missing], [
    'settings.update',
    'connection.fetch.register',
  ]);
  assert.equal(report.capabilities['settings.describe'], true);
  assert.equal(report.capabilities['settings.update'], false);
  assert.equal(report.capabilities['llm.listProviders'], false);
  assert.equal(report.capabilities['llm.listModels'], true);
  assert.equal(report.routeLockAvailable, true);
  assert.equal(report.setupAvailable, false);
  assert.equal(report.clientApiAvailable, false);
});

test('optional model catalog absence is visible but does not fail the Host', () => {
  const host = makeHost({ llm: { resolveCallConfig: unavailable() } });

  const report = detectHostCapabilities(host);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);
  assert.equal(report.setupAvailable, true);
  assert.equal(report.capabilities['llm.resolveCallConfig'], true);
  assert.equal(report.capabilities['llm.listProviders'], false);
  assert.equal(report.capabilities['llm.listModels'], false);

  assert.deepEqual([...OPTIONAL_CAPABILITY_IDS], [
    'llm.listProviders',
    'llm.listModels',
    'workingDirectory.get',
    'sandboxPolicy.resolve',
  ]);

  // A manual route only needs resolveCallConfig; the catalog is only for pickers.
  assert.equal(assertHostCapabilities(host).ok, true);
});

test('tools.schemas is callable and is probed only when asked', () => {
  const calls = [];
  const host = makeHost({
    tools: {
      schemas(scope) {
        calls.push(scope);
        return [{ name: 'task_create' }];
      },
    },
  });

  // Presence alone is enough for route/setup/clientApi checks.
  const passive = detectHostCapabilities(host);
  assert.equal(passive.ok, true);
  assert.equal(passive.capabilities['tools.schemas'], true);
  assert.deepEqual(calls, []);

  // Supplying a scope is an explicit request to verify the callable path.
  const probed = detectHostCapabilities(host, { toolsScope: 'root-agent' });
  assert.equal(probed.ok, true);
  assert.deepEqual(calls, ['root-agent']);
  assert.deepEqual(readToolSchemas(host, 'root-agent'), [{ name: 'task_create' }]);
  assert.deepEqual(calls, ['root-agent', 'root-agent']);

  // An explicit probe without a scope still calls the public projection.
  const withoutScope = detectHostCapabilities(host, { probeToolsSchemas: true });
  assert.equal(withoutScope.ok, true);
  assert.deepEqual(calls, ['root-agent', 'root-agent', undefined]);

  // An explicit opt-out wins over a supplied scope.
  const notProbed = detectHostCapabilities(host, {
    probeToolsSchemas: false,
    toolsScope: 'root-agent',
  });
  assert.equal(notProbed.ok, true);
  assert.deepEqual(calls, ['root-agent', 'root-agent', undefined]);
});

test('a tools.schemas probe that throws or returns a non-array is missing', () => {
  const throwing = detectHostCapabilities(makeHost({
    tools: {
      schemas() {
        throw new Error('schemas unavailable');
      },
    },
  }), { probeToolsSchemas: true });

  assert.equal(throwing.ok, false);
  assert.deepEqual([...throwing.missing], ['tools.schemas']);
  assert.equal(throwing.capabilities['tools.schemas'], false);
  assert.equal(throwing.routeLockAvailable, true);
  assert.equal(throwing.setupAvailable, true);
  assert.equal(throwing.clientApiAvailable, true);

  const wrongShape = detectHostCapabilities(makeHost({
    tools: { schemas: () => ({ schemas: [] }) },
  }), { probeToolsSchemas: true });
  assert.equal(wrongShape.ok, false);
  assert.deepEqual([...wrongShape.missing], ['tools.schemas']);
});

test('readToolSchemas degrades to undefined for absent, throwing, or non-array projections', () => {
  assert.equal(readToolSchemas(makeHost({ tools: undefined }), 'root'), undefined);
  assert.equal(readToolSchemas(makeHost({ tools: {} }), 'root'), undefined);
  assert.equal(readToolSchemas(makeHost({
    tools: {
      schemas() {
        throw new Error('boom');
      },
    },
  }), 'root'), undefined);
  assert.equal(readToolSchemas(makeHost({
    tools: { schemas: () => ({ not: 'an array' }) },
  }), 'root'), undefined);
});

test('detection never reads the private tools.view or tools.current entry points', () => {
  const tools = {};
  Object.defineProperty(tools, 'view', {
    get() {
      throw new Error('tools.view is private and must not be read');
    },
  });
  Object.defineProperty(tools, 'current', {
    get() {
      throw new Error('tools.current is private and must not be read');
    },
  });
  tools.schemas = unavailable();

  const report = detectHostCapabilities(makeHost({ tools }));
  assert.equal(report.ok, true);
  assert.equal(report.capabilities['tools.schemas'], true);
});

test('detection leaves the Host service map untouched', () => {
  const host = makeHost();
  const keys = Object.keys(host);
  const snapshot = { ...host };

  assert.equal(detectHostCapabilities(host).ok, true);
  assert.deepEqual(Object.keys(host), keys);
  for (const key of keys) assert.equal(host[key], snapshot[key], key);
});

test('detectHostCapabilities supports Cordis get and isolates lookup failures', () => {
  const services = new Map(Object.entries(makeHost()));
  const ctx = {
    get(name) {
      if (!services.has(name)) throw new Error(`service not registered: ${name}`);
      return services.get(name);
    },
  };

  const report = detectHostCapabilities(ctx);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);

  // Cordis can throw "cannot get property without inject" for a missing service.
  const empty = {
    get() {
      throw new Error('cannot get property without inject');
    },
  };
  const missing = detectHostCapabilities(empty);
  assert.equal(missing.ok, false);
  assert.deepEqual([...missing.missing], [...REQUIRED_CAPABILITY_IDS]);
  assert.equal(missing.routeLockAvailable, false);
  assert.equal(missing.setupAvailable, false);
  assert.equal(missing.clientApiAvailable, false);
});

test('invalid contexts report all required capabilities missing without throwing', () => {
  for (const input of [undefined, null, 42, 'ctx', [], {}]) {
    const report = detectHostCapabilities(input);
    assert.equal(report.ok, false);
    assert.deepEqual([...report.missing], [...REQUIRED_CAPABILITY_IDS]);
    for (const id of REQUIRED_CAPABILITY_IDS) {
      assert.equal(report.capabilities[id], false, `${String(input)}:${id}`);
    }
    assert.equal(report.routeLockAvailable, false);
    assert.equal(report.setupAvailable, false);
    assert.equal(report.clientApiAvailable, false);
  }
});

test('assertHostCapabilities throws HOST_CAPABILITY_MISSING with exact ids', () => {
  const host = makeHost({ subagents: undefined, tools: undefined });

  assert.throws(
    () => assertHostCapabilities(host),
    (error) => {
      assert.ok(error instanceof HostCapabilityError);
      assert.equal(error.code, 'HOST_CAPABILITY_MISSING');
      assert.deepEqual([...error.missing], [
        'subagents.startActivation',
        'tools.schemas',
      ]);
      assert.match(error.message, /HOST_CAPABILITY_MISSING/);
      assert.equal(error.capabilities['subagents.startActivation'], false);
      assert.equal(error.capabilities['sessionProjections.register'], true);
      return true;
    },
  );

  // The same guard accepts an already-computed report instead of re-probing.
  const report = detectHostCapabilities(host);
  assert.throws(
    () => assertHostCapabilities(report),
    (error) => error.code === 'HOST_CAPABILITY_MISSING'
      && error.missing.includes('tools.schemas'),
  );

  const complete = detectHostCapabilities(makeHost());
  assert.equal(assertHostCapabilities(complete), complete);
  assert.deepEqual(assertHostCapabilities(makeHost()), complete);
});

test('agents.get|resume accepts either public binding method', () => {
  for (const agents of [{ get: unavailable() }, { resume: unavailable() }]) {
    const report = detectHostCapabilities(makeHost({ agents }));
    assert.equal(report.ok, true);
    assert.equal(report.capabilities['agents.get|resume'], true);
    assert.equal(report.setupAvailable, true);
  }

  const missing = detectHostCapabilities(makeHost({ agents: {} }));
  assert.equal(missing.ok, false);
  assert.ok(missing.missing.includes('agents.get|resume'));
  assert.equal(missing.capabilities['agents.get|resume'], false);
  assert.equal(missing.setupAvailable, false);
});

test('workspace and sandbox services are optional presence-only capabilities', () => {
  // The fixture methods throw, so a report proves detection never invokes them.
  const absent = detectHostCapabilities(makeHost({ workingDirectory: {}, sandboxPolicy: {} }));
  assert.equal(absent.ok, true);
  assert.deepEqual(absent.missing, []);
  assert.equal(absent.capabilities['workingDirectory.get'], false);
  assert.equal(absent.capabilities['sandboxPolicy.resolve'], false);

  const partial = detectHostCapabilities(makeHost({
    workingDirectory: { get: unavailable() },
    sandboxPolicy: {},
  }));
  assert.equal(partial.ok, true);
  assert.equal(partial.capabilities['workingDirectory.get'], true);
  assert.equal(partial.capabilities['sandboxPolicy.resolve'], false);

  const complete = detectHostCapabilities(makeHost());
  assert.equal(complete.capabilities['workingDirectory.get'], true);
  assert.equal(complete.capabilities['sandboxPolicy.resolve'], true);
});

test('capability metadata is frozen, unique, and grouped by public action', () => {
  assert.equal(Object.isFrozen(HOST_CAPABILITY_SPECS), true);
  assert.equal(Object.isFrozen(HOST_CAPABILITY_GROUPS), true);

  const ids = HOST_CAPABILITY_SPECS.map((spec) => spec.id);
  assert.equal(new Set(ids).size, ids.length);

  for (const spec of HOST_CAPABILITY_SPECS) {
    assert.equal(Object.isFrozen(spec), true, spec.id);
    assert.equal(typeof spec.service, 'string');
    assert.ok(Array.isArray(spec.paths) && spec.paths.length > 0, spec.id);
    assert.ok(Array.isArray(HOST_CAPABILITY_GROUPS[spec.group]), spec.group);
  }

  assert.deepEqual(
    [...REQUIRED_CAPABILITY_IDS],
    HOST_CAPABILITY_SPECS.filter((spec) => spec.required).map((spec) => spec.id),
  );
  assert.deepEqual(
    [...OPTIONAL_CAPABILITY_IDS],
    HOST_CAPABILITY_SPECS.filter((spec) => !spec.required).map((spec) => spec.id),
  );

  assert.deepEqual(
    Object.keys(HOST_CAPABILITY_GROUPS).sort(),
    ['clientApi', 'diagnostics', 'routeLock', 'setup'],
  );
  for (const [group, groupIds] of Object.entries(HOST_CAPABILITY_GROUPS)) {
    assert.equal(Object.isFrozen(groupIds), true, group);
    for (const id of groupIds) assert.ok(ids.includes(id), `${group}:${id}`);
  }
});
