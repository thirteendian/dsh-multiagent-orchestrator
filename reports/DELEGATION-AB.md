# Delegation A/A2/B experiment

Status: **not started**. This document describes the runner and fixtures; no
model run has been executed. The only executed work is the fixture self-check
below.

## Fixture self-check (no model calls)

Generated: 2026-12-01T11:13:25.146Z

| scenario | golden accepted | stub rejected | partial rejected | checks | write domains |
| --- | --- | --- | --- | --- | --- |
| multi-module | pass | pass | pass | 7 | 4 |
| multi-bug | pass | pass | pass | 5 | 4 |
| review-fix | pass | pass | pass | 5 | 3 |

Overall: **PASS**.

- Golden solution: all acceptance checks pass, all required artifacts present.
- Stub: at least one acceptance check fails, so a no-op cannot be accepted.
- Partial: removing one independent write domain makes acceptance fail.
- Prompt guard: no explicit "use a subagent/delegate" instruction.

## Why a new experiment

The previous `reports/AB-E2E.md` experiment ran five short tasks. It produced
15/15 accepted runs but **zero** `subagent`, `subagent_fork`, or `workflow`
calls, so it could not show whether this plugin adds value. The new tasks are
longer and naturally split into independent write domains, but the user prompt
never orders the root to delegate.

## Matrix

Three scenarios x three arms x three replicates = **27 runs** (target). The
current implementation only self-checks the fixtures.

| scenario | task | independent write domains | programmatic acceptance |
| --- | --- | --- | --- |
| `multi-module` | implement two stub modules and wire exports | `src/stats.js`, `src/format.js`, `src/index.js`, `IMPLEMENTATION.md` | hidden stats/format/index edge cases, `npm test`, protected tests, doc evidence |
| `multi-bug` | fix three unrelated failures | `src/parse.js`, `src/dedupe.js`, `src/format.js`, `FIXES.md` | hidden parse/dedupe/date edges, `npm test`, protected tests, FIXES evidence |
| `review-fix` | read incidents, fix worker/queue | `src/worker.js`, `src/queue.js`, `REVIEW.md` | hidden retry/FIFO edges, `npm test`, log/test protection, cited REVIEW |

Arms:

- **A**: `dma-ab-a`, plugin removed, official model-selection settings kept.
- **A2**: `dma-e2e` with `DMA_PROMPTS=off`.
- **B**: `dma-e2e` with normal prompts.

The user prompt is byte-identical for A/A2/B within a scenario
(`promptSha256` is stored per run).

## Metrics

Root token buckets (same definition as `docs/TOKEN-METRICS.md` and
`scripts/ab-metrics.mjs`):

- `uncachedInput = sum(step_end.usage.inputTokens)`
- `cacheRead = sum(step_end.usage.cacheReadTokens)`
- `cacheWrite = sum(step_end.usage.cacheWriteTokens)`
- `output = sum(step_end.usage.outputTokens)`

A bucket absent from every `step_end.usage` is recorded as 0 and named in
`usage.defaultedBuckets`; it is never invented.

Delegation metrics:

- root `subagent` / `subagent_fork` / `workflow` tool-call counts;
- distinct worker sessions and distinct workers that wrote inside the allowed
  write domains;
- root tool counts, duplicate root reads, duplicate build/test commands;
- actual root and worker `provider/model@reasoningEffort` read back from the
  session store, not guessed from flags;
- scripted quality fields: `acceptancePassRate`, `evidenceCompleteRate`,
  `evidenceMismatches`, `writeScopeViolations`,
  `unauthorizedInterfaceChanges`, `missedHighRiskReviews`, `reworks`,
  `blockedRounds`, `artifactsComplete`.

## Commands

Plan only:

```bash
node scripts/run-delegation-ab.mjs --plan
```

Fixture self-check only (no dsh/model):

```bash
node scripts/run-delegation-ab.mjs --self-check
```

Start the 27 model runs **only after explicit confirmation**:

```bash
node scripts/run-delegation-ab.mjs --execute --confirm-start \
  --dsh-home /tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  --worker-effort <low|high|max|adapter-default>
```

The runner refuses `~/.dsh`, uses a per-cell directory under
`/tmp/dma-delegation-fixtures/`, and never runs fixtures in this repository.
If a run fails, its raw JSONL/stderr and quality facts are retained; there is
no automatic retry.

## Estimated duration

The self-check is local and takes seconds. For the 27 model cells, the prior
short runs took roughly 30-60 s each; these fixtures add multi-file work and
possible worker turns, so a reasonable planning range is **1.5-4 hours**
(27 x 2-8 minutes), with a conservative `--timeout-ms 900000` per cell. This is
an estimate, not a measured result.

## Limitations

- Three replicates are enough for a first factor comparison, not a
  significance test. Any result is marked `experimental`.
- The three new fixtures are not the five fixed PLAN.md scenarios, so
  `scripts/ab-metrics.mjs` coverage gates do not apply directly; its four-bucket
  and quality definitions are reused.
- If an arm records zero delegation, that is a finding about this fixture and
  prompt, not proof that delegation can never help.
- Worker effort must be confirmed by the main agent before starting. The
  runner records the actual effort and checks consistency; it does not invent
  an expected value.
