import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUBAGENT_MODEL_SELECTION_POLICY_EVENT,
  SUBAGENT_MODEL_SELECTION_POLICY_KEY,
  SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION,
  assertAllowedModelRoutes,
  readSubagentModelSelectionPolicy,
  registerSubagentModelSelectionPolicy,
  subagentModelSelectionPolicy,
  subagentModelSelectionPolicyDefinition,
  subagentModelSelectionPolicySchema,
} from '../src/session-model-policy.js';

const route = (provider = 'deepseek', model = 'deepseek-chat') => ({ provider, model });

const policyEvent = (allowedModels) => ({
  type: SUBAGENT_MODEL_SELECTION_POLICY_EVENT,
  data: { allowedModels },
});

const session = (id = 'session-1') => ({ id });

/**
 * Faithful slice of the rc.5 projection registry: reference counting, the
 * stateVersion and wire.summary conflict checks, and a registration value that
 * is both callable (the effect disposer) and thenable (yielding the handle).
 */
function createFakeRegistry() {
  const live = new Map();
  const log = [];

  function makeRegistration(entry, released) {
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      log.push(['dispose', entry.def.key]);
      if (entry.refs > 0) entry.refs -= 1;
      if (entry.refs === 0) live.delete(entry.def.key);
    };
    return Object.assign(dispose, {
      then: (onFulfilled, onRejected) => released.then(onFulfilled, onRejected),
      catch: (onRejected) => released.catch(onRejected),
      finally: (onFinally) => released.finally(onFinally),
    });
  }

  function handleFor(entry) {
    return {
      stateOf: () => entry.state,
      dispose: async () => {
        log.push(['handle-dispose', entry.def.key]);
        if (entry.refs > 0) entry.refs -= 1;
        if (entry.refs === 0) live.delete(entry.def.key);
      },
    };
  }

  function register(definition) {
    log.push(['register', definition.key, definition.stateVersion]);
    const existing = live.get(definition.key);
    if (existing && existing.refs > 0) {
      if (existing.def.stateVersion !== definition.stateVersion) {
        return Promise.reject(new Error(
          `session projection key ${JSON.stringify(definition.key)} is already registered at stateVersion `
          + `${existing.def.stateVersion}; refusing to share it with stateVersion ${definition.stateVersion}`,
        ));
      }
      if (existing.def.wire?.summary !== definition.wire?.summary) {
        return Promise.reject(new Error(
          `session projection key ${JSON.stringify(definition.key)} is already registered with a different wire summary`,
        ));
      }
      existing.refs += 1;
      return makeRegistration(existing, Promise.resolve(handleFor(existing)));
    }
    const entry = {
      def: definition,
      refs: 1,
      state: definition.init({}, 0),
    };
    live.set(definition.key, entry);
    return makeRegistration(entry, Promise.resolve(handleFor(entry)));
  }

  return { register, live, log };
}

test('definition matches the rc.5 projection contract', () => {
  assert.equal(SUBAGENT_MODEL_SELECTION_POLICY_KEY, 'subagentModelSelectionPolicy');
  assert.equal(SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION, 1);
  assert.equal(SUBAGENT_MODEL_SELECTION_POLICY_EVENT, 'subagent/model-selection-policy');

  assert.equal(subagentModelSelectionPolicyDefinition.key, SUBAGENT_MODEL_SELECTION_POLICY_KEY);
  assert.equal(subagentModelSelectionPolicyDefinition.stateVersion, SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION);
  assert.equal(subagentModelSelectionPolicyDefinition.stateSchema, subagentModelSelectionPolicySchema);
  assert.equal('wire' in subagentModelSelectionPolicyDefinition, false);
  assert.equal(subagentModelSelectionPolicyDefinition.init({}, 0), null);
  assert.equal(typeof subagentModelSelectionPolicyDefinition.apply, 'function');
});

