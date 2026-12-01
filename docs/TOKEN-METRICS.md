# Token 与质量度量

本文固定 A/A2/B 的口径。后续报告必须沿用同一口径；换口径要在报告中单列并说明影响。

## 四类 token

根 Session 分别记录，不合并成单一数字：

| 报告字段 | tokenUsage 投影字段 | 含义 |
|---|---|---|
| `uncachedInput` | `uncachedInputTokens` | 未命中前缀缓存的输入 |
| `cacheRead` | `cacheReadTokens` | 命中缓存的输入（仍占上下文，不能当成消失） |
| `cacheWrite` | `cacheWriteTokens` | 写入缓存的输入（不能漏记） |
| `output` | `outputTokens` | 输出 |

```text
rootTotal = uncachedInput + cacheRead + cacheWrite + output
uncachedProxy = uncachedInput + output          # 不可缓存工作 proxy
perDelivery = rootTotal / acceptedDeliveries
perDeliveryUncached = uncachedProxy / acceptedDeliveries
```

主指标：**每接受交付的根四类 token 总和**（场景内取中位数，同时给范围）。另报 `perDeliveryUncached`，避免用 cacheRead 的体量掩盖不可缓存工作的变化。

「接受交付」指根/检查已验收的交付，不是 worker 自称完成。验收必须基于退出码或可观察条件。

## 辅助指标

- 根请求数；根实际读取原始工具结果的次数；返工/重派次数；`重派次数 / 接受交付数`。
- 每场景接受交付数。
- worker token、系统总 token、墙钟时间、worker 失败数，防止把成本从根移给大量 Flash 后仍宣称整体更高效。
- 若启用轮换或压缩：次数与对应根请求；没有可靠来源的项标 `not_run`，不估算。

## 质量门槛（不得退步）

- 验收命令通过率与证据完整率。
- 证据抽检不一致数：worker 返回原始命令、退出码与必要尾部日志；根对高风险交付至少抽查一条。
- 写范围违规数、共享接口未授权变更数。
- 高风险漏审数、交付后返工次数。
- 每场景 BLOCKED 回合数与原因分布；无心跳设计不宣称可测“BLOCKED 及时性”。
- 最终用户可见产物完整，不只统计内部任务完成。

## A / A2 / B

A 是“无新插件、无新 prompts”的基线，但旧 route-lock 是否保留**不是默认前提**：每次报告都必须显式记录 A 是否仍启用旧 route-lock、旧插件版本/加载方式，以及为何这样选。本轮 A 的口径是**无本插件、无新 prompts**（旧 route-lock 也已移除），不能与“保留旧 route-lock 的 A”混用。

| 组 | 环境 |
|---|---|
| **A** | 无新插件、无新 prompts 的基线；必须记录是否保留旧 route-lock（本轮 A=无插件、无旧 route-lock） |
| **A2** | 新 setup + 新 route-lock，无新 prompts（区分路由/配置与 prompts 的影响） |
| **B** | 新 setup + route-lock + prompts，其他模型与 effort 同 A/A2 |

三个组保持相同模型、effort、fixture 与场景定义；只有被比较的变量不同。

## 场景与运行

五个固定场景：

1. 单文件小任务。
2. 两项独立调查。
3. 多文件共享接口功能。
4. 信息不足 / 越界。
5. 同构批量任务。

**Scenario 与 Wave 只是测量标签**，用于给快照/样本分组；它们不触发 setup、route lock、prompts 或任何运行时状态。单页默认把它们折叠在“高级诊断 / 实验诊断”里，API 字段保留以兼容既有度量脚本。

**stable/正式发布**要求每个场景每组至少三轮，使用**全新根 Session** 与相同脱敏 fixture；报告中位数与范围，不只挑最好一次；采用场景级配对比较，P0 根据基线重复波动定义噪声带。

**pilot** 允许每组只跑 1 轮，但必须同时满足：标记 `experimental`、`sampleSufficient=false`、报告只称“观察”而不称“节省/收益”，并明确未覆盖真实委派或样本不足。0.1.0 的 A/A2/B 就是 1 个 replicate 的 pilot，不能据此满足 stable 门槛。

0.2.0 最新的 **V03 真实回归完成 6/18 run**（3 场景 × A2/B × 1 replicate，prompt v3）：6/6 accepted，A2 0 委派，B 共 7 次/7 worker、3/3 run 有写域 worker；每接受交付根四桶中位数：

| 场景 | A2 | B | B/A2 |
|---|---:|---:|---:|
| multi-module | 190,344 | 152,900 | 0.803 |
| multi-bug | 121,390 | 199,007 | 1.639 |
| review-fix | 122,770 | 237,693 | 1.936 |
| 总体 | 122,770 | 199,007 | 1.621 |

只有 multi-module 省 19.67%，整体更差，**不能把委派次数当成节省**。V02 的 9/27 run、总体 **+3.1%** 保留为历史。V03 仍是 `experimental`：目标 18 run 未跑满、只有 1 个 replicate，不能据此满足 stable。后续开放项是按任务规模/合并小修复给一个 worker、减少等待，**尚未实现**。见 [`reports/AB-E2E-V03.md`](../reports/AB-E2E-V03.md)。

## 发布判定

稳定版要求同时满足：

1. 主指标总体中位数改善；
2. 至少 4/5 场景不劣化超过噪声带；
3. 所有质量门槛不退步；
4. 改善不是靠漏审、漏测、失控重派或降低根模型/effort 换取。

样本不足时：可以报告观察到的百分比差异，但必须同时标注 replicate 数、方向与样本不足，保持 **experimental**，不得把差异写成“节省/收益”，也不采用单源外部文章数字。所有失败、`not_run` 与回滚缺口公开。

## 报告模板

```text
DSH / 插件版本 / 隔离 profile / 日期
组别（A / A2 / B）与场景
轮次：每轮 acceptedDeliveries 与四类 token
中位数与范围：perDelivery、perDeliveryUncached
worker/total token、根请求数、重派率、墙钟
质量门槛逐项结论
结论：pass / fail / not_run
```
