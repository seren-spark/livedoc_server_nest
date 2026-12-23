import { describe, expect, jest, test } from '@jest/globals';
import { ResearchWritingService } from '../src/ai/research-writing.service.js';
import { validateBrief, validateResearchNotes, validateResearchReview, emptyResearchProgress, focusResearchBrief, questionsForFailedClaims, researchEvidenceKeys,
  researchSearchStart, researchSearchEnd, sourceExcerpts, stalledResearchQuestions, stopResearchSupplement } from '../src/ai/research-writing.js';
import { RESEARCH_POLICY, V2_POLICY, supportedPolicy } from '../src/ai/graph/graph-policy.js';
import { emptyUsage, type WorkerOutput } from '../src/ai/agent-runtime.types.js';
import { BUILTIN_WRITING_SKILLS } from '../src/ai/writing-skills.service.js';
import { request } from './fixtures/agent-request.js';
import { EvidenceVerificationService, type VerificationReport } from '../src/ai/evidence-verification.service.js';

export const brief = { goal: '解释原理和限制', audience: '开发者', deliverable: '技术文章', constraints: [], unknowns: [], preferred_sources: [],
  questions: [{ id: 'q1', text: '原理', section_ids: ['s1'] }, { id: 'q2', text: '限制', section_ids: ['s2'] }],
  sections: [{ id: 's1', title: '原理', question_ids: ['q1'] }, { id: 's2', title: '限制', question_ids: ['q2'] }] };
const candidate: WorkerOutput = { result: { kind: 'document', document_id: 'candidate', title: '文章', markdown: '原理说明 [e1]\n\n限制缺少资料。 [e1]', citation_ids: ['e1'] },
  citations: [{ id: 'e1', kind: 'text', title: '来源' }], evidence: [['e1', '原理说明，未记录限制']], observations: [{ citation_id: 'e1', content: '原理说明，未记录限制' }],
  read_region_ids: [], selection_read: false, usage: emptyUsage() };
const coverage = () => ({ candidate_version: 0, items: [
  { question_id: 'q1', status: 'covered', locations: [{ field: 'markdown', start: 0, end: 10 }], citation_ids: ['e1'], reason: '回答了原理', gap_declared: false },
  { question_id: 'q2', status: 'missing', locations: [{ field: 'markdown', start: 12, end: 20 }], citation_ids: ['e1'], reason: '已明确说明资料不足', gap_declared: true },
], recovery: { action: 'none', instruction: '' } });