test('apply folds the first policy event into a detached canonical route array', () => {
  const first = { provider: 'deepseek', model: 'deepseek-chat' };
  const second = { provider: 'anthropic', model: 'claude-sonnet-4-5', extra: 'dropped' };
  const state = subagentModelSelectionPolicyDefinition.apply(null, policyEvent([first, second]));

  assert.deepEqual(state, [
    { provider: 'deepseek', model: 'deepseek-chat' },
    { provider: 'anthropic', model: 'claude-sonnet-4-5' },
  ]);
  assert.notEqual(state, first);
  assert.ok(Array.isArray(state));
  assert.equal('extra' in state[1], false);
});

test('apply ignores policy events after the first write and all unrelated events', () => {
  const state = [route('deepseek', 'deepseek-chat')];
  const later = policyEvent([route('openai', 'gpt-5')]);

  assert.equal(subagentModelSelectionPolicyDefinition.apply(state, later), state);
  // Later events are not validated once the first policy has been folded.
  assert.equal(
    subagentModelSelectionPolicyDefinition.apply(state, policyEvent([])),
    state,
  );
  assert.equal(
    subagentModelSelectionPolicyDefinition.apply(null, { type: 'session/end-seed', data: {} }),
    null,
  );
});

test('apply rejects empty, malformed, and duplicate policy routes', () => {
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(null, policyEvent([])),
    /subagent\/model-selection-policy requires at least one route/,
  );
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(null, policyEvent(null)),
    /subagent model selection requires an array of routes/,
  );
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(null, policyEvent([{ provider: 'a' }])),
    /subagent model selection requires non-empty provider and model ids/,
  );
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(null, policyEvent([{ provider: '', model: 'b' }])),
    /subagent model selection requires non-empty provider and model ids/,
  );
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(
      null,
      policyEvent([route('a', 'b'), route('a', 'b')]),
    ),
    /subagent model selection repeats route "a\/b"/,
  );
  assert.throws(
    () => subagentModelSelectionPolicyDefinition.apply(null, {
      type: SUBAGENT_MODEL_SELECTION_POLICY_EVENT,
    }),
    /subagent model selection requires an array of routes/,
  );
});

test('assertAllowedModelRoutes mirrors the platform event boundary', () => {
  assert.doesNotThrow(() => assertAllowedModelRoutes([]));
  assert.doesNotThrow(() => assertAllowedModelRoutes([{ provider: 'a', model: 'b', extra: 1 }]));
  assert.throws(() => assertAllowedModelRoutes('nope'), /array of routes/);
  assert.throws(() => assertAllowedModelRoutes([null]), /non-empty provider and model ids/);
  assert.throws(() => assertAllowedModelRoutes([{ provider: 'a' }]), /non-empty provider and model ids/);
  assert.throws(
    () => assertAllowedModelRoutes([route('a', 'b'), route('a', 'b')]),
    /repeats route "a\/b"/,
  );
});

test('stateSchema mirrors the rc.5 nullable strict route array', () => {
  assert.equal(subagentModelSelectionPolicySchema.parse(null), null);

  const source = [route('a', 'b')];
  const parsed = subagentModelSelectionPolicySchema.parse(source);
  assert.deepEqual(parsed, source);
  assert.notEqual(parsed, source);
  assert.notEqual(parsed[0], source[0]);

  // Duplicates pass the durable schema in rc.5; apply rejects them instead.
  assert.deepEqual(
    subagentModelSelectionPolicySchema.parse([route('a', 'b'), route('a', 'b')]),
    [route('a', 'b'), route('a', 'b')],
  );

  assert.throws(() => subagentModelSelectionPolicySchema.parse(undefined), /must be null or an array/);
  assert.throws(() => subagentModelSelectionPolicySchema.parse({}), /must be null or an array/);
  assert.throws(() => subagentModelSelectionPolicySchema.parse([]), /at least one route/);
  assert.throws(() => subagentModelSelectionPolicySchema.parse([{ provider: 'a' }]), /must contain only/);
  assert.throws(
    () => subagentModelSelectionPolicySchema.parse([{ provider: 'a', model: 'b', extra: true }]),
    /must contain only/,
  );
  assert.throws(() => subagentModelSelectionPolicySchema.parse([null]), /must be an object/);
  assert.throws(() => subagentModelSelectionPolicySchema.parse([[]]), /must be an object/);
  assert.throws(
    () => subagentModelSelectionPolicySchema.parse([{ provider: 'a', model: '' }]),
    /non-empty provider and model ids/,
  );
});

