import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const output = resolve(option('--out') ?? `evals/results/research-portfolio-${Date.now()}`);
mkdirSync(resolve(output, '..'), { recursive: true });
mkdirSync(output);
const cases = option('--case');
const models = ['--model', '--classifier-model', '--plan-model', '--critic-model']
  .flatMap(name => option(name) ? [name, option(name)] : []);
const counter = option('--counter') ?? resolve(output, 'model-counter.json');
if (!option('--counter')) writeFileSync(counter, '{"requests":0}', { flag: 'wx' });
// Preserve the shared safety ceiling even when resuming with an existing counter.
const used = JSON.parse(readFileSync(counter, 'utf8')).requests;
assert(Number.isSafeInteger(used) && used >= 0 && used <= 98, 'Insufficient paired request budget');
const laneLimit = Math.floor((100 - used) / 2);
const run = (lane, treatment) => {
  const directory = resolve(output, lane);
  const child = spawnSync(process.execPath, ['--max-old-space-size=768', '--loader', 'ts-node/esm/transpile-only',
    'scripts/evaluate-agent-business.ts', '--research', '--portfolio', '--real', '--counter', counter,
    '--out', directory, '--lane-limit', String(laneLimit), ...(cases ? ['--case', cases] : []), ...models, ...treatment], { stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) process.exitCode = 1;
  return JSON.parse(readFileSync(resolve(directory, 'report.json'), 'utf8'));
};
const baseline = run('standard', ['--research-baseline']);
const candidate = run('research', args.includes('--research-recovery-v2') ? ['--research-recovery-v2'] : []);
for (const lane of [baseline, candidate]) {
  assert.equal(lane.request_limit, laneLimit, 'Worker did not use its paired budget');
  assert(lane.run_model_requests <= laneLimit, 'Paired request allocation exceeded');
}
for (const field of ['dataset_hash', 'rubric_version', 'implementation_hash', 'request_limit'])
  assert.equal(baseline[field], candidate[field], `Comparison differs in ${field}`);
assert.deepEqual(baseline.metadata?.models, candidate.metadata?.models, 'Model configuration differs');
assert.deepEqual(baseline.rows.map(row => row.case_id), candidate.rows.map(row => row.case_id), 'Case selection differs');
const report = {
  mode: 'real-model', recovery_v2: args.includes('--research-recovery-v2'), lane_limit: laneLimit, global_limit: 100, initial_requests: used, dataset_hash: candidate.dataset_hash, rubric_version: candidate.rubric_version,
  models: candidate.metadata?.models ?? null, human_review: 'pending',
  baseline: baseline.metrics.portfolio, research: candidate.metrics.portfolio,
  cases: candidate.rows.map((row, index) => ({
    id: row.case_id, baseline: baseline.rows[index].status, research: row.status,
    baseline_error: baseline.rows[index].error, research_error: row.error,
  })),
};
writeFileSync(resolve(output, 'comparison.json'), JSON.stringify(report, null, 2));
const count = value => value.graded ? `${value.passed}/${value.graded}（共 ${value.expected} 项）` : `待评分（共 ${value.expected} 项）`;
const metric = value => value == null ? '—' : value.toFixed(1);
const summary = value => `${value.successful}/${value.cases} | ${count(value.requirements)} | ${count(value.supported_claims)} | ${metric(value.tokens_per_success)} | ${metric(value.elapsed_ms_per_success)} | ${value.blocked}/${value.not_run}`;
writeFileSync(resolve(output, 'comparison.md'), [
  '# LiveDoc 写作同题对照', '',
  `账本中按预留量估算的请求数为普通写作 ${report.baseline.estimated_requests} 次、研究写作 ${report.research.estimated_requests} 次。`, '',
  '| 路径 | 成功任务 | 必答项覆盖 | 原文支持 | 每成功任务 Token | 每成功任务毫秒 | 阻塞/未运行 |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  `| 普通写作 | ${summary(report.baseline)} |`, `| 研究写作 | ${summary(report.research)} |`, '',
  `每组独立上限 ${laneLimit} 次请求（含裁判），本次及历史合计最多 100 次。两组未用额度不互借。`, '',
  '每成功任务成本使用整组执行开销，包含失败调用。未回传用量的调用按账本预留量估算。裁判 Token 单列在 JSON 报告中。人工复核表分别保存在两个运行目录。', '',
].join('\n'));
console.log(resolve(output, 'comparison.md'));
if (baseline.summary.blocked || candidate.summary.blocked || baseline.summary.not_run || candidate.summary.not_run)
  process.exitCode = 1;
