import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ROUTE_CODES } from '../src/route-facts.js';
import {
  DEFAULT_PREFLIGHT_TIMEOUT_MS,
  installRouteActivation,
} from '../src/route-activation.js';

const EXPECTED = 1;
const FLASH = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-flash' });
const OTHER = Object.freeze({ provider: 'third-provider', model: 'third-model' });

const policy = (overrides = {}) => ({
  enabled: true,
  allowedModels: [FLASH],
  stateVersion: EXPECTED,
  ...overrides,
});

const specOf = (agentOptions, signal = new AbortController().signal) => ({
  provider: 'spawn',
  label: 'task',
  delivery: 'parent',
  signal,
  parent: { id: 'parent-session' },
  ...(agentOptions === undefined ? {} : { agentOptions }),
});

/**
 * @param {object} [options] - Fixture overrides.
 * @returns {object} Fixture with the wrapped service and captured calls.
 */
function fixture({
  selection = policy(),
  capabilities = true,
  provider = { capabilities: { agentOptions: capabilities } },
  preflight,
  resolvePolicy,
  mode,
  preflightTimeoutMs,
  logger,
  startActivation,
  getProvider,
} = {}) {
  const events = [];
  const calls = [];
  const subagents = {
    async startActivation(spec) {
      events.push('original');
      calls.push({ kind: 'original', spec, receiver: this });
      if (startActivation !== undefined) return startActivation.call(this, spec);
      return 'activation';
    },
    getProvider(name) {
      calls.push({ kind: 'provider', name });
      return provider;
    },
  };

  const installation = installRouteActivation({
    subagents,
    expectedStateVersion: EXPECTED,
    mode,
    preflightTimeoutMs,
    logger,
    ...(getProvider === undefined ? {} : { getProvider }),
    resolvePolicy: resolvePolicy ?? (async ({ spec }) => {
      events.push('policy');
      calls.push({ kind: 'policy', spec });
      return selection;
    }),
    preflight: preflight ?? (async (route) => {
      events.push(['preflight', route]);
    }),
  });

  return { subagents, installation, events, calls };
}

test('exports a bounded default preflight timeout', () => {
  assert.equal(DEFAULT_PREFLIGHT_TIMEOUT_MS, 5000);
});

test('disabled route lock passes through without preflight', async () => {
  const { subagents, calls, events } = fixture({
    selection: policy({ enabled: false, allowedModels: [] }),
  });
  const spec = specOf({ ...OTHER, reasoningEffort: 'high' });

  assert.equal(await subagents.startActivation(spec), 'activation');
  assert.equal(calls.filter(call => call.kind === 'original').length, 1);
  assert.equal(calls.at(-1).spec, spec);
  assert.deepEqual(events, ['policy', 'original']);
});

test('missing policy fails closed before preflight or dispatch in enforce mode', async () => {
  const cases = [
    { selection: null },
    { resolvePolicy: async () => undefined },
    { resolvePolicy: async () => ({ status: 'missing' }) },
  ];
  for (const options of cases) {
    const { subagents, calls } = fixture(options);
    await assert.rejects(
      subagents.startActivation(specOf()),
      (error) => error.code === ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED
        && error.details.parentSessionId === 'parent-session',
    );
    assert.equal(calls.some(call => call.kind === 'original'), false);
    assert.equal(calls.some(call => call.kind === 'preflight'), false);
  }
});

test('audit mode passes a missing policy through and warns once', async () => {
  const warnings = [];
  const skipped = [];
  const logger = {
    info(event, data) {
      if (event === 'route.lock.skipped') skipped.push(data);
    },
    warn(event, data) {
      warnings.push({ event, data });
    },
  };
  const { subagents, calls } = fixture({ selection: null, mode: 'audit', logger });

  assert.equal(await subagents.startActivation(specOf()), 'activation');
  assert.equal(await subagents.startActivation(specOf()), 'activation');
  assert.equal(calls.filter(call => call.kind === 'original').length, 2);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, 'route.lock.policy_missing');
  assert.equal(warnings[0].data.mode, 'audit');
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].reason, 'policy_missing');
});

test('unsupported policy version fails closed in both modes', async () => {
  for (const mode of ['enforce', 'audit']) {
    const { subagents, calls } = fixture({ selection: policy({ stateVersion: 2 }), mode });
    await assert.rejects(
      subagents.startActivation(specOf()),
      (error) => error.code === ROUTE_CODES.POLICY_STATE_VERSION_UNSUPPORTED,
    );
    assert.equal(calls.some(call => call.kind === 'original'), false);
  }
});