test('stateSchema exposes safeParse and Standard Schema validation', () => {
  const ok = subagentModelSelectionPolicySchema.safeParse([route('a', 'b')]);
  assert.equal(ok.success, true);
  assert.deepEqual(ok.data, [route('a', 'b')]);

  const bad = subagentModelSelectionPolicySchema.safeParse([]);
  assert.equal(bad.success, false);
  assert.match(bad.error.message, /at least one route/);

  const standard = subagentModelSelectionPolicySchema['~standard'];
  assert.equal(standard.version, 1);
  assert.deepEqual(standard.validate([route('a', 'b')]).value, [route('a', 'b')]);
  assert.deepEqual(standard.validate(null).value, null);
  const issue = standard.validate([]);
  assert.equal(Array.isArray(issue.issues), true);
  assert.match(issue.issues[0].message, /at least one route/);
});

test('read returns a detached clone, or undefined when no policy was recorded', () => {
  const current = session();
  const state = [route('a', 'b')];
  const handle = {
    stateOf(seen) {
      assert.equal(seen, current);
      return state;
    },
  };

  const read = readSubagentModelSelectionPolicy(handle, current);
  assert.deepEqual(read, [route('a', 'b')]);
  assert.notEqual(read, state);
  assert.notEqual(read[0], state[0]);
  read[0].provider = 'mutated';
  assert.equal(state[0].provider, 'a');

  assert.equal(readSubagentModelSelectionPolicy({ stateOf: () => null }, current), undefined);
  assert.equal(readSubagentModelSelectionPolicy({ stateOf: () => undefined }, current), undefined);
  assert.equal(subagentModelSelectionPolicy, readSubagentModelSelectionPolicy);
});

test('read fails closed on shape drift and missing handles', () => {
  const current = session();
  assert.throws(
    () => readSubagentModelSelectionPolicy({ stateOf: () => 'not-an-array' }, current),
    /read a non-array policy state/,
  );
  assert.throws(
    () => readSubagentModelSelectionPolicy({}, current),
    /requires an awaited projection handle/,
  );
});

test('register shares the rc.5 unit and releases it by reference count', async () => {
  const registry = createFakeRegistry();
  const first = registerSubagentModelSelectionPolicy((definition) => registry.register(definition));
  const second = registerSubagentModelSelectionPolicy({
    register: (definition) => registry.register(definition),
  });

  assert.equal(first.handle, undefined);
  assert.equal(second.handle, undefined);
  assert.equal(first.disposer, first.dispose);
  assert.equal(second.disposer, second.dispose);

  const [firstHandle, secondHandle] = await Promise.all([first.ready, second.ready]);
  assert.equal(first.handle, firstHandle);
  assert.equal(second.handle, secondHandle);
  assert.equal(registry.live.get(SUBAGENT_MODEL_SELECTION_POLICY_KEY).refs, 2);
  assert.equal(
    registry.live.get(SUBAGENT_MODEL_SELECTION_POLICY_KEY).def,
    subagentModelSelectionPolicyDefinition,
  );

  await first.dispose();
  assert.equal(registry.live.get(SUBAGENT_MODEL_SELECTION_POLICY_KEY).refs, 1);
  await first.dispose();
  assert.equal(registry.live.get(SUBAGENT_MODEL_SELECTION_POLICY_KEY).refs, 1);
  await second.dispose();
  assert.equal(registry.live.has(SUBAGENT_MODEL_SELECTION_POLICY_KEY), false);
});

