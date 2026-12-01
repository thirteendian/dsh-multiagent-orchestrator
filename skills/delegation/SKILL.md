---
name: delegation
description: Use when coordinating a multi-agent task — choosing between single and batch delegation, waiting for native subagents or custom caller batches, writing a worker brief, preparing structured delivery, handling a BLOCKED or rework, running worktree-isolated tasks, reusing a continuable reviewer, or classifying a failure before calling it drift. The stable root/worker prompts stay short; this skill holds the low-frequency templates and edge cases.
---

# Delegation details

The injected root/worker sections are the stable layer. Keep task-specific facts
in the delegation message, not in these templates.

## 两级委派判断（two-level decision）

1. Whether to delegate at all: keep only user intent, risk grading, shared
   interface decisions, integration and final review in the root; anything with
   a clear boundary goes to a worker.
2. How many workers: a single worker for one deliverable; an approved set of
   multiple independent, observable deliverables defaults to `delegate_many`.
   A known-shape fan-out prefers `workflow`. Do not split one small task merely
   to spread tool calls, and do not add agents to fill a number.

Single small tasks stay single; a flaky single test is not a reason to fan out.
A batch is justified only by independent deliverables with disjoint write scope.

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

## Wave handoff

At a natural wave boundary, record a short handoff before rotating the root
session:

```text
目标：<current goal>
已定决策：<interfaces and constraints that must not change>
未完成：<native task/session references>
产物：<paths>
下一步：<next wave or decision>
```

Carry only the handoff into a new root session, never the whole old transcript.