test('explicit allowed route is preflighted asynchronously and dispatched normalized', async () => {
  const { subagents, calls, events } = fixture();
  const spec = specOf({ ...FLASH, reasoningEffort: 'high', maxTokens: 2048 });

  assert.equal(await subagents.startActivation(spec), 'activation');
  assert.deepEqual(events[0], 'policy');
  assert.deepEqual(events[1], ['preflight', { ...FLASH, reasoningEffort: 'high' }]);
  assert.equal(events[2], 'original');

  const dispatched = calls.filter(call => call.kind === 'original')[0].spec;
  assert.notEqual(dispatched, spec);
  assert.deepEqual(dispatched.agentOptions, { ...FLASH, reasoningEffort: 'high', maxTokens: 2048 });
});

test('the global default effort reaches preflight and dispatch for an allowed route', async () => {
  let seen;
  const { subagents, calls } = fixture({
    selection: policy({ allowedModels: [FLASH], defaultReasoningEffort: 'high' }),
    preflight: async (route, context) => {
      seen = { route, context };
    },
  });
  const spec = specOf({ ...FLASH, maxTokens: 1024 });

  await subagents.startActivation(spec);
  assert.deepEqual(seen.route, { ...FLASH, reasoningEffort: 'high' });
  assert.equal(seen.context.agentOptions.reasoningEffort, 'high');
  assert.equal(seen.context.agentOptions.maxTokens, 1024);

  const dispatched = calls.filter(call => call.kind === 'original')[0].spec;
  assert.equal(dispatched.agentOptions.reasoningEffort, 'high');
  assert.equal(dispatched.agentOptions.maxTokens, 1024);
  assert.equal(Object.hasOwn(spec.agentOptions, 'reasoningEffort'), false);
});

test('the global default effort reaches preflight on a fallback', async () => {
  let seen;
  const { subagents, calls } = fixture({
    selection: policy({ defaultReasoningEffort: 'medium' }),
    preflight: async (route) => {
      seen = route;
    },
  });
  const spec = specOf({ ...OTHER, reasoningEffort: 'high', maxTokens: 512 });

  await subagents.startActivation(spec);
  assert.deepEqual(seen, { ...FLASH, reasoningEffort: 'medium' });

  const dispatched = calls.filter(call => call.kind === 'original')[0].spec;
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(dispatched.agentOptions.reasoningEffort, 'medium');
  assert.equal(dispatched.agentOptions.maxTokens, 512);
  assert.equal(spec.agentOptions.reasoningEffort, 'high');
});

test('default route falls back to allowedModels[0] with own undefined effort', async () => {
  const { subagents, calls } = fixture();
  const spec = specOf();

  await subagents.startActivation(spec);
  const dispatched = calls.filter(call => call.kind === 'original')[0].spec;
  assert.notEqual(dispatched, spec);
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, undefined);
});

test('overreach is normalized to the first allowed route without mutating the input', async () => {
  const { subagents, calls } = fixture();
  const agentOptions = { ...OTHER, reasoningEffort: 'max', maxTokens: 4096 };
  const spec = specOf(agentOptions);

  await subagents.startActivation(spec);
  const dispatched = calls.filter(call => call.kind === 'original')[0].spec;
  assert.equal(dispatched.agentOptions.provider, FLASH.provider);
  assert.equal(dispatched.agentOptions.model, FLASH.model);
  assert.equal(dispatched.agentOptions.maxTokens, 4096);
  assert.equal(Object.hasOwn(dispatched.agentOptions, 'reasoningEffort'), true);
  assert.equal(dispatched.agentOptions.reasoningEffort, undefined);
  assert.deepEqual(spec.agentOptions, agentOptions);
});

test('preflight receives the normalized agent options alongside the route', async () => {
  let seen;
  const { subagents } = fixture({
    preflight: async (route, context) => {
      seen = { route, context };
    },
  });
  const spec = specOf({ ...OTHER, reasoningEffort: 'max', maxTokens: 512 });

  await subagents.startActivation(spec);
  assert.deepEqual(seen.route, FLASH);
  assert.equal(seen.context.spec, spec);
  assert.equal(seen.context.agentOptions.provider, FLASH.provider);
  assert.equal(seen.context.agentOptions.maxTokens, 512);
  assert.equal(Object.hasOwn(seen.context.agentOptions, 'reasoningEffort'), true);
  assert.equal(seen.context.agentOptions.reasoningEffort, undefined);
});

