import { describe, expect, test } from '@jest/globals';
import { applyReportGap, locateReportGap, reportGaps, type ReportGap } from '../src/ai/research-report-revision.js';
import type { ResearchBrief, ResearchReview } from '../src/ai/research-writing.js';
import { adoptedTarget, originalTargets, paragraphHash } from '../src/ai/research-report-tracking.js';

const gap: ReportGap = { id: 'q', sectionId: 's', section: '案例', question: '有没有案例', reason: '资料缺失', anchor: '资料未记录。 [1]' };
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (content: string, nodes: unknown[]) => ({ content, editor_content: { type: 'doc', content: nodes } });
const citations = [{ id: 'new', doc_id: 'source', kind: 'document' as const, title: '新增资料', version: 2 }];

describe('report dependencies', () => {
  const brief: ResearchBrief = { goal: '调研', audience: '', deliverable: '报告', constraints: [], unknowns: [], preferred_sources: [],
    questions: [{ id: 'q', text: gap.question, section_ids: ['s'] }], sections: [{ id: 's', title: '案例', question_ids: ['q'] }] };
  const item = { question_id: 'q', status: 'covered' as const, locations: [{ field: 'markdown' as const, start: 7, end: 200 }],
    citation_ids: ['new', 'web'], reason: '完整', gap_declared: false };
  const review: ResearchReview = { candidate_version: 0, deliverable: true, completeness: 'complete',
    recovery: { action: 'none', instruction: '' }, items: [item] };
  const refs = [{ id: 'web', title: '外部网页', kind: 'web' as const }, ...citations];

  test('uses the inline document for each paragraph and flags mixed evidence without retaining the raw source', () => {
    const markdown = '## 案例\n\n窗口为48小时。 [new]\n\n另一段。 [web] [new]\n\n网页。 [web]';
    const targets = originalTargets('report', markdown, brief, review, refs);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({ gap: { anchor: '窗口为48小时。 [2]', heading: '案例' }, original: '窗口为48小时。',
      sources: [{ id: 'source', version: 2 }], manualOnly: false });
    expect(targets[1]?.manualOnly).toBe(true);
    expect(originalTargets('source', markdown, brief, review, refs)).toEqual([]);
    expect(originalTargets('report', markdown, brief, { ...review, items: [item, { ...item, question_id: 'shared' }] }, refs)
      .every(t => t.manualOnly)).toBe(true);
  });

  test('detects link edits even if both editor and Markdown still have the same visible text', () => {
    const link = (url: string) => doc('资料未记录。 [1]', [
      { type: 'paragraph', content: [{ type: 'text', text: gap.anchor, marks: [{ type: 'link', attrs: { href: url } }] }] },
    ]);
    const original = link('a'), edited = link('b');
    expect(paragraphHash(original, locateReportGap(original, gap)!))
      .not.toBe(paragraphHash(edited, locateReportGap(edited, gap)!));
  });

  test('follows the accepted answer and deduplicates multiple excerpts of one document', () => {
    const refs = [...citations, { ...citations[0]!, id: 'another' }];
    const target = adoptedTarget('report', { gap, answer: '回滚演练完成。', citations: refs });
    expect(target?.gap.anchor).toBe('回滚演练完成。 来源 1 来源 2');
    expect(target?.sources).toEqual([{ id: 'source', version: 2 }]);
  });
});

describe('saved report gap anchors', () => {
  test('maps original citation markers to the displayed reference number and excludes shared blocks', () => {
    const markdown = '## 案例\n\n资料未记录。 [old]';
    const brief: ResearchBrief = { goal: '调研', audience: '', deliverable: '报告', constraints: [], unknowns: [], preferred_sources: [],
      questions: [{ id: 'q', text: gap.question, section_ids: ['s'] }], sections: [{ id: 's', title: '案例', question_ids: ['q'] }] };
    const item = { question_id: 'q', status: 'missing' as const, locations: [{ field: 'markdown' as const, start: 7, end: markdown.length }],
      citation_ids: ['old'], reason: '资料缺失', gap_declared: true };
    const review: ResearchReview = { candidate_version: 0, deliverable: true, completeness: 'partial',
      recovery: { action: 'none', instruction: '' }, items: [item] };
    const original = [{ ...citations[0]!, id: 'old' }];
    expect(reportGaps(markdown, brief, review, original)).toEqual([{ ...gap, heading: '案例' }]);
    expect(reportGaps(markdown, brief, { ...review, items: [item, { ...item, status: 'covered', question_id: 'other' }] }, original)[0]?.anchor)
      .toBeUndefined();
  });

  test('preserves other blocks, list items and table cells when applying a single revision', () => {
    const original = doc('## 案例\n\n- 负责人\n- 资料未记录。 [1]\n\n## 备注\n\n人工修改',
      [{ type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('负责人')] }, { type: 'listItem', content: [paragraph(gap.anchor!)] }] },
        paragraph('人工修改')]);
    const table = doc('| 项目 | 案例 |\n| --- | --- |\n| Orion | 资料未记录。 [1] |\n',
      [{ type: 'table', content: [{ type: 'tableRow', content: [
        { type: 'tableCell', content: [paragraph('Orion')] }, { type: 'tableCell', content: [paragraph(gap.anchor!)] },
      ] }] }]);
    const after = '完成数据库回滚。 [来源 1](/editor/draft?mode=knowledge&docId=source)';
    for (const value of [original, table]) {
      const target = locateReportGap(value, gap);
      expect(target).toBeDefined();
      expect(applyReportGap(value, target!, '完成数据库回滚。', citations).content).toBe(value.content.replace(gap.anchor!, after));
    }
  });

  test('does not guess when a manual edit or duplicate makes the gap ambiguous', () => {
    const changed = doc('已人工修改。', [paragraph('已人工修改。')]);
    expect(locateReportGap(changed, gap)).toBeUndefined();
    const duplicate = doc(`${gap.anchor}\n\n${gap.anchor}`, [paragraph(gap.anchor!), paragraph(gap.anchor!)]);
    expect(locateReportGap(duplicate, gap)).toBeUndefined();
  });
});
