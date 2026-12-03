---
name: delegation
description: Use when coordinating a multi-agent task — choosing between single and batch delegation, splitting by specialty or independent evidence surface, dispatching a synthesis worker, waiting for native subagents or custom caller batches, writing a worker brief, preparing structured delivery, handling a BLOCKED or rework, running worktree-isolated tasks, reusing a continuable reviewer, or classifying a failure before calling it drift. The stable root/worker prompts stay short; this skill holds the low-frequency templates and edge cases.
---

# Delegation details

The injected root/worker sections are the stable layer. Keep task-specific facts
in the delegation message, not in these templates.

## 两级委派判断（two-level decision）

1. Whether to delegate at all: keep only user intent, risk grading, shared
   interface decisions, integration and final review in the root; anything with
   a clear boundary goes to a worker.
2. How many workers: derive the count from independent deliverables **or**
   independent evidence surfaces, never from a fixed headcount. A single worker
   for one deliverable; several approved, independent deliverables default to
   `delegate_many`; a known-shape fan-out prefers `workflow`.

- 初始拆解可以更细：按专业（前端、后端、其他 UI 等）或独立证据面拆专项
  worker，不设固定子 agent 数量，插件也不自设任务数上限。Host 的容量限制
  （拒绝、排队、可用并发）必须显式报告，不得静默减员。
- 只读任务允许证据文件重叠：多个 worker 读同一文件取证不是错误，不要为了
  “共享证据”先收敛成一个 worker。写任务按写域拆分；同写域串行或交同一
  worker。
- 仍须避免没有独立问题的碎拆、固定 Agent 数和为并发而并发；无意义过多会
  浪费根上下文。
- At least one write-scope worker implements the change; do not dispatch only
  reviewers and then have the root implement.
- Do not split one small task merely to spread tool calls, and do not add agents
  to fill a number. A flaky single test is not a reason to fan out. A batch is
  justified by independent deliverables or evidence surfaces; write tasks still
  need disjoint write scope, read-only tasks may share evidence files.
- Single task（单任务）: use the native `subagent` tool（原生 subagent）or do it directly. `delegate_many`
  is for **two or more independent tasks**（两个及以上独立任务）; a single task is
  still accepted for backward compatibility, but it is not the intended route.
- read-only is the default when `writeScope` is omitted: the task must not modify
  any file, and the plugin appends this exact contract to the worker prompt:
  「只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED」. Explicit
  `writeScope: []` stays invalid. Read-only tasks are excluded from write-scope
  overlap checks and may share evidence files; a mixed batch rejects only real
  overlap between actual write scopes. Worktree mode still requires an explicit,
  non-empty `writeScope`.
- read-only is a contract + task-level prompt + root `git status`/diff/hash
  review inside the worker's `workspace-write` sandbox, not OS-level read-only
  （不是 OS 只读）. Do not claim the worker is technically unable to write.
- The reviewer and verifier roles are read-only by role, not just by an omitted
  `writeScope`: every reviewer queue submission carries the same contract
  regardless of an explicit `writeScope`, and it survives into continuation
  `messageBlocks`. Role read-only is a contract, not OS-level read-only.

## 专项波次与综合 worker（specialty waves）

First wave: dispatch the parallel specialty workers. The root harvests every
worker's complete result — conclusions, evidence locations, exit codes and risks
— not a sampled subset and not only the changed files. Harvesting is the root's
job; do not substitute a summary for a specialty result.

When cross-specialty synthesis, a merge judgment, or dispute arbitration is
needed, dispatch a second-wave synthesis worker with the complete context:

```text
完整用户目标：<the original goal, constraints, acceptance>
各专项完整结论：<one block per specialty: conclusion, evidence, risks>
验收标准：<commands or observable conditions per specialty>
冲突点：<where conclusions disagree or compete>
返回：建议（能否合并、如何取舍、剩余风险），不做最终裁决
```

The synthesis worker only advises: it may judge whether outputs can be merged,
compare tradeoffs and list conflicts, but it does not own the final decision or
acceptance. The root keeps final adjudication and may adopt the advice in full,
in part, or not at all.

Dispatch the second wave only after the first wave's results are harvested.

## Waiting semantics — do not mix the two

- Native subagent: when only waiting remains, end the turn; the completion
  notice wakes the idle root（完成通知唤醒）. Only when this turn must stay alive as a
  watchdog/batch coordinator, wait once with `wait_agent(timeout_ms=600000)`.
  Do not poll in short increments.
- Custom caller batch (`delegate_many` + `wait_children`): after dispatch the
  root may only continue independent work or call `wait_children`; ending the
  turn means the batch result is never delivered — 不能结束回合等通知。
  Notification goes through one path only.
- Host watchdog defaults to log only; the root does not poll it. A long build
  producing no seq advance is not by itself a failure.
- `wait_children` 完整返回每个任务的 description、`outputFallback`、`structured`
  与显式 `error`；不截断、不设插件批次上限。timeout 返回快照，之后再次
  `wait_children` 收集剩余结果（A timeout returns a snapshot and a later
  `wait_children` collects the rest）。

## 五类故障（five failure classes）— do not call everything drift

