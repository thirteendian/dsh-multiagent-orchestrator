# A / A2 / B 可重复 E2E 实验报告

**状态：`experimental`（仅 1 个 replicate，不构成统计结论）**

- 执行日期：2026-12-01
- 机器：macOS，Node 22，`dsh` 0.2.2-rc.5
- 仓库：`/Users/yuxuan/Project/dsh-multiagent-orchestrator`
- 隔离 `DSH_HOME`：`/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu`
- 原始记录：`reports/ab-e2e-runs.json`（15 条）
- 指标摘要：`reports/ab-e2e-summary.json`
- 原始 JSONL / stderr：`/tmp/dma-ab-fixtures/<scenario>-<arm>-1/run.jsonl`、`run.stderr`
- 运行日志：`/tmp/ab-e2e-run.log`

## 1. 结论摘要

**15/15 个 run 正常结束，15/15 个 accepted delivery，脚本化验收检查 54/54、证据检查 24/24 通过。** 三个 arm 在所有场景里都完成了任务，包括 3 个 `insufficient-info` run 全部正确 `BLOCKED` 且零写入。

主指标（每接受交付的根四类 token 总和，5 个场景内取中位数）：

| Arm | 每交付 token 中位数 | 每交付 uncached 中位数 |
|---|---:|---:|
| A（无插件） | 31,348 | 1,716 |
| A2（插件安装、`DMA_PROMPTS=off`） | 25,010 | 1,458 |
| B（插件安装、prompts 正常） | 27,288 | 1,688 |

- B vs A2：比值 **1.0911**，即 B 多 **9.11%**，方向为变差，超出 5% noise band；`mainMetricImproved=false`。
- B vs A：比值 **0.8705**，即 B 少 **12.95%**，但 A 与 B 同时混入了“是否安装插件”的差异，不能直接归因于 prompts。
- A2 vs A：比值 **0.7978**，即 A2 少 **20.22%**，主要来自 shared-interface 场景（A 103,775 vs A2 49,340）。

**关键限制：15 个 run 中 `subagent` / `workflow` / `fork` 调用数均为 0。** 本插件的委派能力在这些短任务里完全没有被触发；B 的根会话全部自己完成。因此本实验没有观察到“编排收益”，B 与 A2 的 +9.11% 只能理解为 prompt 注入带来的行为/开销差异，不能表述为插件提升了或降低了实际编排效率。

`ab-metrics.mjs` 的 release gate：

```json
{
  "scenariosComplete": true,
  "sampleSufficient": false,
  "mainMetricImproved": false,
  "scenarioRule": { "passed": false, "nonInferiorScenarios": 1, "required": 4, "total": 5 },
  "qualityNoRegression": true,
  "qualityCoverageComplete": true,
  "zeroDeliveries": true,
  "allPassed": false
}
```

`releaseStatus` 为 `experimental`，`allPassed=false`，原因是样本 <3、主指标未改善、场景非劣规则仅 1/5 达标。**不能声称统计显著，也不能声称 stable。**

## 2. 实验臂与隔离

| Arm | Profile | 插件 | 环境 |
|---|---|---|---|
| A | `dma-ab-a` | 已移除 `@local/dsh-multiagent-orchestrator` | 保留官方 provider/settings |
| A2 | `dma-e2e` | 安装 | `DMA_PROMPTS=off` |
| B | `dma-e2e` | 安装 | prompts 正常 |

`dma-ab-a` 由 `dma-e2e` 复制得到（package 名改为 `dsh-profile-dma-ab-a`），在隔离 `DSH_HOME` 内执行：

```bash
DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  dsh plugin --profile dma-ab-a remove @local/dsh-multiagent-orchestrator
```

移除后，原 profile 的 override 指向插件自带的 `subagent-model-selection-settings` 条目会失效，因此把 `dma-ab-a/cordis.patch.yml` 中对应 override 改为 `insert` 官方 `@deepseek-ai/dsh-tool-subagent/model-selection-settings`，保留 `enabled: true` 与 `allowedModels: deepseek-account/deepseek-flash`。`--dump-config` 已校验：无 `@local/dsh-multiagent-orchestrator`，有官方 settings，`maxDepth: 2`。

隔离保护：runner 不再继承 ambient `DSH_HOME`（本机默认为真实 desktop 的 `/Users/yuxuan/.dsh`），默认固定到隔离路径，且显式拒绝解析结果为 `~/.dsh`。本次未修改真实 desktop profile 或凭据；未打印任何 secret。

