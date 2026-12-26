# 研究型写作

- [技术方案对比报告演示](./technical-comparison-demo.md)
- [真实写作对照与失败回归](./portfolio-evaluation.md)
- [GitHub Markdown 只读知识源、索引恢复与撤权清理](./github-markdown-sync.md)
- [知识库页面查询与轮询](./knowledge-polling.md)

## 使用

在文档助手的写作流程中显式选用“研究型写作”，选择知识库或附加资料，再提交写作要求。支持独立文稿和当前文档建议；正文仍由用户预览采纳。Plan 模式和明确要求先确认计划的任务沿用原确认入口，其他 Agent 请求不额外增加确认。

「报告结构」可选对比报告、调研综述或清单报告，默认由研究简报自动选择。 [调研报告结构](research-report-structure-change.md)

已保存的私人研究报告可选一项已记录的缺口，追加知识库资料，在核对新引用后采纳局部修订。 [已保存研究报告的局部修订](research-report-revision-change.md)

先生成研究简报，将必答问题关联到章节；Worker 返回短交接及独立研究明细。每个 Researcher 最多搜索三次、最多八轮调用。后续搜索绑定 question_id 和 gap_reason；重复查询、连续两次无新证据或额度不足时停止。首次空结果允许换查询。最终一轮用于提交发现、冲突和缺口。