test('known backend without agentOptions capability fails closed before preflight', async () => {
  const { subagents, calls } = fixture({ provider: { capabilities: { agentOptions: false } } });
  await assert.rejects(
    subagents.startActivation(specOf()),
    (error) => error.code === ROUTE_CODES.BACKEND_CAPABILITY_UNSUPPORTED
      && /cannot enforce the selected route/.test(error.message),
  );
  assert.equal(calls.some(call => call.kind === 'original'), false);
});

test('unknown backend is left to the platform provider error and still preflights', async () => {
  const { subagents, calls, events } = fixture({ provider: undefined });

  assert.equal(await subagents.startActivation(specOf()), 'activation');
  assert.deepEqual(events, ['policy', ['preflight', FLASH], 'original']);
  assert.equal(calls.filter(call => call.kind === 'original').length, 1);
});

test('preflight failure is explicit and never falls back to the parent model', async () => {
  const boom = new Error('resolveCallConfig failed');
  const { subagents, calls } = fixture({
    preflight: async () => {
      throw boom;
    },
  });

  await assert.rejects(
    subagents.startActivation(specOf()),
    (error) => error.code === ROUTE_CODES.PREFLIGHT_FAILED
      && error.cause === boom
      && /route preflight failed/.test(error.message),
  );
  assert.equal(calls.some(call => call.kind === 'original'), false);
});

test('an externally aborted signal is reported as aborted, not as timeout', async () => {
  const controller = new AbortController();
  controller.abort(new Error('caller cancelled'));
  const { subagents, calls } = fixture({ preflightTimeoutMs: 10 });

  await assert.rejects(
    subagents.startActivation(specOf(undefined, controller.signal)),
    (error) => error.code === ROUTE_CODES.PREFLIGHT_ABORTED
      && error.code !== ROUTE_CODES.PREFLIGHT_TIMEOUT,
  );
  assert.equal(calls.some(call => call.kind === 'original'), false);
});

test('abort observed during preflight is reported as aborted', async () => {
  const controller = new AbortController();
  const { subagents } = fixture({
    preflight: async () => {
      controller.abort(new Error('cancelled mid-flight'));
      throw new Error('preflight saw abort');
    },
  });

  await assert.rejects(
    subagents.startActivation(specOf(undefined, controller.signal)),
    (error) => error.code === ROUTE_CODES.PREFLIGHT_ABORTED,
  );
});