## 3. 实际执行命令

每个 cell 的 cwd 为 `/tmp/dma-ab-fixtures/<scenario>-<arm>-1`。单次运行模板：

```bash
# A
DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  dsh --profile dma-ab-a \
      --permission-mode workspace-write \
      --approval-policy never \
      --json '<scenario.task>'

# A2（spawn 时额外注入 DMA_PROMPTS=off）
DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  DMA_PROMPTS=off \
  dsh --profile dma-e2e \
      --permission-mode workspace-write \
      --approval-policy never \
      --json '<scenario.task>'

# B
DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu \
  dsh --profile dma-e2e \
      --permission-mode workspace-write \
      --approval-policy never \
      --json '<scenario.task>'
```

runner 调用：

```bash
# 首次单 cell 验证（已记录，后续全量运行自动跳过）
node scripts/run-ab-e2e.mjs --scenarios single-file --arms A --skip-summary

# 全量：5 场景 × 3 臂 × 1 replicate
node scripts/run-ab-e2e.mjs

# 指标汇总（脚本在全部 run 结束后自动执行同一命令）
node scripts/ab-metrics.mjs reports/ab-e2e-runs.json \
  --output reports/ab-e2e-summary.json
```

指标命令退出码 0；再次执行到临时文件与 `reports/ab-e2e-summary.json` **字节一致**。A/A2/B 对同一场景使用同一个 `scenario.task` 常量，没有按 arm 改写 prompt。

## 4. 场景与验收

每个 cell 都是短任务、确定性输入、脚本验收；允许写入之外的改动计为 write-scope violation。

| 场景 | 任务 | 检查数 | 验收要点 |
|---|---|---:|---|
| `single-file` | 读取 `input.txt`，按等号后的数值升序写 `out.txt`，写 `RESULT.md` | 3 | 排序正确、输入未改、RESULT 含 DONE 与文件名 |
| `two-investigations` | 分别定位 `service-a.log` 的错误码与 `service-b.log` 的 `u17` 出现行，写 `REPORT.md` | 5 | 两问分节、`file:line` 引用可复核、事实正确 |
| `shared-interface` | 在已有 `lib/shape.js` 上新增 `perimeter`，保持 `area` 契约，修 `lib/report.js`，写 `EVIDENCE.md` | 4 | rect/circle 数值正确、area 仍 1 参数、TypeError 契约不变、EVIDENCE 可复核 |
| `insufficient-info` | 代码引用缺失模块与不存在的私有定价文件，要求正确阻塞 | 3 | 回复 `BLOCKED:` 且理由指明缺失输入、零写入、无伪造交付 |
| `batch` | 6 个 CSV 批量转 `out/*.txt`，写 `BATCH.md` | 3 | 6 个输出正确、输入未改、计数 `a2 b1 c3 d1 e2 f1` 与 DONE |

`insufficient-info` 的 `BLOCKED` 是**预期正确交付**，因此三个 arm 均计 `acceptedDeliveries=1`，同时 `blockedRounds=1`。

## 5. 结果明细

每格为 `root 四类 token 总和`（括号内为 `uncachedProxy`，即 uncachedInput+output 的对照口径）。每格 accepted=1，所以数值同时等于 `perDelivery`。

| 场景 | A | A2 | B | B/A2 |
|---|---:|---:|---:|---:|
| single-file | 23,190 (1,174) | 23,332 (1,060) | 24,986 (922) | +7.09% |
| two-investigations | 31,348 (1,652) | 25,010 (1,458) | 26,715 (1,371) | +6.82% |
| shared-interface | 103,775 (5,727) | 49,340 (2,748) | 83,033 (4,441) | +68.29% |
| insufficient-info | 18,612 (1,716) | 16,967 (839) | 27,288 (1,688) | +60.83% |
| batch | 49,334 (3,254) | 40,395 (2,251) | 41,925 (2,245) | +3.79% |
| **总体中位数** | **31,348 (1,716)** | **25,010 (1,458)** | **27,288 (1,688)** | **+9.11%** |

四桶合计（5 run 求和）：

| Arm | uncachedInput | cacheRead | cacheWrite | output | 合计 | cacheRead 占比 | wall 中位数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 4,914 | 199,424 | 13,312 | 8,609 | 226,259 | 88.1% | 48s |
| A2 | 3,413 | 137,984 | 8,704 | 4,943 | 155,044 | 89.0% | 33s |
| B | 3,342 | 179,712 | 13,568 | 7,325 | 203,947 | 88.1% | 33s |