要求覆盖审查与事实核验分开：事实有依据但遗漏一个问题仍需处理。已有资料漏写时修订，缺资料时定向补查，错误步骤按依赖失效重跑，必要条件不明时澄清。默认策略共用一次纠错和一次补查，详见[新版试用](#研究闭环试用)。修改后重新审查覆盖和事实。资料仍不足可以交付明确说明缺口的部分草稿；技术性核验故障进入可恢复中断，不交付未完成核验的候选。

## 长网页与长文

研究流程的个人 Tavily 路径保存服务返回的正文快照，按问题返回有偏移的相关摘录。原文与 Worker 实际观察内容分别保存，read_task_evidence 可分页回取。搜索摘要、原文及工具输出继续区分，网页摘要仅用于导航。只有已取得原文的来源才标记 source。未使用个人正文能力的原生搜索不会被伪装成已读网页。

新建研究任务会按当前问题从个人 Tavily 结果中选出最多两个有原文的页面，在一次可选模型请求里生成独立摘要。预算不足或模型失败时仍返回原文摘录。 [多页证据筛选和摘要](research-web-navigation-change.md)

研究明细以问题组织，Supervisor 继续读取短交接；Writer 可用 read_research_notes 分页读取成功依赖的明细。明细里的事实和冲突必须引用该步骤实际读取并采用的证据。

长正文事实核验按 Markdown 段落分批，每批通常不超过 2400 字符，保持原文 UTF-16 位置并合并唯一结论标识；批次的模型请求仍共享根预算，所有批次通过后才能交付。代码、表格等原子块不拆开。单个超大块仍受模型上下文与输出上限限制。

目标字数至少 4000 或简报有至少四个正文章节时分章生成；选区修改跳过分章。章节使用相关研究笔记和预算内的证据预览，完整证据仍保留。章节产物按输入及提示词指纹保存，恢复复用已提交章节，全文整合后重新核验。当前文档整合保留每条 edit 的标识、操作和目标，不能扩展范围。

章节缓存按完整请求消息和生成选项计算指纹，命中后重新检查结构与引用。原策略将完整简报交给每章。新建任务按章节依赖裁剪简报，同时将相关原文和引用版本计入指纹。最多同时生成 3 章，按大纲顺序整合，事实核验最多同时处理 2 批。详见[研究任务并发与增量生成](research-incremental-execution.md)。

## 接口与存储

- Skill 定义新增可选 workflow=standard/research_writing；复制 Skill 保留 workflow，旧定义缺省 standard。
- 使用原 POST /ai/agent/runs 和 skill_id；capabilities.research_writing_available 表示可用性。
- GET /ai/agent/runs/:id/research?question_id=q1&offset=0&limit=10 返回简报、覆盖报告和研究明细。limit 为 1—20；读取前重新核对当前身份和资料权限、版本。
- SSE 增加 research_brief、research_progress、research_section、research_coverage，复用持久化全局 seq。事件不广播网页全文或全部笔记。
- AgentResult 保持原五种类型，研究报告是任务附属产物。

复用 agent_runs.payload 和 agent_run_artifacts，不新增表。新研究任务保存 agent-v2-research-1 策略和 research-writing-1 提示词版本；普通 v2 保留 agent-v2-policy-1，v1 保持原拓扑。恢复使用保存的策略，未知或被篡改策略拒绝恢复。已经发布的提示词版本需要保留，修改其内容时发布新版本并保留旧版本处理未过期任务。

成功步骤和章节可复用；步骤内部尚未完成的模型／工具调用仍可能重做。账本预算和累计运行时间不重置，原文快照随运行产物按既有保留策略清理。

## 模型与预算

AGENT_MODEL_ROUTES 新增可选职责：researcher、web_summary、research_compressor、writer、coverage。未配置时 researcher/writer 回退 main，web_summary/research_compressor 回退 plan，coverage 回退 critic。复用模型 Profile、能力检查、熔断、回退及隐藏推理生命周期。分类和规划继续使用既有角色。

根预算保持原 AGENT_MAX_MODEL_REQUESTS、AGENT_MAX_TOTAL_TOKENS、AGENT_MAX_TOOL_CALLS、AGENT_TIMEOUT_SECONDS 等配置。研究和章节请求保留最终交付额度，摘要、压缩、审核、失败及重试计入同一账本。追踪记录职责、实际模型、提示词版本和哈希、耗时与用量，不保存隐藏推理或凭证。没有经过真实对照评测，不调整默认模型。

## 验收命令

```powershell
npm run type-check
npm run build
npm run validate:research-writing
npm run eval:research-writing -- --out evals/results/research-controlled-new
npm run eval:agent-business -- --research --research-baseline --out evals/results/research-baseline-new
npm run test:graph:mysql -- --cacheDirectory=.cache/jest
```

Windows 沙箱限制默认临时目录时，Jest 使用工作区 cacheDirectory；前端 Vitest 的 TEMP/TMP 可以指向工作区 .cache/test-tmp。

真实验收和原流程对照使用相同题集、模型与评分规则。只使用新建的独立测试库、独立向量集合和合成 business 用户；知识范围限定为本次创建的 Orion 资料 ID。关闭联网、后台 Wiki 沉淀和文档记忆提取，不读取业务知识库。

```powershell
npm run eval:research-writing:real -- --counter evals/results/agent-switch-20261109/model-counter.json --out evals/results/research-real-new
npm run eval:agent-business:real -- --research --research-baseline --counter evals/results/agent-switch-20261109/model-counter.json --out evals/results/research-baseline-real-new
```

所有真实请求和评分共用原 100 次累计上限，不重置计数。输出保留原始候选、过程、覆盖、事实审核、失败成本、延迟和 Token。模型评分不代替人工复核，未完成场景保持 blocked/not_run。

## 启用与回退

### 研究闭环试用

`AGENT_RESEARCH_RECOVERY_V2` 默认关闭。开启后，新建的 Graph v2 研究写作任务保存 `agent-v2-research-2` 策略。关掉开关后，新任务使用原策略，已有任务按创建时的策略和提示词版本恢复。试用复用原 Skill、接口和数据库表。

新版覆盖审查在请求补查时返回 `recovery.question_ids`，并复查上一轮候选中未解决的问题。每个任务最多两次补查，主管在初稿前的补查计入同一限额。第二次必须由草稿覆盖审查触发。每步仍最多搜索三次。同一问题未取得此前未观察到的原始证据时停止追加补查。预算不足时保留最终复验额度。有事实依据且逐项注明缺口的候选可以部分交付，修订后的候选仍需重新通过覆盖和事实核验。

同题对照运行以下命令。两组使用同一个研究写作 Skill；`--research-baseline` 对照的是另一个写作 Skill。

```powershell
npm run eval:research-writing -- --out evals/results/research-recovery-off
npm run eval:research-writing -- --research-recovery-v2 --out evals/results/research-recovery-on
```

报告记录必答问题覆盖、已核验结论数、补查次数、模型请求、Token 和耗时。真实模型对照在两条命令中改用 `eval:research-writing:real`，并为两次执行传入同一个已有的 `--counter`。完成同题对照和人工复核后再启用业务试用。

### Graph 启用

研究型写作依赖 Graph、约束和写作偏好的数据库迁移。已保存报告的局部修订增加了报告和修订记录两张表。业务环境先备份并执行迁移，完成构建、回归和验收后，再设置 AGENT_GRAPH_ENABLED=true、AGENT_GRAPH_VERSION=v2 并重启服务。

回退可关闭新建图任务或停止提供研究写作 Skill，旧运行的策略实现与读取、恢复入口保留。停止或失败任务不暗中续跑，不重置预算。

实际进度和验收结果见 research-writing-implementation.md。

## 研究改造记录

| 改造主题 | 当前状态 |
| --- | --- |
| [上下文分配与记忆召回](agent-context-memory.md) | 优先保留分歧证据，按任务阶段分配预览预算，召回相关问答和文档记忆 |
| [执行依赖图与事件回放](agent-execution-replay.md) | 按事件查看步骤依赖、执行次数、Worker 用量与章节复用 |
| [跨任务证据复用](research-evidence-reuse.md) | 研究任务合并相同召回，按权限和版本复用已核验的向量候选 |
| [新增反例与历史结论复核](research-source-updates.md#新增反例与历史结论复核) | 识别已引用资料中的新限制，按报告开启私有资料反向检索，命中后复核并由用户确认 |
| [细粒度证据依赖图](research-source-updates.md#细粒度证据依赖图) | 从引用片段追踪到结论和依赖章节，更新时重新定位并复核 |
| [研究任务并发与增量生成](research-incremental-execution.md) | 新建任务按依赖复用章节，并行核验，研究明细按请求合并查询与校验 |
| [技术方案选型的初稿反证审查](technical-comparison-demo.md#初稿反证审查) | 记录质疑处理结果和证据，研究进度与授权明细分离 |
| [研究任务控制、预算与失败恢复](research-task-controls.md) | 新任务动态估算检索额度，按证据缺口分配补查次数，旧任务按原策略恢复 |
| [P0 研究闭环与真实模型验证](research-recovery-change.md) | 闭环已实现，受控对照已通过，真实模型验证待完成 |
| [P1 多页证据筛选和摘要](research-web-navigation-change.md) | 已实现并通过受控验收 |
| [P2 调研报告结构](research-report-structure-change.md) | 已实现并通过受控验收 |
| [P3 实时执行进度与补查时间线](research-supplement-visibility-change.md) | 已实现并通过受控验收 |
| [已保存研究报告的局部修订](research-report-revision-change.md) | 已实现并通过同报告受控对照 |
| [知识变更感知与研究报告自动更新](research-source-updates.md) | 批量检查受影响段落，临时失败退避重试，版本复查后提交候选，由用户确认采纳 |
