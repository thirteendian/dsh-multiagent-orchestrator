---
name: delegation
description: Use when coordinating a multi-agent task — writing a worker brief, handling a BLOCKED or rework, preparing a wave handoff, or deciding whether an independent reviewer is warranted. The stable root/worker prompts stay short; this skill holds the low-frequency templates and edge cases.
---

# Delegation details

The injected root/worker sections are the stable layer. Keep task-specific facts
in the delegation message, not in these templates.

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
