import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type QualityReport, createAgentBlindReview, summarizeAgentQuality, validateAgentGrade } from './agent-quality.js';
import { summarizePortfolio, validatePortfolioGrade, type ResearchPortfolioRubric } from './research-portfolio.js';

export function gradeBusinessCase(grade: unknown, rubric?: ResearchPortfolioRubric) {
  if (!rubric) return { model_grade: validateAgentGrade(grade) };
  const checked = validatePortfolioGrade(grade, rubric);
  const completeness = Object.values(checked.requirements).every(Boolean);
  const evidence = Object.values(checked.claims).every(Boolean);
  const valid = completeness && evidence && !checked.issues.length;
  return {
    portfolio_grade: checked,
    model_grade: {
      passed: valid,
      criteria: { correctness: evidence, completeness, evidence_support: evidence, constraints: !checked.issues.length },
      issues: checked.issues.length ? checked.issues : valid ? [] : ['至少一项必答要求或证据检查失败'],
    },
  };
}

interface ReportOptions {
  out: string;
  baselinePath?: string;
  portfolio: boolean;
  research: boolean;
  enhancements: boolean;
  real: boolean;
}

// The runner supplies heterogeneous scenario-specific fields in addition to these common fields.
export function writeBusinessReport(report: QualityReport & {
  summary: { pass: number };
  model_requests: number;
  comparison?: unknown;
  comparison_error?: string;
  metrics?: unknown;
  quality?: ReturnType<typeof summarizeAgentQuality>;
}, options: ReportOptions) {
  const { out, baselinePath, portfolio, research, enhancements, real } = options;
  const { rows } = report;
  if (baselinePath) {
    try {
      const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
      assert.equal(baseline.dataset_hash, report.dataset_hash, 'Baseline uses a different dataset');
      assert.equal(baseline.mode, report.mode, 'Baseline uses a different execution mode');
      assert.equal(baseline.suite ?? 'business', report.suite, 'Baseline uses a different suite');
      assert.equal(baseline.rubric_version, report.rubric_version, 'Baseline uses a different grading rubric');
      report.comparison = rows.map((row) => ({ case_id: row.case_id,
        before: baseline.rows.find((old: any) => old.case_id === row.case_id)?.status ?? 'not_run', after: row.status }));
    } catch (error) { report.comparison_error = String(error); process.exitCode = 1; }
  }
  const attempts = rows.flatMap((row) => row.attempts ?? []);
  const times = rows.filter((row) => Number.isFinite(row.duration_ms)).map((row) => row.duration_ms).sort((a, b) => a - b);
  const taskTokens = attempts.reduce((sum, attempt) => sum + (attempt.budget?.prompt_tokens ?? 0) + (attempt.budget?.completion_tokens ?? 0), 0);
  const judgeTokens = rows.reduce((sum, row) => sum + (row.judge_usage?.prompt_tokens ?? 0) + (row.judge_usage?.completion_tokens ?? 0), 0);
  const tokens = taskTokens + judgeTokens;
  const groupRate = (group: string) => {
    const subset = rows.filter((row) => row.group === group);
    return subset.length ? subset.filter((row) => row.status === 'pass').length / subset.length : null;
  };
  report.metrics = {
    ...(portfolio ? { portfolio: summarizePortfolio(rows as Parameters<typeof summarizePortfolio>[0]) } : {}),
    ...(research ? { research: {
      coverage_rate: (() => { const items = rows.flatMap(row => row.research?.coverage?.items ?? []); return items.length ? items.filter(i => i.status === 'covered').length / items.length : null; })(),
      declared_gap_count: rows.flatMap(row => row.research?.coverage?.items ?? []).filter(i => i.gap_declared).length,
      unhandled_requirement_count: rows.flatMap(row => row.research?.coverage?.items ?? []).filter(i => i.status !== 'covered' && !i.gap_declared).length,
      fact_verified_tasks: rows.filter(row => row.attempts?.at(-1)?.verification?.passed).length,
    } } : {}),
    task_success_rate: rows.filter((row) => row.status === 'pass').length / rows.length,
    tokens_including_failures: tokens,
    task_tokens: taskTokens, judge_tokens: judgeTokens,
    charged_tokens_including_estimates: attempts.reduce((sum, attempt) => sum + (attempt.budget?.charged_tokens ?? 0), 0),
    estimated_requests: attempts.reduce((sum, attempt) => sum + (attempt.budget?.estimated_requests ?? 0), 0),
    constraint_task_success_rate: enhancements ? null : groupRate('memory'),
    writing_preference_task_success_rate: enhancements ? groupRate('memory') : null,
    skill_task_success_rate: enhancements ? groupRate('skills') : null,
    long_context_task_success_rate: enhancements ? groupRate('context') : null,
    cited_answer_task_success_rate: groupRate('knowledge'),
    recovery_task_success_rate: groupRate('recovery'),
    tokens_per_successful_task: report.summary.pass ? tokens / report.summary.pass : null,
    p95_task_ms: times.length ? times[Math.ceil(times.length * 0.95) - 1] : null,
    by_group: Object.fromEntries([...new Set(rows.map((row) => row.group))].map((group) => {
      const subset = rows.filter((row) => row.group === group);
      return [group, { total: subset.length, passed: subset.filter((row) => row.status === 'pass').length }];
    })),
  };
  report.quality = summarizeAgentQuality(report);
  writeFileSync(resolve(out, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(resolve(out, 'human-review.json'), JSON.stringify(real ? createAgentBlindReview(report) : [], null, 2));
  console.log(JSON.stringify({ report: resolve(out, 'report.json'), summary: report.summary, model_requests: report.model_requests }));
  if (rows.some((row) => row.status !== 'pass')) process.exitCode = 1;
}
