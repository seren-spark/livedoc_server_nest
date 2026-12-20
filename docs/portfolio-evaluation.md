# LiveDoc 写作对照与失败回归

## 改造前

研究评测和普通写作基线共用运行器，但研究侧额外收到字数参数。已有判分记录整题是否通过，无法直接看出同一题中有多少必答项漏写、多少关键结论有原文支持。失败记录与日常回归使用不同入口。

## 改造后

`npm run eval:research-portfolio -- --out evals/results/portfolio-run` 顺序运行普通写作与研究写作。两轮使用相同的四个冻结用例、研究问题、交付长度、资料和模型配置。启动时读取已有总计数，剩余额度向下取整均分，初始为每组 50 次，包含裁判。先执行的一组无法消耗另一组额度，未花完的额度不转让。每次真实调用前同时校验本组上限和 100 次累计保护上限，重启工作进程保留计数。两组只在组级均分，单题沿用相同的图任务上限。传入 `--research-recovery-v2` 可选择定向补查版本。资料缺失、来源冲突、长网页后段证据、必答项遗漏各有一个用例。第三个用例从确定性离线网页提供原文，通过正式网页工具进入执行链，无需请求公网搜索服务。普通写作使用工具的摘要窗口，研究写作可以从相同的完整快照选择摘录。

运行目录包含 `comparison.md`、逐题结果和两份 `human-review.json`。必答项覆盖与关键结论有据按评分条目统计，报告同时列出已评分和计划评分条目。每成功任务的 Token 与耗时包含两组各自失败任务的执行成本，模型裁判 Token 单列。执行成本优先使用任务账本的 charged_tokens，单列实测 Token 和估算请求数，避免失败请求漏计。真实模型依赖 `LLM_API_KEY` 与 `LLM_MODEL`，也可使用现有模型配置。MySQL 使用独立测试库。GitHub Actions 的真实对照工作流可手动触发，定时执行需显式设置仓库变量 `PORTFOLIO_SCHEDULE_ENABLED=true`，并配置专用的模型与凭证。

从本地评测报告生成脱敏候选条目时，脚本只复制允许的案例标识、题集哈希和失败状态。也可以读取 `GET /ai/agent/:id` 保存的运行记录，抽取错答反馈、编辑冲突数和执行失败信号。复核人将最小材料、预期行为和失败类别写入现有题集，再登记到 `evals/agent-regressions.json`。日志原文、用户对话、资料正文和凭证留在原系统。

```sh
npm run validate:research-portfolio
npm run eval:agent-regressions -- --validate-only
npm run eval:agent-regressions -- --failure-report /path/to/report.json --case case-id --category unsupported_citation
npm run eval:agent-regressions -- --run-record /path/to/run.json --category wrong_selection
npm run eval:agent-regressions
```

受控回归在 CI 执行。配置仓库密钥 `PORTFOLIO_LLM_API_KEY` 与变量 `PORTFOLIO_LLM_MODEL` 后，独立工作流可以手动触发，也会每周跑真实模型对照。工作流保留报告和人工复核表。

执行编排保留在 `scripts/evaluate-agent-business.ts`，判分、基线检查与报告生成集中在 `scripts/agent-business-report.ts`，该文件已纳入评测实现哈希。固定回归可本地复跑，模型对照仍需独立配置。

## 验收

- 本地计数器测试覆盖已有计数、独立配额、总额耗尽及无效计数。调整后的预算未执行真实供应商对照。
- 四个留出用例通过题集校验。登记的四类失败均绑定可执行的受控样本。
- 2026-12-18 在独立 MySQL 测试库重跑 `eval:agent-regressions`，4/4 通过。局部编辑、会话约束修订与重启恢复各通过一项。持续存在无依据结论的研究任务通过阻止交付验收。
- 历史受控复现记录见[业务验收](./agent-business-evaluation.md#2026-11-09-验证记录)。暂停恢复脚本曾在计划确认阶段发出暂停，受到运行状态拦截。修复把触发点调整到实际执行阶段，复验核对了成功步骤复用。当前回归沿用 `recovery-restart` 检查这条路径。
- 本机没有配置真实模型凭证。配对报告记录阻塞及未运行状态，覆盖率、证据支持率和成本留待真实运行与人工复核填写。