| Evidence | Class | First response |
|---|---|---|
| Forgets the goal, widens scope, fixes A and breaks B | semantic drift / ambiguous instruction | short task, explicit non-goals, write scope and acceptance |
| Repeats text or the same tool call with no new evidence | repetition / loop | Host detection, stop that path, handoff, reopen |
| Claims done without finishing | false completion / early stop | command + exit code, root checks diff, structured risk list |
| Cut off mid-reasoning（截断） | output limit or transport | check `max_tokens` and finish reason, retry or version, not "drift" |
| Tool argument keys wrong, DSML text leaked | model / protocol（协议）/ runtime interaction | parameter validation, runtime upgrade, targeted regression |

Only the first class is semantic drift. Truncation and protocol failures are not
fixed by a final schema either, so do not report them as drift.

## Structured delivery (`outputSchema`)

`outputSchema` 只约束交付形状（the *shape* of the delivery），never its truth. It makes
false completion easier to spot; it is not an anti-drift therapy and a passing
schema does not mean accepted.

```json
{
  "status": "done | blocked | failed",
  "changed_files": ["path"],
  "verification": [{ "command": "the acceptance command", "exit_code": 0 }],
  "risks": ["observed but unhandled"],
  "unfinished": ["what remains"]
}
```

Acceptance still requires the root to check the actual diff and exit codes.
Missing fields, failed verification, or a mismatch between claimed and observed
files are delivery failures, not formatting nits.

## Worktree template (opt-in only)

Use worktree isolation only for an independent module（独立模块）whose write scope is
disjoint（不同文件/写域不重叠）from every other task. Same-file or overlapping-scope tasks are never
run in parallel worktrees. Worktree isolation is not a permission boundary and
does not promise a sandbox; write-scope discipline and root integration remain.

```text
worktree: enabled
baseline: <commit or tag>
module: <independent module>
write_scope: <paths unique to this task>
dependencies: <install/build steps, or "already ready">
acceptance: <command per worktree, then full suite after integration>
merge: root only; no auto merge or delete
failure: keep the worktree and report its path
```

Each worktree is accepted independently; after integration the root runs the
full acceptance again. Any conflict or failure means not done.

## Workflow fan-out template

For a shape-known fan-out, pass one item per agent and a machine-readable final
delivery. Run it in the background when intermediate observation is needed, then
inspect only failed or missing items first.

```text
items: <one independent item per agent>
per_item: goal, inputs, write scope, non-goals, acceptance
result: status, files, command, exit_code, risks
failure: mark the item failed; never fail the whole batch silently
```

不做 token/价格实验：do not run token, price or "per-delegation token cost" experiments.

## Continuable reviewer

One continuable reviewer may keep handling small reviews in the same domain.
Reopen（重开）a fresh reviewer when the domain changes（换域）, risk becomes high, evidence is
disputed, or drift/repetition appears. An implementer never reviews its own
work. A low-risk task needs no second agent; a high-risk or disputed result
still gets an independent reviewer and a root final review.

## Worker brief template

```text
目标：一个可交付结果，不混入多个不相关目标
输入：相关文件/路径/前置任务引用；不粘贴整份日志
读取：普通文本用 read/grep/glob，不用 bash cat/sed/head/tail/find/rg
已知决策：已确定的接口、约束、不可变事实
写范围：允许修改的路径；只读任务明确标注
非目标：不得扩大的范围和共享接口
验收：少量命令或可观察条件
停止条件：缺信息、越界、同一测试连续两轮失败、重复搜索无新增、达到约定时间/步骤预算
返回：状态、摘要、产物/文件、检查退出码、剩余风险
```

If the brief grows past roughly 1600 characters, replace pasted material with
path or decision references, or split the task. Do not semantically truncate the
acceptance criteria or write scope.

## Delivery vs acceptance

A worker finishing is a delivery, not an accepted result. The root checks the
reported exit code and observable conditions before accepting. Never substitute
"done" for evidence.

Failure reports keep the exit code, the failing test or check name, and only the
necessary tail of the log; the full log stays in the worker session so the root
can request a precise section later.

## BLOCKED report

Use a short, actionable request:

```text
状态：BLOCKED
已尝试：<what was run or read>
卡点：<missing fact, permission, out-of-scope write, or repeated failure>
需要：<the decision or authorization the root must provide>
```

Do not guess past a blocking condition and do not silently widen the write scope.

## Rework and review

Send rework back to the original worker with the same context. Do not start a
fresh worker merely to repeat the task. Use an independent reviewer only for
medium- or high-risk work, or when worker evidence conflicts; low-risk work does
not need a second agent.

## Wave handoff and document index

At a natural wave boundary the root writes a complete `handoff.md`; a short
summary is not a substitute. The root-owned documents are `AGENTS.md` (stable
commands, write scopes, document index), `docs/plans/0.5.0/plan.md` (the unique
plan entry), `progress.md`, and `handoff.md`. A worker reads `AGENTS.md` and the
task references at start and does not edit root-owned documents.

The complete handoff triggers, required fields, and new-session reading order
live in `skills/context-discipline/SKILL.md`; this skill keeps only the
delegation-side reminder and does not duplicate a competing template.

```text
目标 / 当前阶段与状态 / 已验收（命令+退出码+测试名+证据路径）
当前 diff 或 commit / 未决问题 / 已排除方向 / 下一步 / 工件路径 / 风险与权限边界
```

Carry only the handoff and artifact paths into a new root session; keep raw
logs, diffs, and worker results in their original locations. Never claim the
handoff ran automatically: opening or forking a root session is a Host/user
action.
