# P1 文档助手与工作流重构

2026-12-14 · 覆盖编辑器文档助手和可恢复的 LangGraph 工作流。用户仍从编辑器打开文档助手，发送请求、确认计划、补充回答并决定是否采纳候选。

## 改造前

| 入口 | 原有职责与维护困难 |
| --- | --- |
| [前端面板基线](https://github.com/seren-spark/livedoc/blob/315e613194aabb73680acdad8119b5d932462adc/src/components/Knowledge/DocumentAgentPanel.tsx) | 2,458 行。处理事件的同一个回调既更新消息，又保存恢复标记、映射编辑器选区。附件轮询、引用定位、回复和输入区也在同一文件。要验证一次重规划会影响哪些步骤，需要沿着 UI 回调追踪状态变化。 |
| [后端工作流基线](https://github.com/seren-spark/livedoc_server_nest/blob/4ec9f1deccbc6e654473ffeb299fb97f787c92ad/src/ai/graph/agent-graph.workflow.ts) | 1,112 行。图状态、运行预算、事件写入、节点实现和条件边集中在工作流中。计划是否先确认、补查后是否可以写稿等规则分散在建图逻辑里。 |

一个具体的恢复问题发生在用户点击「继续任务」后立即切换文档时。旧请求返回后，原逻辑仍会尝试更新任务并订阅旧流，随后才依靠取消信号和事件回调过滤迟到的数据。

## 改造后

### 前端从输入到采纳

[面板](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/DocumentAgentPanel.tsx) 保留 550 行，负责组合界面、发送前校验、编辑建议与候选采纳。输入区和回复区通过明确的动作回调与面板交互。

| 维护场景 | 修改入口与约束 |
| --- | --- |
| 问题、模板、资料和引用 | [输入区](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/AgentComposer.tsx) 与 [输入状态](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/useAgentComposer.ts) 管理表单。[资料](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/useAgentMaterials.tsx) 负责上传、轮询和文档搜索。[引用](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/useAgentCitations.tsx) 负责预览、版本校验与定位。 |
| 消息与进度 | [事件状态更新](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/agent-turn.ts) 的 `reduceAgentTurn` 接收原消息和单个事件，返回下一条消息状态。它不请求网络、不写浏览器存储、不修改编辑器。[回复区](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/AgentReply.tsx) 只计算一次未引用资料列表，保留已引用和已读取两组来源。 |
| 发送、暂停、继续、切换文档 | [运行控制](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/useAgentRun.tsx) 负责请求、游标、选区和反馈。[恢复](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/useAgentRecovery.ts) 管理直接流结果恢复、Graph 订阅和编辑器监听。切换文档、退出登录或新建对话时清理上轮运行状态。继续请求返回时先检查取消信号和当前运行代次，过期响应不会发起订阅。 |

事件按传输层给出的顺序处理。恢复时，图快照、结果和完成通知可能共享同一游标，按序号在消息函数里一律去重会漏掉结果。文本增量会累加，重复网络帧仍由传输层处理。

### 后端从建图到交付

[工作流入口](../src/ai/graph/agent-graph.workflow.ts) 保留 133 行，负责依赖组装、节点连线、按版本选择执行路径及挂载检查点。下表给出调整行为时应先看的文件。

| 模块 | 责任 |
| --- | --- |
| [状态](../src/ai/graph/graph-state.ts) 与 [路由](../src/ai/graph/graph-routing.ts) | 定义检查点字段与合并规则。独立判断准备、规划、约束更新、批次完成和核验恢复后的去向。旧检查点缺少 `constraintNext` 时仍按待回答问题、确认状态和计划回退。 |
| [运行环境](../src/ai/graph/graph-runtime.ts) | 每次运行独立维护事件写入顺序和预算。节点返回前等待已排队的事件写完，保留身份复核、取消和调用追踪。节点写回值受 `Partial<State>` 约束。 |
| [规划](../src/ai/graph/planning-nodes.ts) 与 [执行](../src/ai/graph/execution-nodes.ts) | 计划确认和澄清保留可恢复中断。执行节点负责依赖调度、步骤运行和批次收尾，找不到目标步骤时拒绝执行。 |
| [核验与恢复](../src/ai/graph/verification-nodes.ts)、[候选证据](../src/ai/graph/candidate-evidence.ts) 与 [交付](../src/ai/graph/delivery-nodes.ts) | 研究提纲、证据核验和修复按原有策略开关启用。核验与交付复用候选证据筛选逻辑，待澄清问题优先于补查后写稿。 |

两处行数只衡量入口文件的职责拆分。实现与测试分布在新模块中，不能据此推断总代码量、模型费用或响应时间下降。

## 验收

验收基于本地 Windows 环境、隔离 MySQL 实例和受控模型。前后端沿用原 HTTP 路径、SSE 事件名、图节点名和检查点字段。本次 P1 没有新增数据库迁移。若同时从 P0 之前的版本升级，仍需按 [P0 升级说明](../README.md#p0-稳定性改造) 执行迁移。

| 验证项 | 结果 |
| --- | --- |
| 前端 Vitest | 22 个测试文件共 115 项通过。[事件测试](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/agent-turn.test.ts) 覆盖重放、同游标恢复、重规划、引用、反馈与失败清理。[面板交互测试](https://github.com/seren-spark/livedoc/blob/master/src/components/Knowledge/DocumentAgentPanel.test.tsx) 使用 jsdom 和模拟 API，覆盖发送、切换文档、恢复和迟到的继续请求。 |
| 后端常规 Jest | 52 个套件共 590 项通过。分三批执行，首批有一项题集校验子进程超时，保持原超时设置单独复跑该套件，19 项全过，统计未重复计数。[新增路由测试](../tests/graph-routing.spec.ts) 可脱离模型和数据库运行。 |
| MySQL 集成 | 4 个套件共 30 项通过，覆盖工作流、会话约束、写作技能和偏好恢复。使用本机独立测试实例，未连接业务库。 |
| 研究流程对照 | 同一组 15 道题，关闭和开启 `--research-recovery-v2` 各通过 15 项，两侧真实模型请求数均为 0。验证了受控分支，包括两轮补查、无进展停止及三种报告结构。 |
| 编译 | 前后端 TypeScript 类型检查和构建均通过。前端沿用现有 Sass 导入方式，构建仍提示导入语法弃用和部分产物超过 500 kB。 |

### 复验方式

在前端仓库运行 `npx vitest run --maxWorkers=1` 和 `npm run build`。在后端仓库运行 `npm test -- --runTestsByPath tests/graph-routing.spec.ts` 可单独检查路由。完整回归按测试文件分批执行，减少同时占用的内存。

数据库复验需先把 `GRAPH_TEST_DATABASE_URL` 指向允许创建临时库的独立 MySQL 实例。在后端仓库依次运行以下命令。

```powershell
node scripts/run-graph-mysql-tests.mjs
node --loader ts-node/esm/transpile-only scripts/evaluate-agent-business.ts --research
node --loader ts-node/esm/transpile-only scripts/evaluate-agent-business.ts --research --research-recovery-v2
```

本轮未做真实模型质量对比、生产流量压测或真实浏览器的视觉回归。自动化结果只覆盖上述环境与用例。
