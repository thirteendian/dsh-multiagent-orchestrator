# 0.5.0 功能验收矩阵

本矩阵对照 `NEXT-REFACTOR-PLAN.md` §10，区分本地契约证据与真实 Host。`verified` 只表示所列本地证据已通过；真实 Desktop、真实模型会话与完整 `mountPreset` 不由此推断。

共同证据：

- **LOCAL**：根实际执行 `npm test` 与 `npm run check`，exit 0，532/532、0 fail、0 skipped、0 todo；docs/version/client/diff-check 通过。
- **P0B**：`reports/acceptance/0.5.0-p0b/runs/20261202T090918Z-68271/report.json`，status=pass、exitCode=0，pre/post hash 与 manifest 不变。
- **FINAL**：最终 round 的 `reports/acceptance/0.5.0-final/manifest.json` 与 fresh verifier report。冻结/验收前为 `not_run`；生成后 report 是最终本地验收的外部证据，验收后不再修改本受保护矩阵。

| ID | 状态 | 证据或未执行原因 |
| --- | --- | --- |
| A1 | verified | LOCAL + 独立 review：无新增压缩插件依赖、默认启用或安装建议；禁止性文字不视为依赖 |
| A2 | verified | LOCAL 含 `test/preset-compaction-overlay.test.js`；只精确关闭 `tool-result-pruner` |
| A3 | verified | 独立 review 未发现新运行时裁剪/摘要注入；spill 路径保留 |
| A4 | verified | LOCAL 含 probe/verify spill 与 delegation 完整回传测试；worker 原文留在各自 Session |
| A5 | verified | `skills/context-discipline/SKILL.md` + `test/docs-0-5.test.js`：只在阶段/用户边界写摘要，不改当前上下文 |
| B1 | verified | `docs/plans/0.5.0/plan.md` + docs 契约：目标/非目标/波次/验收/基线/决策齐全 |
| B2 | verified | `progress.md` + docs 契约：状态词、证据指针、失败/下一步，无流水账 |
| B3 | verified | `AGENTS.md` 65 行 + docs 契约：稳定命令/边界/索引/限制，无当前进度 |
| B4 | verified | context-discipline/delegation/drift-recovery frontmatter 与 `test/drift-recovery.test.js`；懒加载索引齐全 |
| B5 | verified | plan/skill 明确 owner、写域、更新/过期规则；最终哈希只认 FINAL manifest，避免自指失效 |
| B6 | verified | `test/prompts.test.js` + docs 静态门：只给索引/JIT，不整篇注入 |
| C1 | verified | `test/diagnostics-0-5.test.js`：阈值、压缩≥2、阶段、预算、漂移、用户信号及 unknown 三态；真实 Host 信号源未接入 |
| C2 | verified | 根 `handoff.md` 字段完整 + docs 契约；证据指针到 P0B/LOCAL/FINAL |
| C3 | not_run | 未创建真实新会话演练读取顺序；流程已写入 context/drift skill |
| C4 | verified | 独立 review：插件只检测/提示，不创建或切换根 Session |
| D1 | verified | `test/drift-recovery.test.js` 锁定六类信号与停止/检查点流程；真实模型漂移检测未验证 |
| D2 | verified | 独立 review + 实际工作树：未 reset/checkout/清理，未重写旧历史 |
| D3 | not_run | 未在真实 Desktop 从可信检查点原生分叉；无证据不宣称恢复成功 |
| D4 | not_run | 未执行实际工作区备份/反向 diff 恢复演练；授权与备份流程已写入 drift skill |
| D5 | verified | 独立 review：无 `dsh-chat-rewind` 依赖或运行时引用；skill 仅作禁止性说明 |
| E1 | verified | prompts/delegation skill 固定单任务、专项、fan-out、verifier 的适用条件 |
| E2 | verified | LOCAL + 独立 review：实现/综合/验证/对抗分离，根终审；reviewer 角色只读 |
| E3 | verified | `test/delegation.test.js`：真实写域重叠拒绝，read-only 可共享证据 |
| E4 | verified | LOCAL 含 `test/reviewers.test.js`：continuable/fresh/high-risk/self-review 边界 |
| E5 | verified | 独立 review：无 ready→notify→claim 时不实现黑板或事件总线 |
| E6 | verified | 独立 review：未新增无中心自由群聊 |
| F1 | verified | LOCAL + `test/probe-verify.integration.test.js`：verify pwd 使用 Session workspace，无 Host cwd fallback |
| F2 | verified | 同上 + `test/probe-verify.test.js`：目录一层、排序、200 条上限、truncated/listDir 缺失 |
| F3 | verified | 集成测试真实 chdir、同名不同内容文件、绝对/相对 cwd、WORKSPACE_UNKNOWN、0 次未知 workspace spawn |
| F4 | verified | delegation/prompt 测试：单任务兼容但路由原生/根；≥2 才推荐 delegate_many |
| F5 | verified | delegation 测试：>12、大 unicode/structured/outputFallback，无截断 |
| F6 | verified | delegation 测试：started/rejected/unscheduled 分离，部分失败保留成功 |
| F7 | verified | delegation/prompt/skill 测试：省略 writeScope=read-only、[] 非法、worktree 要求写域、reviewer 同样只读 |
| F8 | verified | prompts/delegation 测试：原生结束回合；caller 只能独立工作或 wait_children |
| G1 | verified | 实现与两轮独立 review 已完成；N1–N4 均已修正并复核/根验；FINAL 冻结是后续动作，不再改实现 |
| G2 | verified | P0B + `test/acceptance.test.js`：manifest 哈希独立复算，dirty/untracked 纳入 |
| G3 | not_run | FINAL fresh verifier 尚未执行；P0B 已证明只读契约+hash 流程，但不能替代最终 round |
| G4 | verified | `test/acceptance.test.js`：源码/测试/脚本/新增/删除/运行中变化均 round_invalid 非零 |
| G5 | verified | docs/ACCEPTANCE + 根流程：公共入口变更由根裁决；验收中实现者不得修改 |
| G6 | verified | LOCAL 含 worker-sandbox/delegation 回归；文档明确 worktree/read-only 非 OS 权限 |
| H1 | verified | P0-A 根验收 482/482，后续 LOCAL 532/532 无回归 |
| H2 | verified | P0B fresh verifier pass；后续 LOCAL 532/532 无回归 |
| H3 | verified | P1-A 根合并 505/505，后续 LOCAL 532/532 无回归 |
| H4 | verified | P1-B 根合并 514/514；reviewer 修正后 LOCAL 532/532 |
| H5 | verified | P2 目标回归与 LOCAL 532/532；诊断/技能契约通过 |
| H6 | not_run | 真实 Desktop 重载、插件诊断可见性、日志/截图/版本号未执行 |
| H7 | not_run | 真实模型会话 S1–S10 未执行；本地 mock/契约测试不替代 |
| H8 | not_run | 完整 mountPreset 未在真实 Desktop 执行；不能写 not_applicable 或 pass |
| I1 | verified | 独立 review + LOCAL：未新增 token/价格实验、自动重试/根轮换、黑板、安装、记忆改动、运行时压缩或历史重写 |

## 最终裁决边界

FINAL fresh verifier 只读执行冻结的 `npm test` 与 `npm run check`；report 的 status/exitCode、pre/post hash 和 manifest hash 是最终本地验收依据。即使 FINAL pass，H6–H8、C3、D3/D4 仍未执行，因此 0.5.0 仍只能称 **local candidate**，不能称 fully accepted。