test('a registry fold is visible through the handle and read stays detached', async () => {
  const registry = createFakeRegistry();
  const registration = registerSubagentModelSelectionPolicy((definition) => registry.register(definition));
  const handle = await registration.ready;
  const entry = registry.live.get(SUBAGENT_MODEL_SELECTION_POLICY_KEY);

  entry.state = entry.def.apply(entry.state, policyEvent([route('a', 'b')]));
  const read = readSubagentModelSelectionPolicy(registration, session());
  assert.deepEqual(read, [route('a', 'b')]);
  assert.notEqual(read, entry.state);

  entry.state = entry.def.apply(entry.state, policyEvent([route('x', 'y')]));
  assert.deepEqual(readSubagentModelSelectionPolicy(handle, session()), [route('a', 'b')]);

  await registration.dispose();
});

test('register rejects a stateVersion conflict and still disposes cleanly', async () => {
  const registry = createFakeRegistry();
  const seeded = registry.register({
    ...subagentModelSelectionPolicyDefinition,
    stateVersion: SUBAGENT_MODEL_SELECTION_POLICY_STATE_VERSION + 1,
  });
  await seeded;

  const attempt = registerSubagentModelSelectionPolicy((definition) => registry.register(definition));
  await assert.rejects(attempt.ready, /already registered at stateVersion 2/);
  assert.equal(attempt.handle, undefined);
  await attempt.dispose();
});

test('register rejects a wire summary conflict', async () => {
  const registry = createFakeRegistry();
  const seeded = registry.register({
    ...subagentModelSelectionPolicyDefinition,
    wire: { summary: true, view: () => null, parse: () => null },
  });
  await seeded;

  const attempt = registerSubagentModelSelectionPolicy((definition) => registry.register(definition));
  await assert.rejects(attempt.ready, /different wire summary/);
  await attempt.dispose();
});

test('dispose waits for a pending handle and releases it exactly once', async () => {
  let releaseHandle;
  let disposed = 0;
  const handle = {
    stateOf: () => [route('a', 'b')],
    dispose: async () => {
      disposed += 1;
    },
  };
  const gate = new Promise((resolve) => {
    releaseHandle = resolve;
  });

  const registration = registerSubagentModelSelectionPolicy(() => gate);
  const disposal = registration.dispose();
  assert.equal(disposed, 0);

  releaseHandle(handle);
  await disposal;
  assert.equal(disposed, 1);
  assert.equal(registration.handle, handle);
  assert.deepEqual(
    readSubagentModelSelectionPolicy(registration, session()),
    [route('a', 'b')],
  );

  await registration.dispose();
  assert.equal(disposed, 1);
});

test('dispose is quiet when registration failed', async () => {
  const registration = registerSubagentModelSelectionPolicy(
    () => Promise.reject(new Error('registry unavailable')),
  );
  await assert.rejects(registration.ready, /registry unavailable/);
  await registration.dispose();
});

test('register rejects a resolved value that is not a projection handle', async () => {
  const registration = registerSubagentModelSelectionPolicy(() => Promise.resolve({}));
  await assert.rejects(registration.ready, /did not resolve to a projection handle/);
  await registration.dispose();
});

test('register rejects an invalid registry seam', () => {
  assert.throws(
    () => registerSubagentModelSelectionPolicy(null),
    /requires ctx\.sessionProjections\.register/,
  );
  assert.throws(
    () => registerSubagentModelSelectionPolicy({ register: 1 }),
    /requires ctx\.sessionProjections\.register/,
  );
});

test('register requires the seam to stay bound to its service', () => {
  const service = {
    sessionProjections: {
      name: 'projections',
      register() {
        if (this?.name !== 'projections') throw new TypeError('projection register lost its this');
        return Promise.resolve({ stateOf: () => null });
      },
    },
  };

  const bare = service.sessionProjections.register;
  assert.throws(
    () => registerSubagentModelSelectionPolicy(bare),
    /projection register lost its this/,
  );
  assert.doesNotThrow(
    () => registerSubagentModelSelectionPolicy(
      service.sessionProjections.register.bind(service.sessionProjections),
    ),
  );
});

test('read from a registration requires the handle to be ready', () => {
  const registration = registerSubagentModelSelectionPolicy(() => new Promise(() => {}));
  assert.throws(
    () => readSubagentModelSelectionPolicy(registration, session()),
    /requires an awaited projection handle/,
  );
});
