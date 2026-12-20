# 研究任务控制、预算与失败恢复

## 改造前

研究写作已有请求总额、检索次数限制、补查停止条件、失败重试和检查点。用户可以暂停和恢复，无法只停止后续检索。节点调用信息保存在 Trace 中，研究明细未汇总成本。单段事实核验失败也可能把全文交给修订模型。

## 改造后

在文档助手中启动研究任务，进入研究阶段后暂停，选择「停止新增检索，继续写作与核验」。再次暂停可选「恢复检索并继续」。保留原任务、已完成步骤和累计预算。新命令使用原来的请求幂等键和期望版本，只有暂停或中断的研究任务可以在 continue 时传入 research_mode，取值为 stop_search 或 allow_search。普通继续沿用当前设置。不会取消已经发出的请求、扩大授权或跳过核验，已选资料仍可读取。缺少依据时应说明缺口，无法通过核验时不交付。

| 环节 | 规则 |
| --- | --- |
| 步骤预算 | 按剩余 Token、未结算预留、分章数、请求余额和当前并行数估算可用轮次，每步允许 0 至 3 次搜索。预留一次交接，章节整合另预留 8000 输出 Token。搜索额度为零时回到普通收尾预留，避免分章预估挤占必要的资料读取与交接。后台账本在发请求前仍检查总上限 |
| 补查 | 补查与汇总读取已完成步骤的查询指纹，重复查询停止。按问题判断是否有新证据。研究明细按候选版本展示上一轮缺口、解决数及当前缺口。修订也会影响该计数，不能将变化全部归因于补查 |
| 节点用量 | 从模型 Trace 向上找到所属图节点，统计请求数、失败数、已知 Token、用量未知次数与模型累计耗时。并行耗时有重叠，不能直接视作任务总耗时 |
| 执行失败 | 将错误归入来源、预算、证据、输入或执行类，记录处置策略。可重试的步骤等待用户继续。权限、版本和预算错误不会自动重试 |
| 局部修复 | 当覆盖检查允许交付且事实错误集中在多段文稿的单个普通段落，提交该段作为修订候选，服务端保留标题和其他正文。跨段、表格或结构缺失沿用原修订流程。候选仍须再通过覆盖与事实核验 |

相关模块包括[策略](../src/ai/research-policy.ts)、[执行环境](../src/ai/graph/graph-runtime.ts)、[生成和修订](../src/ai/research-writing.service.ts)、[对照表规则](../src/ai/research-comparison.ts)及[已保存报告的变更追踪](research-source-updates.md)。

### 执行与修订边界

Worker 分开处理依赖证据收集、消息组装、交付校验和执行循环。检索次数、章节输出、整合输出与预留请求数集中在 `RESEARCH_LIMITS`。单段修订只选择根节点下的普通段落。替换时要求新片段解析为单个段落，重新解析全文后对比预期语法树，忽略位置偏移。未闭合围栏等会改变后文结构的片段被拒绝。涉及多段或结构化区块时沿用原有整稿修订和复核流程。

## 验收

补充了 Markdown 结构回归，覆盖围栏、标题、分隔线、列表、引用、链接定义，以及保留后文表格和代码块的正常替换。

2026-12-19 在本机使用固定模型响应和独立 MySQL 测试实例。后端 13 个专项测试套件 169 项通过，前端 24 个测试文件 118 项通过，Edge 固定响应 8 项通过。两次补查、证据无增量、预算不足、持续核验失败、已保存报告变更共 5/5 通过。额外的 MySQL 专项覆盖暂停续接、研究控制命令的版本与幂等、GitHub 增量和暂停恢复。前端使用受控 HTTP 验证暂停后向同一任务发送停止检索命令，未验证真实模型效果、生产费用或真实 GitHub 权限。

以下命令均在后端执行。后两项需要将 GRAPH_TEST_DATABASE_URL 指向可创建专用测试库的本机隔离实例。

```sh
npm test -- --runTestsByPath tests/research-policy.spec.ts tests/research-comparison.spec.ts tests/research-writing.spec.ts tests/research-report-revision.spec.ts tests/github-markdown-source.spec.ts tests/agent-business-budget.spec.ts
npm run test:graph:mysql -- --testNamePattern 'GitHub Markdown|research intervention|pause drains'
npm run eval:research-writing -- --research-recovery-v2 --case research-report-revision,research-recovery-two,research-recovery-stalled,research-recovery-budget,research-recheck
```

前端执行 `npm test` 和 `npm run test:browser`。本机已安装 Edge 时可将 LIVEDOC_E2E_BROWSER 设为 msedge。
