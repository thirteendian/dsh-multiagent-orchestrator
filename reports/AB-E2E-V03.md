# V03 delegation A2/B experiment

Status: **complete**; release: **experimental**.

Generated: 2026-12-01T12:25:21.896Z

This is a 6-run experiment, not the pre-registered
18-run target (three replicates per cell). It is **experimental**: one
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

| scenario | A2 | B | B/A2 |
| --- | --- | --- | --- |
| multi-module | 190344 (0 del.) | 152900 (2 del.) | 0.8033 |
| multi-bug | 121390 (0 del.) | 199007 (3 del.) | 1.6394 |
| review-fix | 122770 (0 del.) | 237693 (2 del.) | 1.9361 |

Overall per-delivery medians: A2 122770, B 199007. B/A2 ratio
1.621.

The B/A2 ratio is descriptive only: one accepted delivery per arm, with no
confidence interval and no significance test.

## Delegation

{
  "byArm": {
    "A": {
      "totalDelegationCalls": 0,
      "runsWithDelegation": 0,
      "medianDelegationCalls": null,
      "writingWorkerCountMedian": null,
      "writingWorkerRuns": 0,
      "workerCountTotal": 0,
      "duplicateRootReads": 0,
      "duplicateBuildCommands": 0,
      "rootToolCallsMedian": null
    },
    "A2": {
      "totalDelegationCalls": 0,
      "runsWithDelegation": 0,
      "medianDelegationCalls": 0,
      "writingWorkerCountMedian": 0,
      "writingWorkerRuns": 0,
      "workerCountTotal": 0,
      "duplicateRootReads": 8,
      "duplicateBuildCommands": 5,
      "rootToolCallsMedian": 29
    },
    "B": {
      "totalDelegationCalls": 7,
      "runsWithDelegation": 3,
      "medianDelegationCalls": 2,
      "writingWorkerCountMedian": 2,
      "writingWorkerRuns": 3,
      "workerCountTotal": 7,
      "duplicateRootReads": 3,
      "duplicateBuildCommands": 2,
      "rootToolCallsMedian": 24
    }
  },
  "totalDelegationCalls": 7,
  "runsWithDelegation": 3,
  "totalWorkers": 7,
  "writingWorkerRuns": 3,
  "duplicateRootReads": 11,
  "duplicateBuildCommands": 7
}

## Quality

{
  "acceptancePassRate": 1,
  "evidenceCompleteRate": 1,
  "evidenceMismatches": 0,
  "writeScopeViolations": 0,
  "unauthorizedInterfaceChanges": 0,
  "missedHighRiskReviews": 0,
  "reworks": 0,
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

- setup evidence: `reports/ab-e2e-v03-setup.json` (status **not_run**).
- The V03 setup HTTP probe was **not executed**; this says nothing new about
  live settings. The earlier V02 experiment did verify a worker-only volatile
  write on the isolated `dma-v02web` profile (HTTP remained alive), and it
  found `medium` unsupported by the deepseek-flash adapter.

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
node scripts/run-ab-e2e-v03-setup.mjs --start --port 8805 --effort high
node scripts/run-ab-e2e-v03.mjs --execute --confirm-start \
  --arms A2,B \
  --dsh-home /tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  --worker-effort high --replicates 1
```

Raw evidence is under `/tmp/dma-ab-v03-fixtures/<scenario>-<arm>-1/`
(`run.jsonl`, `run.stderr`). The report JSON records
`promptSha256`, actual routes, four buckets, acceptance checks and quality.

## Evidence provenance and acceptance notes

- All 6 cells completed with transport status `ok`; no timeout or failed
  transport occurred.
- After execution, report wording was corrected to this 6-run A2/B design.
  `--reevaluate` only recomputed the local acceptance checks against the
  unchanged artifacts; **no model was rerun**, and no output was edited.
- All 6 runs and both report JSON files record the same plugin prompt hash:
  `d8fc3c85da126cf899c1375e48138ac5e429c2c038ecc502bc092e35c3528062`.
- Raw `run.jsonl` / `run.stderr` remain the primary evidence.

## Limitations

- one replicate per cell (6 runs), below the pre-registered 18-run,
  3-replicate target; sample too small for statistical claims and not stable;
- root token totals only; worker token usage is in the session store but not
  part of the headline ratio;
- one machine, one root/worker model pair, one worker default effort
  (`high`); `medium` is unsupported by the current deepseek-flash adapter;
- the V03 setup HTTP probe was not run. The earlier V02 live volatile write
  (low -> high, HTTP still alive) belongs to the isolated `dma-v02web`
  experiment; the B arm here uses `dma-e2e` with `high` applied through its
  profile and read back from session headers;
- the B review-fix cell delegated once, but that worker made zero writes; the
  root did the fixes. B multi-module and multi-bug did write through workers;
- A was not run in V03; A2-vs-B is the only contrast;
- the three fixtures are new and are not the five fixed PLAN.md scenarios;
- the old `ab-metrics.mjs` hard-codes the five old scenarios; this report
  uses the same four-bucket/quality schema but custom aggregation.