describe('research writing boundaries', () => {
  test.each([
    ['comparison', 'checklist', 'comparison'],
    [undefined, 'checklist', 'checklist'],
    [undefined, 'custom', 'custom'],
    [undefined, 'unknown', 'overview'],
  ])('resolves an explicit report format or infers it in the existing briefing request (%s, %s)', async (selected, inferred, expected) => {
    const inputs: Record<string, string> = selected ? { report_format: selected } : {};
    const skill = { skill: BUILTIN_WRITING_SKILLS[0]!, inputs };
    const plan = { goal: brief.goal, outline: ['用户指定章节'], constraints: [], steps: skill.skill.steps };
    const turn = jest.fn(async (messages: any[], options: any) => {
      expect(messages[0].content).toContain('report_format');
      expect(JSON.parse(messages[1].content)).toMatchObject({ plan, template_instructions: '使用用户指定栏目' });
      expect(JSON.parse(messages[1].content).selected_report_format).toBe(selected);
      expect(options.prompt_version).toBe('research-report-format-1');
      return { role: 'assistant' as const, content: JSON.stringify({ ...brief, report_format: inferred }) };
    });
    await expect(new ResearchWritingService().brief(request('agent'), plan, skill, turn,
      { templateInstructions: '使用用户指定栏目' })).resolves.toMatchObject({ report_format: expected, questions: brief.questions });
    expect(turn).toHaveBeenCalledTimes(1);
  });

  test('repairs only the single faulty paragraph and keeps all unrelated text and title', async () => {
    const input = { ...request('agent'), output_target: 'new_document' as const };
    input.editor_snapshot.selection.text = '';
    const result = await new ResearchWritingService().repair(input, brief, candidate, {
      coverage: { deliverable: true },
      evidence: { claims: [{ status: 'unsupported', location: { field: 'markdown', start: 0, end: 4 } }] },
    }, async messages => {
      const data = JSON.parse(messages[1]!.content!);
      expect(data.candidate.markdown).toBe('原理说明 [e1]');
      return { role: 'assistant', content: JSON.stringify({ ...data.candidate, title: '修改标题', markdown: '修订后的原理 [e1]' }) };
    });
    expect(result).toMatchObject({ title: '文章', markdown: '修订后的原理 [e1]\n\n限制缺少资料。 [e1]' });
  });

  test('retains report guidance through chapter writing, integration, review and repair', async () => {
    const service = new ResearchWritingService();
    const selected = { ...brief, report_format: 'comparison' as const };
    const input = { ...request('agent'), output_target: 'new_document' as const };
    input.editor_snapshot.selection.text = '';
    const turn = jest.fn(async (messages: any[], options: any) => {
      const payload = JSON.parse(messages[1].content);
      expect(messages[0].content).toContain('先说明比较对象');
      expect(payload.brief.report_format).toBe('comparison');
      expect(options.prompt_version).toContain('research-report-format-1');
      const response = payload.purpose === 'research_coverage' ? coverage()
        : payload.purpose === 'research_repair' ? { ...payload.candidate, markdown: '口径与差异 [e1]' }
          : { markdown: '比较口径 [e1]', citation_ids: ['e1'] };
      return { role: 'assistant' as const, content: JSON.stringify(response) };
    });
    const integrated = await service.chapters({ request: input, brief: selected, candidate, turn,
      skill: { skill: BUILTIN_WRITING_SKILLS[0]!, inputs: { length: '4000' } },
      load: async () => null, save: async () => {}, emit: () => {}, signal: new AbortController().signal });
    expect(integrated.result).toMatchObject({ kind: 'document', citation_ids: ['e1'] });
    await expect(service.review(selected, candidate, {}, 0, false, turn)).resolves.toMatchObject({ deliverable: true });
    await expect(service.repair(input, selected, candidate, {}, turn)).resolves.toMatchObject({ kind: 'document', document_id: 'candidate', citation_ids: ['e1'] });
    expect(turn).toHaveBeenCalledTimes(5);
  });
  test('long final drafts verify every paragraph in bounded batches and merge unique claim identities', async () => {
    const markdown = Array.from({ length: 6 }, () => `${'原理、条件与限制保持原意。'.repeat(80)} [e1]`).join('\n\n');
    let calls = 0;
    const result = await new EvidenceVerificationService().verify({ candidate: { kind: 'document', document_id: 'doc', title: '长文', markdown, citation_ids: ['e1'] },
      candidate_version: 2, request: request('agent'), evidence: [['e1', '原理、条件与限制保持原意。']], citations: candidate.citations, batch_chars: 2400 },
      async messages => {
        calls++;
        const input = JSON.parse(messages[1]!.content!);
        expect(input.segments.reduce((total: number, segment: any) => total + segment.text.length, 0)).toBeLessThanOrEqual(2400);
        return { role: 'assistant', content: JSON.stringify({ candidate_version: 2,
          claims: input.segments.map((segment: any, index: number) => ({ id: `claim${index}`, location: segment.location, text: segment.text,
            citation_ids: ['e1'], step_ids: [], status: 'supported', reason: '原文支持' })),
          recovery: { action: 'none', claim_ids: [], step_ids: [], instruction: '' } }) };
      });
    expect(calls).toBeGreaterThan(1); expect(result.passed).toBe(true);
    expect(result.claims).toHaveLength(6); expect(new Set(result.claims.map(c => c.id)).size).toBe(6);
    expect(result.claims.every(c => markdown.slice(c.location.start, c.location.end) === c.text)).toBe(true);
  });
  test('retains standard policy and rejects altered saved policies', () => {
    expect(supportedPolicy(V2_POLICY)).toBe(true); expect(supportedPolicy(RESEARCH_POLICY)).toBe(true);
    expect(supportedPolicy({ ...RESEARCH_POLICY, search_limit: 300 })).toBe(false);
    expect(BUILTIN_WRITING_SKILLS.find(s => s.workflow === 'research_writing')?.steps).toHaveLength(2);
  });
  test('validates both directions of question-to-section mapping', () => {
    expect(validateBrief(brief)).toEqual(brief);
    expect(() => validateBrief({ ...brief, sections: [{ id: 's1', title: '标题', question_ids: ['unknown'] }] })).toThrow();
  });
  test('permits one changed query after empty results, stops after two empty attempts', () => {
    const progress = emptyResearchProgress();
    researchSearchStart(progress, 'search_knowledge_base', { query: '原理', question_id: 'q1', gap_reason: '寻找原理' }, brief);
    researchSearchEnd(progress, [], new Map()); expect(progress.stop_reason).toBeUndefined();
    researchSearchStart(progress, 'search_knowledge_base', { query: '工作机制', question_id: 'q1', gap_reason: '首次无结果换关键词' }, brief);
    researchSearchEnd(progress, [], new Map()); expect(progress.stop_reason).toBe('no_new_evidence');
    expect(() => researchSearchStart(progress, 'search_knowledge_base', { query: '第三次' }, brief)).toThrow();
  });
  test('deduplicates stable evidence despite different tool-call citation IDs and caps searches', () => {
    const progress = emptyResearchProgress();
    for (let index = 0; index < 3; index++) {
      researchSearchStart(progress, 'search_web', { query: `query${index}`, question_id: 'q1', gap_reason: '核实原理' }, brief);
      const id = `call${index}`;
      researchSearchEnd(progress, [{ citation_id: id, content: '同一段原文' }], new Map([[id, { id, kind: 'web', title: '来源', url: 'https://example.com/a' }]]));
    }
    expect(progress.evidence_hashes).toHaveLength(1); expect(progress.searches).toBe(3);
    expect(() => researchSearchStart(progress, 'search_web', { query: 'fourth', question_id: 'q1', gap_reason: '继续' }, brief)).toThrow();
  });
  test('rejects repeated normalized queries and unbound questions', () => {
    const progress = emptyResearchProgress();
    expect(() => researchSearchStart(progress, 'search_web', { query: 'test' }, brief)).toThrow();
    researchSearchStart(progress, 'search_web', { query: ' TEST ', question_id: 'q1', gap_reason: '检索' }, brief);
    expect(() => researchSearchStart(progress, 'search_web', { query: 'test', question_id: 'q1', gap_reason: '重复' }, brief)).toThrow();
    expect(progress.stop_reason).toBe('repeated_query');
  });
  test('finds web evidence after the previous 5000-character cutoff and preserves offsets', () => {
    const text = '背景内容。'.repeat(1700) + 'React concurrency 的限制是不能中断同步代码。';
    const excerpts = sourceExcerpts(text, 'concurrency 限制', 2000);
    expect(excerpts.some(e => e.text.includes('不能中断同步代码'))).toBe(true);
    expect(excerpts.every(e => text.slice(e.start, e.end) === e.text)).toBe(true);
  });
  test('keeps more than six findings in notes, but rejects another worker citation', () => {
    const notes = [{ question_id: 'q1', findings: Array.from({ length: 9 }, (_, i) => ({ statement: `发现${i}`, evidence_ids: ['e1'] })), missing: [], conflicts: [] }];
    expect(validateResearchNotes(notes, brief, ['e1'], candidate.observations)[0]?.findings).toHaveLength(9);
    expect(() => validateResearchNotes(notes, brief, [], candidate.observations)).toThrow();
  });
  test('distinguishes declared evidence gaps from complete coverage and validates candidate version and positions', () => {
    expect(validateResearchReview(coverage(), brief, candidate.result, 0, ['e1'])).toMatchObject({ deliverable: true, completeness: 'partial' });
    const missing = coverage(); missing.items[1]!.gap_declared = false;
    expect(() => validateResearchReview(missing, brief, candidate.result, 0, ['e1'])).toThrow();
    expect(() => validateResearchReview(coverage(), brief, candidate.result, 1, ['e1'])).toThrow();
    const stale = coverage(); stale.items[0]!.locations[0]!.end = 9999;
    expect(() => validateResearchReview(stale, brief, candidate.result, 0, ['e1'])).toThrow();
    const omitted = coverage(); omitted.items.pop();
    expect(() => validateResearchReview(omitted, brief, candidate.result, 0, ['e1'])).toThrow();
  });
  test('only allows targeted recovery to supplement existing incomplete questions', () => {
    const report = { ...coverage(), recovery: { action: 'research', instruction: '补查限制', question_ids: ['q2'] } };
    const validate = (value: unknown, targeted = true) => validateResearchReview(value, brief, candidate.result, 0, ['e1'], targeted);
    expect(validate(report).recovery.question_ids).toEqual(['q2']);
    expect(() => validate(report, false)).toThrow();
    for (const question_ids of [[], ['q1'], ['unknown'], ['q2', 'q2']])
      expect(() => validate({ ...report, recovery: { ...report.recovery, question_ids } })).toThrow();
    expect(stopResearchSupplement(validate(report))).toMatchObject({ deliverable: true, completeness: 'partial', recovery: { action: 'none' } });
    report.items[1]!.gap_declared = false;
    expect(stopResearchSupplement(validate(report))).toMatchObject({ deliverable: false, recovery: { action: 'repair' } });
  });
  test('narrows the supplemental brief and ignores repeated or non-original evidence for the target', () => {
    const focused = focusResearchBrief(brief, ['q2']);
    expect(validateBrief(focused).questions.map(q => q.id)).toEqual(['q2']);
    expect(focused.sections.map(s => s.id)).toEqual(['s2']);
    expect(() => researchSearchStart(emptyResearchProgress(), 'search_knowledge_base',
      { query: '无关', question_id: 'q1', gap_reason: '尝试转题' }, focused)).toThrow();

    const source = { ...candidate.citations[0]!, kind: 'web' as const, url: 'https://example.com/source',
      snapshot_hash: 'snapshot-one', evidence_kind: 'source' as const };
    const first = { ...candidate, citations: [source] };
    const duplicate = { ...candidate, citations: [{ ...source, id: 'e2' }],
      observations: [{ citation_id: 'e2', content: candidate.observations[0]!.content }],
      research_notes: [{ question_id: 'q2', findings: [{ statement: '同一证据', evidence_ids: ['e2'] }], missing: [], conflicts: [] }] };
    const steps = [{ step_id: 'supplement', question_ids: ['q2'], prior_evidence: researchEvidenceKeys(first) }];
    expect(stalledResearchQuestions(steps, { supplement: duplicate })).toEqual(new Set(['q2']));
    const newSource = { ...duplicate, citations: [{ ...duplicate.citations[0]!, snapshot_hash: 'snapshot-two' }] };
    expect(stalledResearchQuestions(steps, { supplement: newSource })).toEqual(new Set());
    const summary = { ...newSource, citations: [{ ...newSource.citations[0]!, evidence_kind: 'search_summary' as const }] };
    expect(stalledResearchQuestions(steps, { supplement: summary })).toEqual(new Set(['q2']));
  });
  test('passes the preceding review and executed action into the new coverage prompt', async () => {
    const next = { ...coverage(), candidate_version: 1 };
    const previous = validateResearchReview(coverage(), brief, candidate.result, 0, ['e1']);
    const turn = jest.fn<any>(async (messages: any[], options: any) => {
      expect(options.prompt_version).toBe('research-writing-2');
      expect(JSON.parse(messages[1].content)).toMatchObject({ eligible_question_ids: ['q2'],
        previous_review: { candidate_version: 0, action_taken: 'repair', items: [{ question_id: 'q2' }] } });
      return { role: 'assistant', content: JSON.stringify(next) };
    });
    await expect(new ResearchWritingService().review(brief, candidate, {}, 1, true, turn,
      { eligibleQuestionIds: ['q2'], previous, actionTaken: 'repair' })).resolves.toMatchObject({ candidate_version: 1, deliverable: true });
  });
  test('only supplements verification failures that map to a known question location', () => {
    const review = validateResearchReview(coverage(), brief, candidate.result, 0, ['e1']);
    const report: VerificationReport = { candidate_version: 0, passed: false,
      claims: [{ id: 'claim', location: { field: 'markdown', start: 12, end: 18 }, text: '无法核实', citation_ids: ['e1'],
        step_ids: [], status: 'unsupported', reason: '缺少原文' }],
      recovery: { action: 'research', claim_ids: ['claim'], step_ids: [], instruction: '核实限制' } };
    expect(questionsForFailedClaims(report, review)).toEqual(['q2']);
    report.claims[0]!.location = { field: 'edit', edit_id: 'another', start: 12, end: 18 };
    expect(questionsForFailedClaims(report, review)).toEqual([]);
  });
  test('coverage service propagates technical failures and repairs preserve targets', async () => {
    const service = new ResearchWritingService();
    await expect(service.review(brief, candidate, {}, 0, true, async () => { throw new Error('offline'); })).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' });
    await expect(service.repair(request('agent'), brief, candidate, {}, async () => ({ role: 'assistant', content: JSON.stringify({ ...candidate.result, document_id: 'other' }) })))
      .rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' });
  });
  test('restores completed chapters without regenerating them, then integrates and validates citations', async () => {
    const longBrief = { ...brief, sections: [...brief.sections, { id: 's3', title: '应用', question_ids: ['q1'] }, { id: 's4', title: '注意', question_ids: ['q2'] }] };
    const artifacts = new Map<string, any>();
    const turn = jest.fn<any>(async (messages: any[]) => {
      const payload = JSON.parse(messages[1].content);
      return { role: 'assistant', content: JSON.stringify({ markdown: payload.purpose === 'research_integrate' ? '原理说明 [e1]' : `## ${payload.section.title}\n\n原理说明 [e1]`, citation_ids: ['e1'] }) };
    });
    const input = { request: { ...request('agent'), output_target: 'new_document' as const, editor_snapshot: { ...request('agent').editor_snapshot,
      selection: { ...request('agent').editor_snapshot.selection, text: '' } } },
      skill: { skill: BUILTIN_WRITING_SKILLS[0]!, inputs: {} }, brief: longBrief, candidate, turn,
      load: async (key: string) => artifacts.get(key), save: async (key: string, value: unknown) => { artifacts.set(key, value); }, emit: () => {}, signal: new AbortController().signal };
    await new ResearchWritingService().chapters(input); expect(turn).toHaveBeenCalledTimes(5);
    await new ResearchWritingService().chapters(input); expect(turn).toHaveBeenCalledTimes(6);
    const notes = [{ question_id: 'q1', findings: [], missing: ['限制待核实'], conflicts: [] }];
    const updated = { ...input, candidate: { ...candidate, research_notes: notes } };
    await new ResearchWritingService().chapters(updated);
    const beforeChange = turn.mock.calls.length;
    notes[0]!.missing = ['需要核对跨区延迟'];
    await new ResearchWritingService().chapters(updated);
    // Only s1 and s3 use q1. Other chapters hit the cache, integration always runs.
    expect(turn.mock.calls.slice(beforeChange).map(([messages]) => JSON.parse((messages as { content: string }[])[1]!.content).section?.id))
      .toEqual(['s1', 's3', undefined]);
    await expect(new ResearchWritingService().chapters({ ...updated,
      candidate: { ...updated.candidate, citations: [] } })).rejects.toThrow('缓存章节引用未交付的证据');
  });
  test('chapter integration for current-document writing preserves the original edit targets', async () => {
    const draft: WorkerOutput = { ...candidate, result: { kind: 'edits', edits: [{ id: 'edit', operation: 'replace',
      target: { kind: 'block_range', first_region_id: 'b0' }, content_markdown: '旧候选', explanation: '改写', citation_ids: ['e1'] }] } };
    const input = { request: { ...request('agent'), editor_snapshot: { ...request('agent').editor_snapshot,
      selection: { ...request('agent').editor_snapshot.selection, text: '' } } }, skill: { skill: BUILTIN_WRITING_SKILLS[0]!, inputs: { length: '4000' } },
      brief, candidate: draft, load: async () => null, save: async () => {}, emit: () => {}, signal: new AbortController().signal,
      turn: async (messages: any[]) => { const payload = JSON.parse(messages[1].content); return { role: 'assistant' as const,
        content: JSON.stringify(payload.purpose === 'research_integrate' ? { kind: 'edits', edits: [{ ...(draft.result as any).edits[0], content_markdown: '原理和限制说明 [e1]' }] }
          : { markdown: `## ${payload.section.title}\n\n说明 [e1]`, citation_ids: ['e1'] }) }; } };
    const output = await new ResearchWritingService().chapters(input);
    expect(output.result).toMatchObject({ kind: 'edits', edits: [{ id: 'edit', target: { kind: 'block_range', first_region_id: 'b0' }, content_markdown: '原理和限制说明 [e1]' }] });
  });
});