test('preflight deadline is enforced as a timeout', async () => {
  const { subagents, calls } = fixture({
    preflightTimeoutMs: 20,
    preflight: (route, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });

  await assert.rejects(
    subagents.startActivation(specOf()),
    (error) => error.code === ROUTE_CODES.PREFLIGHT_TIMEOUT
      && /timed out after 20ms/.test(error.message),
  );
  assert.equal(calls.some(call => call.kind === 'original'), false);
});

test('original dispatch exceptions propagate unchanged', async () => {
  const boom = new Error('dispatch failed');
  const { subagents } = fixture({
    startActivation: async () => {
      throw boom;
    },
  });

  await assert.rejects(subagents.startActivation(specOf()), (error) => error === boom);
});

test('the original method receives the wrapper receiver', async () => {
  const { subagents, calls } = fixture();
  const receiver = { marker: 'receiver' };

  await subagents.startActivation.call(receiver, specOf());
  assert.equal(calls.filter(call => call.kind === 'original')[0].receiver, receiver);
});

test('repeated installation is reference counted and never stacks wrappers', async () => {
  const subagents = {
    async startActivation() {
      return 'activation';
    },
    getProvider() {
      return { capabilities: { agentOptions: true } };
    },
  };
  let policyCalls = 0;
  let preflightCalls = 0;
  const dependencies = {
    subagents,
    expectedStateVersion: EXPECTED,
    resolvePolicy: async () => {
      policyCalls += 1;
      return policy();
    },
    preflight: async () => {
      preflightCalls += 1;
    },
  };

  const original = subagents.startActivation;
  const first = installRouteActivation(dependencies);
  const second = installRouteActivation(dependencies);
  assert.equal(subagents.startActivation, first.wrapper);
  assert.equal(second.wrapper, first.wrapper);

  await subagents.startActivation(specOf());
  assert.equal(policyCalls, 1);
  assert.equal(preflightCalls, 1);

  assert.deepEqual(first.dispose(), { restored: false, reason: 'still-installed' });
  assert.equal(subagents.startActivation, first.wrapper);
  assert.deepEqual(second.dispose(), { restored: true });
  assert.equal(subagents.startActivation, original);
});

test('prototype method is restored by deleting the own wrapper', async () => {
  let calls = 0;
  const prototype = {
    async startActivation() {
      calls += 1;
      return 'prototype';
    },
  };
  const subagents = Object.create(prototype);
  subagents.getProvider = () => ({ capabilities: { agentOptions: true } });
  const original = subagents.startActivation;

  const installation = installRouteActivation({
    subagents,
    expectedStateVersion: EXPECTED,
    resolvePolicy: async () => null,
    preflight: async () => {},
  });

  assert.equal(Object.hasOwn(subagents, 'startActivation'), true);
  assert.notEqual(subagents.startActivation, original);
  assert.deepEqual(installation.dispose(), { restored: true });
  assert.equal(Object.hasOwn(subagents, 'startActivation'), false);
  assert.equal(subagents.startActivation, original);
  assert.equal(await subagents.startActivation(specOf()), 'prototype');
  assert.equal(calls, 1);
});

test('an own descriptor is restored field for field', async () => {
  const subagents = {
    getProvider: () => ({ capabilities: { agentOptions: true } }),
  };
  const original = async () => 'original';
  Object.defineProperty(subagents, 'startActivation', {
    value: original,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  const before = Object.getOwnPropertyDescriptor(subagents, 'startActivation');

  const installation = installRouteActivation({
    subagents,
    expectedStateVersion: EXPECTED,
    resolvePolicy: async () => null,
    preflight: async () => {},
  });
  assert.equal(installation.dispose().restored, true);

  const after = Object.getOwnPropertyDescriptor(subagents, 'startActivation');
  assert.deepEqual(after, before);
  assert.equal(after.enumerable, true);
  assert.equal(after.configurable, true);
  assert.equal(after.writable, true);
  assert.equal(after.value, original);
});

test('a foreign replacement is never overwritten during disposal', async () => {
  const subagents = {
    async startActivation() {
      return 'original';
    },
    getProvider: () => ({ capabilities: { agentOptions: true } }),
  };
  const installation = installRouteActivation({
    subagents,
    expectedStateVersion: EXPECTED,
    resolvePolicy: async () => null,
    preflight: async () => {},
  });
  const foreign = async () => 'foreign';
  subagents.startActivation = foreign;

  assert.deepEqual(installation.dispose(), { restored: false, reason: 'superseded' });
  assert.equal(subagents.startActivation, foreign);
});

test('dispose is idempotent', () => {
  const subagents = {
    async startActivation() {
      return 'original';
    },
    getProvider: () => ({ capabilities: { agentOptions: true } }),
  };
  const installation = installRouteActivation({
    subagents,
    expectedStateVersion: EXPECTED,
    resolvePolicy: async () => null,
    preflight: async () => {},
  });

  assert.equal(installation.dispose().restored, true);
  assert.deepEqual(installation.dispose(), { restored: false, reason: 'disposed' });
  assert.equal(subagents.startActivation.name, 'startActivation');
});

test('installation validates its required dependencies', () => {
  const subagents = {};
  assert.throws(
    () => installRouteActivation({ subagents }),
    /options.resolvePolicy must be a function/,
  );
  assert.throws(
    () => installRouteActivation({
      subagents,
      resolvePolicy: async () => null,
      expectedStateVersion: 0,
      preflight: async () => {},
    }),
    /expectedStateVersion must be a positive integer/,
  );
  assert.throws(
    () => installRouteActivation({
      subagents,
      resolvePolicy: async () => null,
      expectedStateVersion: 1,
    }),
    /options.preflight or options.llm.resolveCallConfig is required/,
  );
  assert.throws(
    () => installRouteActivation({
      subagents: { getProvider: () => ({ capabilities: { agentOptions: true } }) },
      resolvePolicy: async () => null,
      expectedStateVersion: 1,
      preflight: async () => {},
    }),
    /subagents.startActivation is unavailable/,
  );
});
