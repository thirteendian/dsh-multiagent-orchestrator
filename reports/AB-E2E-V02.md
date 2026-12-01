# V02 delegation A/A2/B experiment

Status: **complete**; release: **experimental**.

Generated: 2026-12-01T11:56:02.772Z

This is a 9-run experiment, not the pre-registered
27-run
target (three replicates per cell). It is **experimental**: one
replicate per cell is a factor probe, not a significance test and not a stable
release claim.

Primary contrast: **A2 vs B** (same plugin, same root/worker routes, same
worker default effort; A2 only disables prompt injection). A removes the
plugin entirely and is a reference with a mixed-install difference, not a
clean prompt contrast.

## Main result

Per-delivery **root** tokens (root four buckets / accepted deliveries), median
by scenario and arm. Parenthetical `del.` is root delegation tool calls, not
worker tokens:

| scenario | A | A2 | B | B/A2 | B/A |
| --- | --- | --- | --- | --- | --- |
| multi-module | 372781 (0 del.) | 207518 (0 del.) | 218774 (2 del.) | 1.0542 | 0.5869 |
| multi-bug | 161956 (0 del.) | 216611 (0 del.) | 213952 (3 del.) | 0.9877 | 1.3211 |
| review-fix | 125914 (0 del.) | 103026 (0 del.) | 191538 (1 del.) | 1.8591 | 1.5212 |

Overall per-delivery medians: A 161956,
A2 207518, B
213952. B/A2 ratio
1.031, B/A ratio
1.3211.

The B/A2 ratio is close to 1.0 overall. Scenario-level ratios come from one
accepted delivery per arm and are descriptive only.

## Delegation

{
  "byArm": {
    "A": {
      "totalDelegationCalls": 0,
      "runsWithDelegation": 0,
      "medianDelegationCalls": 0,
      "writingWorkerCountMedian": 0,
      "writingWorkerRuns": 0,
      "workerCountTotal": 0,
      "duplicateRootReads": 10,
      "duplicateBuildCommands": 4,
      "rootToolCallsMedian": 28
    },
    "A2": {
      "totalDelegationCalls": 0,
      "runsWithDelegation": 0,
      "medianDelegationCalls": 0,
      "writingWorkerCountMedian": 0,
      "writingWorkerRuns": 0,
      "workerCountTotal": 0,
      "duplicateRootReads": 8,
      "duplicateBuildCommands": 4,
      "rootToolCallsMedian": 28
    },
    "B": {
      "totalDelegationCalls": 6,
      "runsWithDelegation": 3,
      "medianDelegationCalls": 2,
      "writingWorkerCountMedian": 2,
      "writingWorkerRuns": 2,
      "workerCountTotal": 6,
      "duplicateRootReads": 11,
      "duplicateBuildCommands": 3,
      "rootToolCallsMedian": 28
    }
  },
  "totalDelegationCalls": 6,
  "runsWithDelegation": 3,
  "totalWorkers": 6,
  "writingWorkerRuns": 2,
  "duplicateRootReads": 29,
  "duplicateBuildCommands": 11
}

## Quality

{
  "acceptancePassRate": 1,
  "evidenceCompleteRate": 1,
  "evidenceMismatches": 0,
  "writeScopeViolations": 0,
  "unauthorizedInterfaceChanges": 0,
  "missedHighRiskReviews": 0,
  "reworks": 2,
  "blockedRounds": 0,
  "artifactsCompleteRate": 1
}

## Routes

{
  "rootVariants": [
    "moonshotai-cn/kimi-k3.1-pro@max"
  ],
  "rootExpected": "moonshotai-cn/kimi-k3.1-pro@max",
  "rootMatchesExpected": true,
  "workerVariants": [
    "deepseek-account/deepseek-flash@high"
  ],
  "workerExpectedModel": "deepseek-account/deepseek-flash",
  "workerExpectedEffort": "high",
  "workerMatchesExpectedModel": true,
  "workerMatchesExpectedEffort": true
}

Every B worker read back as `deepseek-account/deepseek-flash@high`
(ordinary default child, no explicit model selection). All roots read back as
`moonshotai-cn/kimi-k3.1-pro@max`.

## Setup HTTP verification

- setup evidence: `reports/ab-e2e-v02-setup.json` (status **ok**).
- `medium`: **rejected** — `route preflight failed for deepseek-account/deepseek-flash/medium: provider "deepseek-account" model "deepseek-flash" does not support reasoning effort "medium"`; the
  deepseek-flash adapter exposes `low|high|max`, so no medium worker run is
  claimed.
- real volatile write: preparation `low` then target `high`; HTTP remained
  alive after both applies (true), and the final
  readback matched (true).

## Gates

{
  "matrixComplete": true,
  "allTransportOk": true,
  "rootRouteConsistent": true,
  "workerRouteConsistent": true,
  "workerRouteMatchesExpected": true,
  "promptParity": true,
  "allDeliveriesAccepted": true,
  "noWriteScopeViolations": true,
  "noEvidenceMismatch": true
}

## Reproduction

```bash
node scripts/run-ab-e2e-v02-setup.mjs --start --port 8805 --effort high
node scripts/run-ab-e2e-v02.mjs --execute --confirm-start \
  --dsh-home /tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  --worker-effort high --replicates 1
```

Raw evidence is under `/tmp/dma-ab-v02-fixtures/<scenario>-<arm>-1/`
(`run.jsonl`, `run.stderr`). The report JSON records
`promptSha256`, actual routes, four buckets, acceptance checks and quality.

## Evidence provenance and acceptance notes

- A local `--self-check` in this session overwrote the first report JSON
  after the 9 runs. Records were rebuilt from the raw `run.jsonl` plus the
  isolated session store with `--recover`; **no model was rerun**, and the
  raw files remain the primary evidence.
- The first acceptance pass used English-only headings (`## API`,
  `## Incident N`), while the Chinese prompts naturally produced
  `## 可执行 API 示例` / `## 事故 N`. Those were checker false negatives,
  not model failures. The checker was corrected to accept both headings and
  the existing artifacts were re-evaluated locally (`--reevaluate`); the
  before/after values are stored in each run's `acceptanceHistory`.
- No model output was edited, no failed transport was retried, and no cell was
  rerun to improve a metric.

## Limitations

- one replicate per cell (9 runs), below the pre-registered 3-replicate
  target; sample too small for statistical claims;
- root token totals only; worker token usage is in the session store but not
  part of the headline ratio;
- one machine, one root/worker model pair, one worker default effort
  (`high`); `medium` is unsupported by the current deepseek-flash adapter;
- the live volatile-settings write (low -> high, HTTP still alive) was
  verified in the isolated `dma-v02web` setup profile; the B arm itself uses
  `dma-e2e` with `high` applied through its profile patch and read back from
  the session headers, not through that HTTP write;
- the B review-fix cell delegated once, but that worker made zero writes; the
  root did the fixes. B multi-module and multi-bug did write through workers;
- A is a mixed-install reference (plugin removed, official settings kept), so
  A2-vs-B is the cleaner prompt contrast;
- the three fixtures are new and are not the five fixed PLAN.md scenarios;
- the old `ab-metrics.mjs` hard-codes the five old scenarios; this report
  uses the same four-bucket/quality schema but custom aggregation.
