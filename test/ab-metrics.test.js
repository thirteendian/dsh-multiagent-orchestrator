import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyze, median } from '../scripts/ab-metrics.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/ab-metrics.mjs', import.meta.url));

const SCENARIO_IDS = [
  'single-file',
  'two-investigations',
  'shared-interface',
  'insufficient-info',
  'batch',
];

const GOOD_QUALITY = {
  acceptancePassRate: 1,
  evidenceCompleteRate: 1,
  evidenceMismatches: 0,
  writeScopeViolations: 0,
  unauthorizedInterfaceChanges: 0,
  missedHighRiskReviews: 0,
  reworks: 0,
  blockedRounds: 0,
  artifactsComplete: true,
};

/** Split an exact root-token total across the four buckets. */
function rootFor(total) {
  const uncachedInput = Math.floor(total * 0.25);
  const cacheRead = Math.floor(total * 0.5);
  const cacheWrite = 0;
  const output = total - uncachedInput - cacheRead - cacheWrite;
  return { uncachedInput, cacheRead, cacheWrite, output };
}

/** One fixed A/A2/B record; defaults to good quality and one accepted delivery. */
function record(arm, scenario, total, options = {}) {
  const {
    acceptedDeliveries = 1,
    quality = {},
    fixture,
    replicate,
    root,
    totalsRoot,
  } = options;
  const run = {
    arm,
    scenario,
    acceptedDeliveries,
    quality: { ...GOOD_QUALITY, ...quality },
  };
  if (totalsRoot !== undefined) run.totals = { root: totalsRoot };
  else run.root = root ?? rootFor(total);
  if (fixture !== undefined) run.fixture = fixture;
  if (replicate !== undefined) run.replicate = replicate;
  return run;
}

/** Five scenarios × three arms × three rounds; `badScenarios` replace 80 with 120. */
function fullMatrix(badScenarios = []) {
  const runs = [];
  for (const scenario of SCENARIO_IDS) {
    for (let round = 1; round <= 3; round += 1) {
      runs.push(record('A', scenario, 100, { replicate: round }));
      runs.push(record('A2', scenario, 100, { replicate: round }));
      runs.push(
        record('B', scenario, badScenarios.includes(scenario) ? 120 : 80, {
          replicate: round,
        }),
      );
    }
  }
  return { runs };
}

/** Real Host session snapshot shape: session root + totals.root + counts. */
function sessionSnapshot(arm, scenario, total, options = {}) {
  const {
    acceptedDeliveries = 1,
    quality = {},
    fixture,
    replicate,
    rootBuckets = rootFor(total),
    totalsBuckets = rootBuckets,
  } = options;
  const run = {
    recorded: true,
    arm,
    scenario,
    root: {
      id: 'root-session',
      role: 'root',
      status: 'ok',
      buckets: { ...rootBuckets },
      total,
    },
    totals: {
      root: {
        status: 'ok',
        buckets: { ...totalsBuckets },
        total,
      },
    },
    counts: { acceptedDeliveries, tasks: 1, workers: 2 },
    quality: { ...GOOD_QUALITY, ...quality },
  };
  if (fixture !== undefined) run.fixture = fixture;
  if (replicate !== undefined) run.replicate = replicate;
  return run;
}

function assertFiniteTree(value, path = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be finite, got ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertFiniteTree(item, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assertFiniteTree(child, `${path}.${key}`);
    }
  }
}

test('median handles odd/even/empty inputs without mutating the array', () => {
  assert.equal(median([]), null);
  assert.equal(median([7]), 7);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);

  const input = [3, 1, 2];
  assert.equal(median(input), 2);
  assert.deepEqual(input, [3, 1, 2]);
});