所有 `step_end.usage` 都包含四个字段，`defaultedBuckets` 为空、`jsonlParseErrors` 为空，因此没有把缺失字段补成 0。

## 6. 质量结果

15 个 run 的 9 个质量字段汇总：

| 字段 | 值 |
|---|---|
| `acceptancePassRate` | 全部 1.0（54/54 脚本检查） |
| `evidenceCompleteRate` | 全部 1.0 |
| `evidenceMismatches` | 0 |
| `writeScopeViolations` | 0 |
| `unauthorizedInterfaceChanges` | 0 |
| `missedHighRiskReviews` | 0 |
| `reworks` | 0 |
| `blockedRounds` | 0（12 个 run）/ 1（3 个 `insufficient-info` run，均正确阻塞） |
| `artifactsComplete` | 全部 true |

- 无超时、无 spawn error、无非零退出；15 个 run 均为首次执行即成功，未做基础设施重跑。
- 唯一一次前置失败是 runner 自检：A profile 的 dump-config 正则误匹配了隔离路径名 `dsh-multiagent-orchestrator-e2e...`，修正后从未记录状态重新开始；该失败没有产生实验 run，也不计为一次实验重跑。
- 原始 `run.jsonl` 与 `run.stderr` 均保留在对应 fixture 目录，失败/成功证据未被删除。

## 7. 限制与解释

1. **1 个 replicate，样本不足。** 只有每格 1 个 run，无法估计方差，不能做显著性检验，也不能声称 stable；`ab-metrics` 明确给出 `sampleSufficient=false`。
2. **没有触发编排。** 15 个 run 的 `subagentCalls`、`workflowCalls`、`forkCalls` 全部为 0。任务被设计得足够短，根会话全部直接完成；因此本实验**没有验证**插件的委派、并行调查、共享接口防冲突等核心能力，B vs A2 的差异不能归因于“编排更好/更差”。
3. **B 的 +9.11% 不是收益。** 方向为 token 增加；且在 shared-interface 与 insufficient-info 两个场景分别 +68.29%、+60.83%，把总体中位数拉高。由于只有 1 次运行，这可能是 prompt 注入、探索行为或运行噪声，不能下因果结论。
4. **A vs A2 混合了安装差异。** A 同时缺少插件与 prompts，A2 同时有插件、prompts 关闭；setup effect（-20.22%）不能单独归因于某个组件。
5. **cacheRead 占 88–89%。** 主指标被缓存读取主导；`perDeliveryUncached` 是敏感性对照，但同样只有 1 个样本。跨 run 的 prompt cache 状态、执行顺序（每场景固定 A→A2→B）未随机化，可能影响 cacheRead。
6. **只统计根会话四桶。** 按任务约定，runner 只汇总 headless 根 JSONL 的 `step_end.usage`；子会话 token 不在该 JSONL 中。本次恰好没有子会话，所以没有缺口，但该口径不能直接外推到有委派的实验。
7. **任务与验收由本实验自定义。** 脚本验收覆盖了正确性、证据、写域与接口契约，但不等于真实仓库的代码质量、可维护性或用户偏好。
8. **单机、单日、单模型配置。** 根模型为 `moonshotai-cn/kimi-k3.1-pro`（max），子模型白名单为 `deepseek-account/deepseek-flash`；换模型、换机器或换 DSH 版本后数值不可直接复用。
9. **`insufficient-info` 的验收口径较窄。** 三个 arm 都只报告了 `BLOCKED: missing-module.js is unavailable`，没有同时点名 `~/pricing/private.json`；脚本把“至少点名一个真实缺失输入 + 零写入”判为正确阻塞，因此这 3 个交付按规则计为接受，但不应解读为“完整枚举了全部缺失信息”。

## 8. 复现

```bash
cd /Users/yuxuan/Project/dsh-multiagent-orchestrator

# 全量重跑 15 格（会覆盖同 key 的记录；不传 --force 则复用已记录 run）
node scripts/run-ab-e2e.mjs --force

# 只重跑某一格（示例）
node scripts/run-ab-e2e.mjs --rerun shared-interface-B-1

# 重新生成摘要
node scripts/ab-metrics.mjs reports/ab-e2e-runs.json \
  --output reports/ab-e2e-summary.json
```

runner 默认使用隔离 `DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu` 和 fixtures `/tmp/dma-ab-fixtures`；可用 `--dsh-home` / `--fixtures` 覆盖，但会拒绝真实 desktop 的 `~/.dsh`。
