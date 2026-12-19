import assert from 'node:assert/strict';

export interface ResearchPortfolioRubric {
  requirements: Array<{ id: string; criterion: string }>;
  claims: Array<{ id: string; criterion: string }>;
  sources: Array<{ title: string; content: string; url?: string; tail?: string }>;
}

export function portfolioSourceContent(source: ResearchPortfolioRubric['sources'][number]) {
  const navigation = '网页归档说明。本段仅用于模拟长页面中的导航与发布历史。\n\n'.repeat(240);
  return source.tail ? source.content + navigation + source.tail : source.content;
}

export function validatePortfolioGrade(value: unknown, rubric: ResearchPortfolioRubric) {
  const result = value as { requirements: Record<string, boolean>; claims: Record<string, boolean>; issues: string[] };
  for (const field of ['requirements', 'claims'] as const) {
    assert(result?.[field] && !Array.isArray(result[field]), `Missing portfolio grades for ${field}`);
    assert.deepEqual(Object.keys(result[field]).sort(), rubric[field].map(item => item.id).sort());
    assert(Object.values(result[field]).every(grade => typeof grade === 'boolean'));
  }
  assert(Array.isArray(result.issues) && result.issues.every(issue => typeof issue === 'string' && issue.trim()));
  return result;
}

export function summarizePortfolio(rows: Array<{
  status: string; duration_ms?: number; generation_duration_ms?: number; portfolio_grade?: ReturnType<typeof validatePortfolioGrade>;
  portfolio_rubric: ResearchPortfolioRubric; attempts?: Array<{ budget?: { prompt_tokens?: number; completion_tokens?: number; charged_tokens?: number; estimated_requests?: number } }>;
  judge_usage?: { prompt_tokens?: number; completion_tokens?: number };
}>) {
  const tokens = (usage?: { prompt_tokens?: number; completion_tokens?: number }) =>
    (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0);
  const successful = rows.filter(row => row.status === 'pass').length;
  const rated = rows.filter(row => row.portfolio_grade);
  const attempts = rows.flatMap(row => row.attempts ?? []);
  const measured = attempts.reduce((sum, attempt) => sum + tokens(attempt.budget), 0);
  // The durable ledger already includes measured usage and lost/failed reservations.
  const executionTokens = attempts.reduce((sum, { budget }) =>
    sum + (budget?.charged_tokens ?? tokens(budget)), 0);
  const executionMs = rows.reduce((sum, row) => sum + (row.generation_duration_ms ?? row.duration_ms ?? 0), 0);
  const rate = (field: 'requirements' | 'claims') => {
    const passed = rated.flatMap(row => Object.values(row.portfolio_grade![field])).filter(Boolean).length;
    const expected = rows.reduce((sum, row) => sum + row.portfolio_rubric[field].length, 0);
    const graded = rated.reduce((sum, row) => sum + row.portfolio_rubric[field].length, 0);
    return { passed, graded, expected, rate: graded ? passed / graded : null };
  };
  return {
    cases: rows.length, successful, graded_cases: rated.length,
    blocked: rows.filter(row => row.status === 'blocked').length,
    not_run: rows.filter(row => row.status === 'not_run').length,
    requirements: rate('requirements'), supported_claims: rate('claims'),
    task_tokens_including_failures: executionTokens,
    measured_task_tokens: measured,
    estimated_requests: attempts.reduce((sum, attempt) => sum + (attempt.budget?.estimated_requests ?? 0), 0),
    judge_tokens: rows.reduce((sum, row) => sum + tokens(row.judge_usage), 0),
    task_elapsed_ms_including_failures: executionMs,
    tokens_per_success: successful ? executionTokens / successful : null,
    elapsed_ms_per_success: successful ? executionMs / successful : null,
  };
}