test('per-run metrics sum the four buckets and support totals.root aliases', () => {
  const result = analyze([
    record('A', 'single-file', 0, {
      acceptedDeliveries: 2,
      root: { uncachedInput: 10, cacheRead: 20, cacheWrite: 30, output: 40 },
    }),
    record('B', 'single-file', 0, {
      acceptedDeliveries: 2,
      totalsRoot: {
        uncachedInputTokens: 1,
        cacheReadTokens: 2,
        cacheWriteTokens: 3,
        outputTokens: 4,
      },
    }),
  ]);

  const armA = result.scenarios['single-file'].arms.A.runs[0];
  assert.equal(armA.rootTotal, 100);
  assert.equal(armA.perDelivery, 50);
  assert.equal(armA.uncachedProxy, 50);
  assert.equal(armA.perDeliveryUncached, 25);
  assert.deepEqual(armA.root, {
    uncachedInput: 10,
    cacheRead: 20,
    cacheWrite: 30,
    output: 40,
  });

  const armB = result.scenarios['single-file'].arms.B.runs[0];
  assert.equal(armB.rootTotal, 10);
  assert.equal(armB.perDelivery, 5);
  assert.equal(armB.uncachedProxy, 5);
  assert.equal(armB.perDeliveryUncached, 2.5);

  const cells = analyze({
    runs: [
      record('A', 'single-file', 100),
      record('A', 'single-file', 200),
      record('A', 'single-file', 300),
    ],
  });
  assert.deepEqual(cells.scenarios['single-file'].arms.A.perDelivery, {
    n: 3,
    median: 200,
    min: 100,
    max: 300,
  });
});

test('zero accepted deliveries are excluded instead of becoming Infinity/NaN', () => {
  const runs = [];
  for (const arm of ['A', 'A2']) {
    for (let round = 0; round < 3; round += 1) runs.push(record(arm, 'single-file', 100));
  }
  runs.push(
    record('B', 'single-file', 0, {
      acceptedDeliveries: 0,
      root: { uncachedInput: 800, cacheRead: 100, cacheWrite: 50, output: 50 },
    }),
  );
  runs.push(record('B', 'single-file', 80));
  runs.push(record('B', 'single-file', 80));

  const result = analyze({ runs });
  const armB = result.scenarios['single-file'].arms.B;

  assert.equal(armB.zeroDeliveryRuns, 1);
  assert.equal(armB.runs[0].perDelivery, null);
  assert.equal(armB.runs[0].perDeliveryUncached, null);
  assert.deepEqual(armB.perDelivery, { n: 2, median: 80, min: 80, max: 80 });
  assert.equal(result.gates.zeroDeliveries, false);
  assert.equal(result.gates.sampleSufficient, false);
  assert.equal(result.releaseStatus, 'experimental');
  assert.ok(result.releaseReasons.some((reason) => reason.includes('acceptedDeliveries=0')));
  assertFiniteTree(result);
});

test('any quality regression blocks stable-candidate', () => {
  const runs = [];
  for (const arm of ['A', 'A2', 'B']) {
    for (let round = 0; round < 3; round += 1) {
      const quality = arm === 'B' && round === 0 ? { writeScopeViolations: 1 } : {};
      runs.push(record(arm, 'single-file', 100, { quality }));
    }
  }

  const result = analyze({ runs });
  assert.equal(result.gates.qualityNoRegression, false);
  assert.equal(result.quality.pass, false);
  assert.equal(result.releaseStatus, 'experimental');

  const regression = result.quality.regressions.find(
    (item) => item.metric === 'writeScopeViolations',
  );
  assert.ok(regression, 'expected a writeScopeViolations regression');
  assert.equal(regression.bValue, 1);
  assert.equal(regression.baselineValue, 0);
  assert.equal(regression.baselineArm, 'A');
});

test('fewer than three rounds per scenario+arm stays experimental', () => {
  const runs = [];
  for (const arm of ['A', 'A2', 'B']) {
    for (let round = 0; round < 2; round += 1) runs.push(record(arm, 'single-file', 100));
  }

  const result = analyze({ runs });
  assert.equal(result.gates.sampleSufficient, false);
  assert.equal(result.releaseStatus, 'experimental');
  assert.ok(
    result.releaseReasons.some((reason) => reason.startsWith('sample<3: single-file/')),
  );
});

