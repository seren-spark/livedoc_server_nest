# 文档 Agent 接入 LangSmith

2026-12-15 · 后端文档助手 · 默认关闭 · 无新增数据库迁移

## 改造前

LiveDoc 已通过 [startAgentSpan](../src/ai/agent-execution.ts) 记录工作流节点、模型和工具的开始时间、耗时、状态和父子关系。开发者可通过本地审计接口查询任务，通过聚合指标查看模型用量。排查「计划确认后哪次调用最慢」时，需要手动比对任务保存的多轮记录。

[模型适配层](../src/ai/llm.service.ts) 直接调用供应商 HTTP 接口。LangGraph 的节点边界与一次实际模型请求并不一一对应。一次节点执行可能触发多次调用、降级重试和工具执行。图任务恢复后又会带上之前保存的追踪记录，直接导出整份任务会重复计算历史用量。

## 改造后

普通对话和 Graph v1、v2 复用本地追踪记录。每次执行结束、暂停或等待用户输入时，后端把本轮记录转换为一条 LangSmith Trace，异步交给固定版本的 `langsmith` JS SDK。前端进度仍走原有 SSE 接口。审计、任务恢复、并发控制和预算扣减继续由 LiveDoc 管理。

| 入口 | 在 LangSmith 中查看 | 实现 |
| --- | --- | --- |
| 普通对话 | `LiveDoc.Direct` 下的 Supervisor、Worker、模型和工具调用 | [DocumentAgentService](../src/ai/document-agent.service.ts) |
| Graph 任务 | 每个执行代次一条 `LiveDoc.Graph`，可查看工作流版本、状态和子调用 | [AgentGraphService](../src/ai/graph/agent-graph.service.ts) |
| 暂停与恢复 | 用同一 `thread_id` 查看同一任务的各次执行。切换代次后只发送本轮新增记录 | [记录转换](../src/ai/langsmith-trace.ts) |
| 模型重试 | 每次已有模型调用记录对应一个 `llm` 子项，包含可用的模型标识、供应商、尝试次数和 Token 用量 | [AgentRuntimeService](../src/ai/agent-runtime.service.ts) |

例如，一次计划任务先等待确认，再主动暂停，继续后生成待采纳候选。查看该线程时，应看到 `waiting_input → paused → awaiting_review` 三条根记录。展开第三条，查看本轮的执行和交付耗时。第一轮的准备工作不会再次导出。未单独记录耗时的人工中断通过根状态体现。用户离线等待的时间不计入下一次运行。

### 数据边界和故障处理

- [转换函数](../src/ai/langsmith-trace.ts) 只构建允许上报的字段。输入、输出均为空对象。用户 ID、文档 ID、原始运行 ID、提问、正文、选区、工具参数和结果、原始错误、凭证均不进入追踪正文。未知工具名称归为 `other`，MCP 工具统一标记为 `mcp`。认证密钥只用于请求认证和本地 HMAC 计算。
- 每个任务基于运行 ID 和服务端密钥生成 HMAC-SHA256 线程标识。它同时决定采样结果。相同密钥下，一个任务多次恢复采用同一采样决定。轮换密钥会改变关联标识。同一对话中不同任务分属不同线程。
- 允许上报部署配置里的模型名和供应商短标识。请勿在模型别名中放入敏感信息。模型用量放在子调用的 `extra.metadata.usage_metadata`，不在根节点重复累计。供应商未报告完整用量时保留未知状态。费用显示依赖 LangSmith 的模型定价匹配和工作区配置。
- [上报服务](../src/ai/langsmith.service.ts) 每次只发送一批，最多排队 32 批，每批保留根节点及前 256 条调用，截断数见 `omitted_spans`。请求超时 3 秒，禁止跨地址重定向，无自动重试。错误响应、超时和队列溢出只丢弃对应追踪，告警限频为每分钟一次。关闭服务时最多等待约 3 秒后取消未完成上报。
- 上报队列只驻留内存，外部追踪适合诊断。进程异常退出时，未完成的执行或尚未发送的追踪可能丢失。此版本不回填历史任务，不导出用户反馈或原文，不提供实时逐 Token 追踪。

