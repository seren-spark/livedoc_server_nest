import { checkComparison, comparisonAxes, resolveCellState } from '../src/ai/research-comparison.js';
import type { WorkerOutput } from '../src/ai/agent-runtime.types.js';
import { stopResearchSupplement, type ResearchReview } from '../src/ai/research-writing.js';

const review: ResearchReview = { candidate_version: 1, items: [], recovery: { action: 'none', instruction: '' },
  completeness: 'complete', deliverable: true };
function check(markdown: string, coverage = review) {
  return checkComparison({ options: '甲、乙', dimensions: '性能，成本' }, {
    result: { kind: 'document', markdown, citation_ids: ['a', 'b'] },
    citations: [{ id: 'a', title: 'A', kind: 'document' }, { id: 'b', title: 'B', kind: 'document' }],
    evidence: [['a', '原文'], ['b', '另一条']],
  } as WorkerOutput, coverage);
}
test('reject ambiguous labels and distinguish negated conflicts', () => {
  expect(comparisonAxes({ options: 'A、a', dimensions: '成本' }).ambiguous).toBe(true);
  expect(comparisonAxes({ options: '甲、乙', dimensions: '**延迟**、延 迟' }).ambiguous).toBe(true);
  for (const text of ['无冲突，10ms', '不存在分歧', '未发现冲突', '已消除冲突'])
    expect(resolveCellState(text, 1)).toBe('cited');
  expect(resolveCellState('无冲突，但成本有分歧', 1)).toBe('uncited');
});
const table = '|维度|甲|乙|\n|---|---|---|\n|性能|快[a]|口径冲突[a][b]|\n';
test('reports an explicit gap, but requires missing and unsupported cells to be repaired', () => {
  expect(check(table + '|成本|资料不足|低[a]|')).toMatchObject({ deliverable: true, completeness: 'partial' });
  expect(check(table + '|成本|低[a]|低[b]|\n|成本|高[a]|高[b]|')).toMatchObject({ deliverable: false });
  expect(check(table)).toMatchObject({ deliverable: false, recovery: { action: 'repair' } });
  expect(check(table + '|成本|低[unknown]|高[a]|')).toMatchObject({ deliverable: false });
  expect(check(table + '|成本|冲突[a]|高[b]|')).toMatchObject({ deliverable: false });
  expect(check('~~~\n' + table + '|成本|低[a]|高[b]|\n~~~')).toMatchObject({ deliverable: false });
});
test('keeps a targeted search, but never delivers a missing row when the search is denied', () => {
  const pending = check(table, { ...review, deliverable: false, recovery: {
    action: 'research', instruction: '核对成本', question_ids: ['q2'],
  } });
  expect(pending.recovery).toMatchObject({ action: 'research', question_ids: ['q2'] });
  expect(stopResearchSupplement(pending)).toMatchObject({ deliverable: false, recovery: { action: 'repair' } });
  const repair = check(table, { ...review, deliverable: false, recovery: { action: 'repair', instruction: '补充上线条件' } });
  expect(repair.recovery.instruction).toContain('补充上线条件');
  expect(repair.recovery.instruction).toContain('甲 / 成本');
});

test('supports transposed evidence tables', () => {
  expect(check('方案|性能|成本\n---|---|---\n甲|快[a]|低[b]\n乙|慢[a]|高[b]'))
    .toMatchObject({ deliverable: true, completeness: 'complete' });
});
