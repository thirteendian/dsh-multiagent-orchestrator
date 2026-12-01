import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROUTE_CODES,
  RouteDecisionError,
  assertBackendSupportsAgentOptions,
  backendCapability,
  decideRoute,
  isCompleteRoute,
  routeKey,
} from '../src/route-facts.js';

const EXPECTED = 1;
const FLASH = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-flash' });
const PRO = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-pro' });
const THIRD = Object.freeze({ provider: 'third-provider', model: 'third-model' });

const policy = (overrides = {}) => ({
  enabled: true,
  allowedModels: [FLASH],
  stateVersion: EXPECTED,
  ...overrides,
});

const specOf = (agentOptions) => ({
  provider: 'spawn',
  prompt: 'task',
  signal: new AbortController().signal,
  parent: { id: 'parent-session' },
  ...(agentOptions === undefined ? {} : { agentOptions }),
});

const decide = (input) => decideRoute({ expectedStateVersion: EXPECTED, ...input });

test('exposes stable codes and a RouteDecisionError carrying details', () => {
  assert.equal(Object.isFrozen(ROUTE_CODES), true);
  assert.equal(ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED, 'ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED');

  const cause = new Error('root cause');
  const error = new RouteDecisionError(ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED, 'missing', {
    cause,
    parentSessionId: 'p',
  });
  assert.equal(error.name, 'RouteDecisionError');
  assert.equal(error.code, ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED);
  assert.equal(error.cause, cause);
  assert.equal(error.details.parentSessionId, 'p');
  assert.equal(Object.isFrozen(error.details), true);
});

test('disabled route lock passes the original spec through', () => {
  const spec = specOf({ ...PRO, reasoningEffort: 'high' });
  const result = decide({ spec, policy: policy({ enabled: false, allowedModels: [] }) });

  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'disabled');
  assert.equal(result.spec, spec);
});

test('disabled route lock wins over an unrecognized projection version', () => {
  const spec = specOf({ ...PRO, reasoningEffort: 'high' });
  for (const disabled of [
    { enabled: false },
    { enabled: false, allowedModels: [], stateVersion: 99 },
  ]) {
    const result = decide({ spec, policy: disabled });
    assert.equal(result.action, 'skip');
    assert.equal(result.reason, 'disabled');
    assert.equal(result.spec, spec);
  }
});

test('missing policy fails closed in enforce mode and is reported as policy_missing', () => {
  for (const missing of [null, undefined, { status: 'missing' }, { policy: null }]) {
    assert.throws(
      () => decide({ spec: specOf(), policy: missing }),
      (error) => error instanceof RouteDecisionError
        && error.code === ROUTE_CODES.POLICY_MISSING_NEW_SESSION_REQUIRED
        && /new coordinator Session/i.test(error.message)
        && error.details.parentSessionId === 'parent-session',
    );
  }
});

test('missing policy passes in audit mode with a one-shot warning marker', () => {
  const spec = specOf();
  const result = decide({ spec, policy: null, mode: 'audit' });

  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'policy_missing');
  assert.equal(result.warn, true);
  assert.equal(result.spec, spec);
});

test('stateVersion mismatch fails closed instead of inheriting the parent model', () => {
  for (const stateVersion of [2, 0, '1', undefined]) {
    assert.throws(
      () => decide({ spec: specOf(), policy: policy({ stateVersion }) }),
      (error) => error instanceof RouteDecisionError
        && error.code === ROUTE_CODES.POLICY_STATE_VERSION_UNSUPPORTED
        && /upgrade DeepSeek Harness or re-run setup/i.test(error.message),
    );
  }
});

test('accepts a versioned policy envelope without changing route behavior', () => {
  const result = decide({
    spec: specOf(),
    policy: { stateVersion: EXPECTED, policy: { enabled: true, allowedModels: [PRO] } },
  });

  assert.equal(result.action, 'apply');
  assert.deepEqual(result.route, PRO);
});

test('explicit allowed route is retained with its explicit effort and options', () => {
  const agentOptions = { ...PRO, reasoningEffort: 'high', maxTokens: 2048 };
  const spec = specOf(agentOptions);
  const result = decide({ spec, policy: policy({ allowedModels: [FLASH, PRO] }) });

  assert.equal(result.action, 'apply');
  assert.equal(result.reason, 'explicit');
  assert.notEqual(result.spec, spec);
  assert.deepEqual(result.agentOptions, { ...PRO, reasoningEffort: 'high', maxTokens: 2048 });
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.equal(result.agentOptions.reasoningEffort, 'high');
  assert.deepEqual(result.route, { ...PRO, reasoningEffort: 'high' });
  assert.deepEqual(spec.agentOptions, agentOptions);
});

test('global default effort fills a missing effort on an explicitly allowed route', () => {
  for (const requested of [{ ...PRO }, { ...PRO, reasoningEffort: '' }]) {
    const spec = specOf(requested);
    const result = decide({
      spec,
      policy: policy({ allowedModels: [FLASH, PRO], defaultReasoningEffort: 'high' }),
    });

    assert.equal(result.action, 'apply');
    assert.equal(result.reason, 'explicit');
    assert.equal(result.agentOptions.reasoningEffort, 'high');
    assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
    assert.deepEqual(result.route, { ...PRO, reasoningEffort: 'high' });
    assert.equal(Object.hasOwn(requested, 'reasoningEffort'), requested.reasoningEffort === '');
  }
});