test('stable-candidate requires at least 4/5 scenarios non-inferior', () => {
  const oneBad = analyze(fullMatrix(['single-file']));
  assert.equal(oneBad.releaseStatus, 'stable-candidate');
  assert.equal(oneBad.gates.scenarioRule.nonInferiorScenarios, 4);
  assert.equal(oneBad.gates.scenarioRule.passed, true);
  assert.equal(oneBad.gates.scenariosComplete, true);
  assert.equal(oneBad.gates.sampleSufficient, true);
  assert.equal(oneBad.gates.mainMetricImproved, true);
  assert.equal(oneBad.gates.qualityNoRegression, true);
  assert.equal(oneBad.gates.qualityCoverageComplete, true);
  assert.equal(oneBad.quality.pass, true);
  assert.deepEqual(oneBad.releaseReasons, []);

  const twoBad = analyze(fullMatrix(['single-file', 'two-investigations']));
  assert.equal(twoBad.gates.scenarioRule.nonInferiorScenarios, 3);
  assert.equal(twoBad.gates.scenarioRule.passed, false);
  assert.equal(twoBad.releaseStatus, 'experimental');
  assert.ok(twoBad.releaseReasons.some((reason) => reason.includes('scenario rule: 3/5')));
});

test('A2 attribution separates setup/routing effect from prompt effect', () => {
  const runs = [];
  for (let round = 1; round <= 3; round += 1) {
    runs.push(record('A', 'single-file', 100, { replicate: round }));
    runs.push(record('A2', 'single-file', 90, { replicate: round }));
    runs.push(record('B', 'single-file', 70, { replicate: round }));
  }

  const result = analyze({ runs });
  assert.equal(result.attribution.promptEffect.from, 'A2');
  assert.equal(result.attribution.promptEffect.to, 'B');
  assert.equal(result.attribution.promptEffect.medianRatio, 0.7778);
  assert.equal(result.attribution.setupEffect.from, 'A');
  assert.equal(result.attribution.setupEffect.to, 'A2');
  assert.equal(result.attribution.setupEffect.medianRatio, 0.9);
  assert.equal(result.attribution.totalVsA.medianRatio, 0.7);
  assert.equal(
    result.attribution.byScenario['single-file'].promptEffect.medianRatio,
    0.7778,
  );
  assert.equal(result.attribution.promptEffect.improved, true);
});

test('rejects invalid, non-finite, and missing fields with clear errors', () => {
  const base = record('A', 'single-file', 100);

  assert.throws(() => analyze({}), /array of runs|runs array/);
  assert.throws(() => analyze({ runs: [] }), /no runs/);
  assert.throws(() => analyze({ runs: [{ ...base, arm: 'X' }] }), /arm must be one of/);
  assert.throws(
    () => analyze({ runs: [{ ...base, acceptedDeliveries: -1 }] }),
    /acceptedDeliveries/,
  );
  assert.throws(
    () => analyze({ runs: [{ ...base, acceptedDeliveries: 1.5 }] }),
    /acceptedDeliveries must be an integer/,
  );
  assert.throws(
    () => analyze({ runs: [{ ...base, root: { ...base.root, output: Infinity } }] }),
    /finite number/,
  );
  assert.throws(() => analyze({ runs: [{ ...base, quality: {} }] }), /at least one metric/);
  assert.throws(
    () => analyze({ runs: [{ ...base, quality: { acceptancePassRate: 1.2 } }] }),
    /between 0 and 1/,
  );

  const { root, ...withoutRoot } = base;
  assert.throws(() => analyze({ runs: [withoutRoot] }), /missing root/);
});

test('accepts real Host session snapshots and reads root.buckets', () => {
  const rootBuckets = { uncachedInput: 10, cacheRead: 20, cacheWrite: 30, output: 40 };
  const run = sessionSnapshot('A', 'single-file', 100, {
    acceptedDeliveries: 2,
    rootBuckets,
  });

  const normalized = analyze([run]).scenarios['single-file'].arms.A.runs[0];
  assert.equal(normalized.acceptedDeliveries, 2);
  assert.deepEqual(normalized.root, rootBuckets);
  assert.equal(normalized.rootTotal, 100);
  assert.equal(normalized.uncachedProxy, 50);
  assert.equal(normalized.perDelivery, 50);
  assert.equal(normalized.perDeliveryUncached, 25);

  // root.buckets alone is enough.
  const rootOnly = sessionSnapshot('A', 'single-file', 40);
  delete rootOnly.totals;
  assert.equal(analyze([rootOnly]).scenarios['single-file'].arms.A.runs[0].rootTotal, 40);

  // totals.root.buckets alone is enough.
  const totalsOnly = sessionSnapshot('A', 'single-file', 40);
  delete totalsOnly.root;
  assert.equal(analyze([totalsOnly]).scenarios['single-file'].arms.A.runs[0].rootTotal, 40);

  // Quality is still required; it is never inferred.
  const missingQuality = sessionSnapshot('A', 'single-file', 40);
  delete missingQuality.quality;
  assert.throws(() => analyze([missingQuality]), /missing quality metrics/);
});

