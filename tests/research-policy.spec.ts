import { emptyUsage } from '../src/ai/agent-runtime.types.js';
import type { AgentSpan } from '../src/ai/agent-execution.js';
import type { ResearchReview } from '../src/ai/research-writing.js';
import { recoveryPolicy, researchAllowance, researchCosts, supplementGain } from '../src/ai/research-policy.js';
import { verifiedDependencies, claimImpact, preservesClaims, type ReportTarget } from '../src/ai/research-report-tracking.js';
import { repairBlock, replaceParagraph } from '../src/ai/research-writing.service.js';
import type { VerificationClaim, VerificationReport } from '../src/ai/evidence-verification.service.js';

const limits = { agentMaxTotalTokens: 120000, agentFinalizationTokens: 8192, agentMaxOutputTokens: 4000, agentMaxModelRequests: 30 };
test('reserves writing and audit costs and splits the search budget across parallel work', () => {
  const usage = emptyUsage();
  expect(researchAllowance(usage, limits, 0, 1, false).searches).toBe(3);
  expect(researchAllowance(usage, limits, 4, 1, false).reserve).toBe(36000);
  usage.reserved_tokens = 87000;
  expect(researchAllowance(usage, limits, 0, 2, false).searches).toBe(1);
  expect(researchAllowance(usage, limits, 4, 1, false)).toMatchObject({ searches: 0, reserve: 8192, reason: 'budget' });
  expect(researchAllowance(usage, limits, 0, 1, true)).toMatchObject({ searches: 0, reserve: 8192, reason: 'user_stop' });
});
test('node costs include failed calls and distinguish unreported usage', () => {
  const defaults = { parent_span_id: 'run', name: 'model', status: 'success' as const, attributes: {}, started_at: new Date().toISOString() };
  const traces: AgentSpan[] = [
    { ...defaults, kind: 'worker', name: 'execute_step', span_id: 'node' },
    { ...defaults, kind: 'worker', name: 'reader', span_id: 'task', parent_span_id: 'node' },
    { ...defaults, kind: 'model', span_id: 'first', parent_span_id: 'task', status: 'error', attributes: {}, duration_ms: 120 },
    { ...defaults, kind: 'model', span_id: 'second', parent_span_id: 'node', attributes: { prompt_tokens: 10, completion_tokens: 5 }, duration_ms: 80 },
  ];
  expect(researchCosts(traces)).toEqual([{ node: 'execute_step', requests: 2, ms: 200, tokens: 15, unknown: 1, failures: 1 }]);
});
test('do not retry authorization failures or reset budgets', () => {
  expect(recoveryPolicy('ACCESS_DENIED', true).retryable).toBe(false);
  expect(recoveryPolicy('AGENT_BUDGET_EXCEEDED', true).strategy).toBe('reduce_scope');
  expect(recoveryPolicy('UPSTREAM_NETWORK', true).strategy).toBe('retry_step');
});
test('counts resolved questions independently from new gaps', () => {
  const review = (candidate_version: number, covered: string) => ({ candidate_version,
    items: ['a','b'].map(question_id => ({ question_id, status: question_id === covered ? 'covered' : 'missing' })) } as ResearchReview);
  expect(supplementGain(review(1, 'a'), review(2, 'b'))).toEqual({ previous_gaps: 1, resolved: ['b'], remaining: ['a'] });
});
test('map only exact verified statements, isolate changes and retain the unrelated statement', () => {
  const text = '回滚48小时[a]。负责人陈青[b]。';
  const split = text.indexOf('负责人');
  const claims = [0, split].map((start, index) => ({ location: { field: 'markdown', start, end: index ? text.length : split },
    text: text.slice(start, index ? text.length : split), id: String(index), status: 'supported', citation_ids: [index ? 'b' : 'a'] })) as VerificationClaim[];
  const refs = ['a', 'b'].map(id => ({ id, title: id, kind: 'document' as const, doc_id: id, version: 1 }));
  expect(verifiedDependencies('改' + text, claims, refs)).toEqual([]);
  const target = { claims: verifiedDependencies(text, claims, refs), sources: refs.map(r => ({ id: r.id, version: r.version })) } as ReportTarget;
  const scope = claimImpact(target, new Map([['a', 2], ['b', 1]]));
  expect(scope.affected.map(c => c.text)).toEqual(['回滚48小时。']);
  expect(preservesClaims('回滚24小时。负责人陈青。', scope.preserved)).toBe(true);
  expect(preservesClaims('回滚24小时。负责人张三。', scope.preserved)).toBe(false);
  expect(preservesClaims('回滚24小时。并非负责人陈青。', scope.preserved)).toBe(false);
  expect(preservesClaims('负责人陈青。负责人陈青。', scope.preserved)).toBe(false);
  expect(preservesClaims('负责人陈青。', scope.preserved, scope.preserved)).toBe(true);
  expect(preservesClaims('负责人陈青。', scope.preserved, [{ ...scope.preserved[0]!, sourceIds: ['a'] }])).toBe(false);
});
test('protects both ends of claims and rejects changes to Markdown block structure', () => {
  const claims = [{ id: 'c', text: '回滚窗口为48小时', sourceIds: ['a'] }];
  expect(preservesClaims('回滚窗口为48小时的说法已撤销。', claims, claims)).toBe(false);
  expect(preservesClaims('回滚窗口为48小时。', claims, claims)).toBe(true);
  const tail = '\n\n## 限制\n\n|a|b|\n|---|---|\n|1|2|\n\n~~~js\ncode\n~~~';
  const block = { start: 0, end: 2 };
  for (const bad of ['~~~text', '```', '---', '- list', '# title', '> quote', '[a]: /docs'])
    expect(() => replaceParagraph('错误' + tail, block, bad)).toThrow();
  expect(replaceParagraph('错误' + tail, block, '已**更正**')).toBe('已**更正**' + tail);
});
test('select one faulty paragraph, never guess across two blocks', () => {
  const text = '原结论。\n\n问题结论。';
  const failed = (start: number) => ({ status: 'unsupported', location: { field: 'markdown', start, end: start + 2 } });
  const report = { claims: [failed(6)] } as VerificationReport;
  expect(repairBlock(text, report)?.text).toBe('问题结论。');
  expect(repairBlock(text, { claims: [failed(0), failed(6)] } as VerificationReport)).toBeUndefined();
});