test('an explicit effort wins over the global default', () => {
  const result = decide({
    spec: specOf({ ...PRO, reasoningEffort: 'max' }),
    policy: policy({ allowedModels: [FLASH, PRO], defaultReasoningEffort: 'low' }),
  });

  assert.equal(result.agentOptions.reasoningEffort, 'max');
  assert.deepEqual(result.route, { ...PRO, reasoningEffort: 'max' });
});

test('omitted route falls back to allowedModels[0] with own undefined effort', () => {
  const spec = specOf();
  const result = decide({
    spec,
    policy: policy({ allowedModels: [FLASH, PRO] }),
  });

  assert.equal(result.action, 'apply');
  assert.equal(result.reason, 'default');
  assert.deepEqual(result.route, FLASH);
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.equal(result.agentOptions.reasoningEffort, undefined);
  assert.equal(result.spec.agentOptions, result.agentOptions);
  assert.equal(spec.agentOptions, undefined);
});

test('global default effort is applied when the route itself is defaulted', () => {
  const result = decide({
    spec: specOf(),
    policy: policy({ allowedModels: [FLASH, PRO], defaultReasoningEffort: 'medium' }),
  });

  assert.equal(result.reason, 'default');
  assert.equal(result.agentOptions.reasoningEffort, 'medium');
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.deepEqual(result.route, { ...FLASH, reasoningEffort: 'medium' });
});

test('global default effort is applied on partial and overreach fallbacks', () => {
  const cases = [
    [{ provider: PRO.provider, maxTokens: 1024 }, 'partial'],
    [{ ...THIRD, maxTokens: 4096 }, 'fallback'],
  ];
  for (const [requested, reason] of cases) {
    const spec = specOf(requested);
    const result = decide({
      spec,
      policy: policy({ allowedModels: [FLASH, PRO], defaultReasoningEffort: 'medium' }),
    });

    assert.equal(result.reason, reason);
    assert.deepEqual(result.route, { ...FLASH, reasoningEffort: 'medium' });
    assert.equal(result.agentOptions.reasoningEffort, 'medium');
    assert.equal(result.agentOptions.maxTokens, requested.maxTokens);
    assert.deepEqual(spec.agentOptions, requested);
  }
});

test('a fallback route change replaces an explicit effort with the global default', () => {
  const result = decide({
    spec: specOf({ ...THIRD, reasoningEffort: 'high', maxTokens: 4096 }),
    policy: policy({ allowedModels: [FLASH, PRO], defaultReasoningEffort: 'low' }),
  });

  assert.equal(result.reason, 'fallback');
  assert.deepEqual(result.route, { ...FLASH, reasoningEffort: 'low' });
  assert.equal(result.agentOptions.reasoningEffort, 'low');
  assert.equal(result.agentOptions.maxTokens, 4096);
});

test('an unconfigured or empty default clears any fallback effort', () => {
  const requests = [undefined, { ...THIRD, reasoningEffort: 'high' }];
  for (const currentPolicy of [
    policy(),
    policy({ defaultReasoningEffort: '' }),
    policy({ defaultReasoningEffort: null }),
  ]) {
    for (const requested of requests) {
      const result = decide({ spec: specOf(requested), policy: currentPolicy });
      assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
      assert.equal(result.agentOptions.reasoningEffort, undefined);
      assert.equal(Object.hasOwn(result.route, 'reasoningEffort'), false);
    }
  }
});

test('the policy envelope forwards its optional default effort', () => {
  const result = decide({
    spec: specOf(),
    policy: {
      stateVersion: EXPECTED,
      defaultReasoningEffort: 'high',
      policy: { enabled: true, allowedModels: [PRO] },
    },
  });

  assert.equal(result.reason, 'default');
  assert.equal(result.agentOptions.reasoningEffort, 'high');
  assert.deepEqual(result.route, { ...PRO, reasoningEffort: 'high' });
});

test('disabled route lock ignores an otherwise malformed default effort', () => {
  const spec = specOf({ ...PRO, reasoningEffort: 'high' });
  const result = decide({
    spec,
    policy: { enabled: false, allowedModels: [], defaultReasoningEffort: 42 },
  });

  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'disabled');
  assert.equal(result.spec, spec);
});

test('partial request falls back to allowedModels[0] and clears inherited effort', () => {
  const agentOptions = { provider: PRO.provider, reasoningEffort: 'max', maxTokens: 4096 };
  const spec = specOf(agentOptions);
  const result = decide({ spec, policy: policy({ allowedModels: [FLASH, PRO] }) });

  assert.equal(result.reason, 'partial');
  assert.deepEqual(result.route, FLASH);
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.equal(result.agentOptions.reasoningEffort, undefined);
  assert.equal(result.agentOptions.maxTokens, 4096);
  assert.equal(spec.agentOptions.reasoningEffort, 'max');
});

