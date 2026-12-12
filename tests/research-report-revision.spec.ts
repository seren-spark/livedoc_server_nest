import { describe, expect, test } from '@jest/globals';
import { applyReportGap, locateReportGap, reportGaps, type ReportGap } from '../src/ai/research-report-revision.js';
import type { ResearchBrief, ResearchReview } from '../src/ai/research-writing.js';

const gap: ReportGap = { id: 'q', sectionId: 's', section: '案例', question: '有没有案例', reason: '资料缺失', anchor: '资料未记录。 [1]' };
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (content: string, nodes: unknown[]) => ({ content, editor_content: { type: 'doc', content: nodes } });
const citations = [{ id: 'new', doc_id: 'source', kind: 'document' as const, title: '新增资料', version: 2 }];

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
