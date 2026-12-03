# 验收冻结与独立复核（ACCEPTANCE）

本文件定义 0.5.0 的验收冻结机制、manifest 契约、独立 verifier 流程和失败处理。目标是让
“这一轮通过了”可以被复核：根看到的树、verifier 跑的树、manifest 冻结的树是同一棵。

实现脚本：

- `scripts/acceptance-freeze.mjs`：冻结本轮验收输入，输出 `reports/acceptance/<round>/manifest.json`。
- `scripts/verify-round.mjs`：读取 manifest，前后校验并逐条执行验收命令。

## 1. 什么时候冻结

**实现与 review 完成后才冻结最终验收资产。** 实现前可以冻结“起始基线”和“权限/入口边界”，
但不能拿它代替最终验收。冻结后 verifier 只读验收；实现者不得在验收期间修改源码、测试、
验收脚本或 manifest。

当前 dirty 工作树是合法基线：冻结不要求 clean tree。baseline commit、未提交 diff 哈希、
未跟踪文件内容哈希三者同时入证；因此“commit 证据”和“dirty/untracked 证据”可以同时存在。

验收期间任何受保护文件变化（内容、增删、未跟踪文件、baseline commit/diff 变化）都会使本轮
作废。**作废后必须重新实现/review、重新冻结、另开 round，不能修一修再跑一次就当同一轮。**

## 2. 冻结资产

manifest（`format: dsh-acceptance-manifest`, `version: 1`）包含：

| 字段 | 内容 |
| --- | --- |
| `round` / `frozenAt` / `frozenBy` | round id、冻结时间、冻结人 |
| `root` | 仓库根绝对路径（verifier 用它作为命令 cwd 和哈希根） |
| `baseline` | commit SHA、branch、dirty、`git diff HEAD --binary` 哈希、未跟踪文件逐文件哈希与聚合哈希 |
| `protected` | 受保护树的逐文件哈希（源码、测试、验收脚本、文档、未跟踪文件）+ 聚合树哈希 + 排除项 + 算法 |
| `commands` | 公共验收命令、顺序、`expect: exit 0`、超时 |
| `environment` | Node、平台、架构、OS；DSH Desktop 版本不可得时写 `unknown` |
| `expected` | 预期 pass 信号与失败处理口径 |
| `tool.argv` | 冻结时的完整参数，便于复现 |

默认公共命令是 `npm test` 与 `npm run check`。`--command` 可重复，仅用于临时 fixture 或
特殊轮次，不改变 `package.json` 的公共入口；manifest 一旦冻结即为只读输入，verifier 不得
改写它。

### 2.1 受保护树与排除项

默认覆盖仓库内全部普通文件（含未跟踪文件），排除：

```text
.git/  node_modules/  dist/  reports/  coverage/  test-output/  .DS_Store
```

理由：`npm run check` 会写 `dist/`，冻结和复核日志写在 `reports/`；这些是构建/证据产物，
不属于“受保护源码”。除此之外的任何新增、删除、内容变化都使本轮无效。manifest 与日志
目录必须位于仓库外或上述排除目录内，否则冻结/复核会拒绝执行（避免自己把自己算成变更）。

符号链接不得指向仓库外：冻结遇到越界链接直接失败，复核遇到则 `round_invalid`。悬空链接
同样拒绝。

### 2.2 哈希算法（可独立复算）

单文件：`sha256(文件字节)`。

聚合树哈希：把条目按 `path` 升序排列，逐行拼接

```text
<path>\0<type>\0<sha256>\0<link>\n
```

再对拼接结果取 `sha256`。普通文件 `type=file`、`link` 为空；符号链接 `type=symlink`、
`link` 为仓库内相对目标，目录链接的 `sha256` 为空。manifest 的 `protected.treeSha256`
必须等于用 `protected.files` 按此算法复算的结果——`verify-round.mjs` 在运行前会先做这项
自洽性校验。

## 3. 命令

```text
# 冻结（实现 + review 完成后执行；dirty 树允许）
node scripts/acceptance-freeze.mjs --round 0.5.0-p0b \
  --out reports/acceptance/0.5.0-p0b \
  --frozen-by root

# 独立复核（fresh verifier；无写任务、无 writeScope）
node scripts/verify-round.mjs --manifest reports/acceptance/0.5.0-p0b/manifest.json
```

临时 fixture 可显式传 `--root <dir>` 与重复 `--command "<cmd>"`，用于演练机制本身。

## 4. 独立 verifier 语义

1. 读取 manifest，校验格式、字段与树哈希自洽性；
2. **命令执行前**校验当前树、baseline commit/diff/untracked 与 manifest 一致；
3. 逐条执行命令一次，stdout/stderr/退出码/耗时/日志哈希落到 round 目录
   （`runs/<run-id>/`）；失败不重试、不自动修复、不跳过；
4. **结束后再次校验**；再检查 manifest 本身是否被改写；
5. 任何受保护文件变化 → 非零退出且状态 `round_invalid`；
6. `git status --porcelain` 与 `git diff --check` 作为附加证据记录；`diff --check` 非零按
   `command_failed` 处理。

### 4.1 状态与退出码

| 状态 | 退出码 | 含义 |
| --- | --- | --- |
| `pass` | 0 | 每条命令 exit 0，前后树与 baseline 完全一致，`git diff --check` 通过 |
| `command_failed` | 1 | 树未变化，但某条验收命令失败/超时，或 `git diff --check` 非零 |
| `round_invalid` | 2 | 受保护树、未跟踪文件、baseline 或 manifest 在验收期间变化 |
| —（用法/输入错误） | 3 | 参数错误、manifest 不存在/非法、路径越界 |

`command_failed` 与 `round_invalid` 必须区分：前者是“代码没通过”，后者是“这一轮证据不可信，
需要重新冻结”。两者都不能写成 pass。

### 4.2 证据

round 目录保留：

- `manifest.json`（冻结输入，复核期间只读）；
- `runs/<run-id>/report.json`：per-command `exitCode`、`signal`、`timedOut`、stdout/stderr
  路径与哈希、`stdoutTail`/`stderrTail`、前后 precheck/postcheck、git 证据、最终状态；
- `runs/<run-id>/*.stdout.log`、`*.stderr.log`：完整命令输出。

失败时保留失败证据，不重跑直到变绿；修复后另开 round 重新冻结。

## 5. 权限边界（必须写清）

- **read-only 是契约 + hash 证明，不是 OS 权限。** verifier 仍在 `workspace-write` sandbox
  中运行；工具不提供、也不能宣称 OS 级只读。只读性由 fresh agent（无写任务、无
  `writeScope`）、前后哈希对比、manifest 不变、`git status`/`git diff --check` 共同证明。
- **worktree 是 checkout 隔离，不是权限边界。** 它不阻止写入，也不提供进程隔离；不能拿
  worktree 当安全边界或“只读”证明。
- 实现者不得独立修改公共验收入口。若确需修改验收资产（脚本、命令、manifest 结构），
  停止并由根/用户裁决，另开 round。
- 不把验收权限交给实现者；实现者不宣布最终通过，最终裁决由根完成。

## 6. 失败处理

- 命令失败：记录 `command_failed`，保留日志；修复必须回到实现/review，再重新冻结。
- 树变化/作废：记录 `round_invalid`，不自动修复、不自动回滚、不重试；由根决定另开 round。
- 环境不可得（DSH Desktop 版本、真实 Host）：manifest 写 `unknown`，真实 Host 验收写
  `not_run`，不得用本地测试代替。
- 本机制不做 token/价格计量、不做自动重试、不做权限提权；只回答“这轮证据是否可信”。