test('overreach falls back to allowedModels[0] while preserving other options', () => {
  const agentOptions = { ...THIRD, reasoningEffort: 'max', maxTokens: 4096 };
  const spec = specOf(agentOptions);
  const result = decide({ spec, policy: policy({ allowedModels: [FLASH, PRO] }) });

  assert.equal(result.reason, 'fallback');
  assert.deepEqual(result.route, FLASH);
  assert.equal(result.agentOptions.provider, FLASH.provider);
  assert.equal(result.agentOptions.model, FLASH.model);
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.equal(result.agentOptions.reasoningEffort, undefined);
  assert.equal(result.agentOptions.maxTokens, 4096);
  // The caller's object is never mutated.
  assert.deepEqual(spec.agentOptions, agentOptions);
});

test('fallback clears effort even when the configured route carries one', () => {
  const configured = { ...FLASH, reasoningEffort: 'high' };
  const result = decide({
    spec: specOf({ ...PRO, reasoningEffort: 'high' }),
    policy: policy({ allowedModels: [configured] }),
  });

  assert.equal(result.route.reasoningEffort, undefined);
  assert.equal(Object.hasOwn(result.agentOptions, 'reasoningEffort'), true);
  assert.equal(result.agentOptions.reasoningEffort, undefined);
});

test('works with frozen inputs and preserves unrelated spec fields', () => {
  const agentOptions = Object.freeze({ ...THIRD, reasoningEffort: 'max', maxTokens: 4096 });
  const spec = Object.freeze({
    provider: 'spawn',
    delivery: 'parent',
    parent: Object.freeze({ id: 'parent-session' }),
    agentOptions,
  });
  const result = decide({ spec, policy: policy({ allowedModels: [FLASH] }) });

  assert.equal(result.spec.provider, 'spawn');
  assert.equal(result.spec.delivery, 'parent');
  assert.equal(result.spec.parent, spec.parent);
  assert.equal(result.agentOptions.maxTokens, 4096);
  assert.equal(agentOptions.maxTokens, 4096);
});

test('rejects malformed enabled policies', () => {
  const invalidPolicies = [
    policy({ allowedModels: [] }),
    policy({ allowedModels: [{ provider: 'x' }] }),
    policy({ allowedModels: [{ provider: '', model: 'm' }] }),
    policy({ allowedModels: 'nope' }),
    policy({ enabled: 'yes' }),
    policy({ enabled: undefined }),
    policy({ defaultReasoningEffort: 42 }),
    [],
  ];
  for (const candidate of invalidPolicies) {
    assert.throws(
      () => decide({ spec: specOf(), policy: candidate }),
      (error) => error instanceof RouteDecisionError && error.code === ROUTE_CODES.POLICY_INVALID,
      `expected POLICY_INVALID for ${JSON.stringify(candidate)}`,
    );
  }
});

test('rejects invalid expected versions and modes before reading policy', () => {
  assert.throws(
    () => decideRoute({ spec: specOf(), policy: null, expectedStateVersion: 0 }),
    /expectedStateVersion must be a positive integer/,
  );
  assert.throws(
    () => decideRoute({ spec: specOf(), policy: null, expectedStateVersion: 1, mode: 'report' }),
    /unknown mode/,
  );
});

test('route helpers classify complete routes and identity ignores effort', () => {
  assert.equal(isCompleteRoute(FLASH), true);
  assert.equal(isCompleteRoute({ provider: 'p' }), false);
  assert.equal(isCompleteRoute({ provider: 'p', model: '' }), false);
  assert.equal(isCompleteRoute(null), false);
  assert.equal(routeKey({ ...FLASH, reasoningEffort: 'high' }), routeKey(FLASH));
  assert.notEqual(routeKey(FLASH), routeKey(PRO));
});

test('backend capability distinguishes supported, unknown and unsupported', () => {
  assert.equal(backendCapability(undefined, 'spawn'), 'unknown');
  assert.equal(backendCapability(() => undefined, 'spawn'), 'unknown');
  assert.equal(backendCapability(() => ({ capabilities: { agentOptions: true } }), 'spawn'), 'supported');
  assert.equal(backendCapability(() => ({ capabilities: { agentOptions: false } }), 'acp'), 'unsupported');
  assert.equal(backendCapability(() => ({ capabilities: {} }), 'acp'), 'unsupported');
});

test('known backend without agentOptions fails closed with the selected route in the message', () => {
  assert.doesNotThrow(() => assertBackendSupportsAgentOptions(() => undefined, 'external', FLASH));
  assert.doesNotThrow(() => assertBackendSupportsAgentOptions(
    () => ({ capabilities: { agentOptions: true } }),
    'spawn',
    FLASH,
  ));

  assert.throws(
    () => assertBackendSupportsAgentOptions(() => ({ capabilities: { agentOptions: false } }), 'external', FLASH),
    (error) => error instanceof RouteDecisionError
      && error.code === ROUTE_CODES.BACKEND_CAPABILITY_UNSUPPORTED
      && /cannot enforce the selected route deepseek-account\/deepseek-flash/.test(error.message)
      && error.details.backend === 'external',
  );
});