### 启用与关闭

在后端部署环境设置下列变量，密钥通过密钥管理服务或未纳入版本控制的本地环境注入。前端不需要任何密钥。

```dotenv
LIVEDOC_LANGSMITH_ENABLED=true
LIVEDOC_LANGSMITH_SAMPLE_RATE=1
LANGSMITH_PROJECT=livedoc-development
LANGSMITH_ENDPOINT=https://api.smith.langchain.com
# 必填 LANGSMITH_API_KEY
# 多工作区密钥可指定 LANGSMITH_WORKSPACE_ID
```

1. 按工作区所在区域选择服务地址。仅本机回环地址允许 HTTP，其他地址需要 HTTPS。采样率范围为 0 到 1，0 表示不发送。初次验证可在开发环境使用 1。
2. 保持 `LANGSMITH_TRACING`、`LANGSMITH_TRACING_V2`、`LANGCHAIN_TRACING`、`LANGCHAIN_TRACING_V2` 未设置或为 `false`。任意一项为 `true` 时，[配置检查](../src/config/langsmith-config.ts) 会拒绝启动，避免全局自动追踪绕开字段过滤。显式启用却缺少密钥也会报错。
3. 重启后端，运行 `npm run config:check` 查看 `agent_langsmith_enabled`。该值仅表示本地开关和采样配置，不证明云端已收到请求。使用无敏感内容的测试任务，在目标项目检查根记录、模型调用和匿名线程。
4. 关闭时将 `LIVEDOC_LANGSMITH_ENABLED=false` 并重启后端。无需回滚数据库，已上传数据仍受工作区的保留策略管理。

## 验收结果

本次使用 Windows、本机 HTTP 接收端、受控模型和单独的 MySQL 8.0 测试实例。测试脚本用临时密钥将 SDK 的真实 HTTP 请求定向到本机，没有向 LangSmith 云端发送业务数据。

| 验收项 | 实测结果 |
| --- | --- |
| 普通对话 | 1 个线程，1 条已完成链路，含根节点共 5 条记录。父子调用正确关联，包含模型和工具。 |
| Graph 恢复 | 计划确认、应用重启、暂停与继续后，共收到 3 批、21 条记录，均属于同一个匿名线程。`worker.prepare` 只出现一次。 |
| 出站内容 | 本地接收端检查项目名、认证头、父子 ID、空输入输出、Token 元数据和敏感字段。请求体不包含样例正文、用户标识和测试密钥。 |
| 限流与拥塞 | 模拟首批返回 429，下一批成功。阻塞首个请求后连续提交 40 批，1 批发送中、32 批排队、7 批丢弃，解除阻塞后共发送 33 批。 |
| MySQL 回归 | 4 个套件共 30 项通过，覆盖工作流、会话约束、写作技能与偏好。 |
| 后端回归与构建 | 9 个相关套件共 114 项通过，含 8 项 LangSmith 测试。模拟请求挂起后按时取消，下一批仍能发送。TypeScript 类型检查及后端构建通过。 |

本轮尚未使用真实 LangSmith 工作区校验云端入库、页面展示和费用归集。两项端到端场景复用了已有用例，未额外计入回归用例数。

### 复验命令

在后端仓库执行以下命令。以下命令无需真实密钥或业务数据库。

```powershell
npm test -- --runTestsByPath tests/langsmith.spec.ts
npm run verify:langsmith
npm run type-check
npm run build
```

Graph 验证会在指定实例中创建并清理专用的 `livedoc_langgraph_integration_test` 库中的测试数据。仅对独立测试实例设置 `GRAPH_TEST_DATABASE_URL`，再运行以下命令。

```powershell
npm run verify:langsmith -- --mysql
npm run test:graph:mysql
```

[本地接收脚本](../scripts/verify-langsmith.mjs) · [上报与故障测试](../tests/langsmith.spec.ts) · [官方线程关联说明](https://docs.langchain.com/langsmith/threads) · [官方模型用量说明](https://docs.langchain.com/langsmith/log-llm-trace) · [官方敏感数据处理说明](https://docs.langchain.com/langsmith/mask-inputs-outputs)