test('acceptedDeliveries falls back to counts and never guesses when absent', () => {
  const run = sessionSnapshot('A', 'single-file', 100, { acceptedDeliveries: 2 });
  assert.equal(Object.hasOwn(run, 'acceptedDeliveries'), false);

  const normalized = analyze([run]).scenarios['single-file'].arms.A.runs[0];
  assert.equal(normalized.acceptedDeliveries, 2);
  assert.equal(normalized.perDelivery, 50);

  const noCounts = sessionSnapshot('A', 'single-file', 100);
  delete noCounts.counts;
  assert.throws(
    () => analyze([noCounts]),
    /missing acceptedDeliveries .*counts\.acceptedDeliveries/,
  );

  const emptyCounts = sessionSnapshot('A', 'single-file', 100);
  emptyCounts.counts = {};
  assert.throws(
    () => analyze([emptyCounts]),
    /missing acceptedDeliveries .*counts\.acceptedDeliveries/,
  );

  const invalidCounts = sessionSnapshot('A', 'single-file', 100);
  invalidCounts.counts.acceptedDeliveries = -1;
  assert.throws(
    () => analyze([invalidCounts]),
    /counts\.acceptedDeliveries must be >= 0/,
  );
});

test('root.buckets and totals.root.buckets must agree; direct double-write stays ambiguous', () => {
  const conflicting = sessionSnapshot('A', 'single-file', 100);
  conflicting.totals.root.buckets.output += 1;
  assert.throws(
    () => analyze([conflicting]),
    /root\.buckets and .*totals\.root\.buckets disagree on output/,
  );

  const matching = sessionSnapshot('A', 'single-file', 100);
  assert.equal(analyze([matching]).scenarios['single-file'].arms.A.runs[0].rootTotal, 100);

  const inlineDouble = record('A', 'single-file', 100);
  assert.throws(
    () => analyze([{ ...inlineDouble, totals: { root: rootFor(100) } }]),
    /either root or totals\.root, not both/,
  );

  const mixed = sessionSnapshot('A', 'single-file', 100);
  mixed.totals.root = rootFor(100);
  assert.throws(() => analyze([mixed]), /mixes root\.buckets and inline root buckets/);
});

test('CLI emits one compact JSON line, honors --noise-band and --output', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'out.json');
  writeFileSync(inputPath, JSON.stringify(fullMatrix()));

  const result = spawnSync(
    process.execPath,
    [SCRIPT_PATH, inputPath, '--noise-band', '0.1', '--output', outputPath],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'CLI must print exactly one compact JSON line');

  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.noiseBand, 0.1);
  assert.equal(parsed.releaseStatus, 'stable-candidate');
  assert.equal(readFileSync(outputPath, 'utf8').trim(), result.stdout.trim());
});

test('CLI fails clearly on malformed JSON, missing fields, and unreadable input', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-metrics-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const malformed = join(dir, 'malformed.json');
  writeFileSync(malformed, '{ nope');
  let result = spawnSync(process.execPath, [SCRIPT_PATH, malformed], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid JSON/);

  const missing = join(dir, 'missing.json');
  writeFileSync(
    missing,
    JSON.stringify({
      runs: [
        {
          arm: 'A',
          scenario: 'single-file',
          acceptedDeliveries: 1,
          quality: { acceptancePassRate: 1 },
        },
      ],
    }),
  );
  result = spawnSync(process.execPath, [SCRIPT_PATH, missing], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing root/);

  result = spawnSync(process.execPath, [SCRIPT_PATH, join(dir, 'does-not-exist.json')], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read/);
});
