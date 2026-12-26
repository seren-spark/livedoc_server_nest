import { expect, jest, test } from '@jest/globals';
import { ResearchReportRevisionService } from '../src/ai/research-report-revision.service.js';
import { trackParagraph } from '../src/ai/research-report-tracking.js';
import { indexSources } from '../src/ai/evidence-fragments.js';
import { claimImpact, originalTargets, upstreamChanged } from '../src/ai/research-report-tracking.js';
import { ResearchReportWriterService } from '../src/ai/research-report-writer.service.js';
import { discoverCounterevidence } from '../src/ai/report-discovery.js';
import { withProbe } from '../src/ai/research-report-tracking.js';

const source = (content: string, version = 1) => ({ doc_id: 'doc', document_version: version, title: '政策', content });
const original = '## 发布\n\n回滚窗口为48小时。\n\n负责人陈青。';
const exception = '涉及数据库结构变更的版本禁止回滚。';
const refs = ['回滚窗口为48小时。', '负责人陈青。'].map((text, i) => ({
  id: 'e' + i, kind: 'document' as const, doc_id: 'doc', version: 1, source_content: text, title: '政策',
}));
function targets(whole = false) {
  const blocks = ['回滚窗口为48小时。[e0]负责人陈青。[e1]', '负责人陈青。[e1]', '负责人陈青。[e1]'];
  const markdown = blocks.map((b, i) => '## S' + i + '\n\n' + b).join('\n\n');
  const sections = blocks.map((_, i) => ({ id: 'S'+i, title: 'S'+i, question_ids: ['q'+i], depends_on: i ? ['S'+(i-1)] : [] }));
  const questions = sections.map((s,i) => ({ id: 'q'+i, text: s.title, section_ids: [s.id] }));
  const items = sections.map((s,i) => {
    const start = markdown.indexOf(s.title) + 4;
    return { status: 'covered', question_id: 'q'+i, reason: '', locations: [{ field: 'markdown', start, end: start+blocks[i]!.length }] };
  });
  const claims = [...markdown.matchAll(/[^\n\]]+?。\[(e\d)\]/gu)].map((m,i) => ({
    id: 'c'+i, status: 'supported', text: m[0], citation_ids: [m[1]],
    location: { field: 'markdown', start: m.index!, end: m.index!+m[0].length },
  }));
  const citations = whole ? refs.map(c => ({ ...c, source_content: original })) : refs;
  return originalTargets('report', markdown, { sections, questions } as any, { items } as any, citations,
    claims as any, indexSources([source(original)]));
}

test('a new exception outside an unchanged quote only reopens the matching claim', () => {
  const target = targets()[0]!;
  const changed = source(original + '\n\n## 附录\n\n' + exception, 2);
  const impact = claimImpact(target, new Map([['doc', 2]]), indexSources([changed]));
  expect(impact.unchanged).toBe(false);
  expect(impact.affected.map(c => c.id)).toEqual(['c0']);
  expect(impact.preserved.map(c => c.id)).toEqual(['c1']);
  const hit = impact.challenges.get('doc')!;
  expect(changed.content.slice(hit.start, hit.end)).toBe(exception);
  target.claims![0]!.known_limits = [hit.hash];
  expect(claimImpact(target, new Map([['doc', 2]]), indexSources([changed])).unchanged).toBe(true);
});

test('scan batches a report, advances unrelated paragraphs, and stores only a temporary source link', async () => {
  const rows = targets().map((payload, i) => ({ payload, target_id: String(i), cursor_value: 'pos' }));
  const query = jest.fn<(_sql: string, _params: string[]) => Promise<unknown>>().mockResolvedValueOnce([{ doc_id: 'report', source_id: 'new' }])
    .mockResolvedValueOnce(rows).mockResolvedValueOnce([{ content: exception }]);
  expect(await discoverCounterevidence({ query } as any)).toBe(true);
  const inserts = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'));
  expect(inserts.map(([,args]) => args)).toEqual([['0', 'new']]);
  const updates = query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE'));
  expect(updates).toHaveLength(3);
  expect(JSON.stringify(updates)).not.toContain(exception);
  const target = withProbe(JSON.parse(updates[0]![1][0]!));
  expect(target.sources.at(-1)).toEqual({ id: 'new', version: 0 });
  expect(target.scan_cursor).toBe('pos');
});

test('forces a distant exception into the impact prompt and routes unresolved conflict to manual review', async () => {
  const target = targets()[0]!;
  const next = source(original + '\n\n' + '回滚窗口的原始说明。'.repeat(800) + '\n\n' + exception, 2);
  const writer = new ResearchReportWriterService({
    turn: async (_env: unknown, messages: { content: string }[]) => {
      const prompt = JSON.parse(messages[1]!.content);
      expect(prompt.possible_exceptions).toHaveLength(1);
      expect(prompt.evidence.find((e: { id: string }) => e.id === prompt.possible_exceptions[0]).text).toContain(exception);
      return { content: JSON.stringify({ status: 'uncertain', evidence_id: '', quote: '' }) };
    },
  } as any, { runtime: async () => ({}) } as any);
  await expect(writer.write({ target, gap: target.gap, sources: [next], document: { doc_id: 'report' } } as any))
    .rejects.toThrow('最新资料无法明确支持变更');
});

test('relocates a unique paragraph after an unrelated insertion and skips the writer without persisting source bodies', async () => {
  const target = targets()[0]!;
  expect(target.complete_edges).toBe(true);
  const next = source('前言\n\n' + original, 2);
  const impact = claimImpact(target, new Map([['doc',2]]), indexSources([next]));
  expect(impact.unchanged).toBe(true);
  expect(impact.relocated[0]).toMatchObject({ start: next.content.indexOf('回滚'), version: 2 });
  expect(JSON.stringify(impact.relocated)).not.toContain('回滚');
  const writer = Object.create(ResearchReportWriterService.prototype);
  await expect(writer.write({ target, sources: [next], document: { doc_id: 'report' } })).resolves.toBeNull();
});

test.each([true, false])('isolates claims and propagates transitive dependencies, whole document citation=%s', whole => {
  const [one, two, three] = targets(whole);
  const versions = new Map([['doc', 2]]);
  const indexes = indexSources([source(original.replace('48','24'),2)]);
  const hit = claimImpact(one!, versions, indexes);
  expect(hit.affected.map(c => c.id)).toEqual(['c0']);
  expect(hit.preserved.map(c => c.id)).toEqual(['c1']);
  expect(upstreamChanged(two!, versions, indexes)).toBe(true);
  expect(upstreamChanged(three!, versions, indexes)).toBe(true);
  expect(claimImpact(three!, versions, indexes).affected).toHaveLength(1);
  expect(claimImpact(three!, versions, indexes).unchanged).toBe(false);
  expect(upstreamChanged(three!, versions, indexSources([source(original+'\n\n附录',2)]))).toBe(false);
});

test('missing, duplicated, requalified and legacy evidence all fall back to review', () => {
  const target = targets()[0]!;
  const versions = new Map([['doc',2]]);
  for (const content of ['', original + '\n\n负责人陈青。', original.replace('负责人','原负责人'), original.replace('发布','作废')]) {
    expect(claimImpact(target, versions, indexSources([source(content,2)])).unchanged).toBe(false);
  }
  expect(claimImpact(target, versions).affected).toHaveLength(2);
  delete target.complete_edges;
  expect(claimImpact(target, versions, indexSources([source(original,2)])).unchanged).toBe(false);
});

test('watcher registers indirect sources once and rechecks a changed upstream premise with original documents', async () => {
  const target = targets()[2]!;
  target.sources = [{ id: 'other', version: 1 }];
  const text = target.gap.anchor!;
  const report = { doc_id: 'report', document_version: 1, visibility: 'private', owner_id: 'alice',
    content: '## S2\n\n'+text, editor_content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } };
  const query = jest.fn(async (_sql: string) => [{ payload: { brief: {} } }]);
  await trackParagraph({ query } as any, report as any, target);
  expect(query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO research_report_sources'))).toHaveLength(2);
  let latest = source(original + '\n\n另一节', 2);
  const writer = { write: jest.fn<any>().mockResolvedValue(null) };
  const service = new ResearchReportRevisionService({ repository: { db: { query }, assertEnabled() {} } } as any,
    { getWritable: async () => report, getAccessible: async (id: string) =>
      id === 'doc' ? latest : { ...source('其他'), doc_id: 'other' } } as any,
    {} as any, writer as any, { agentTimeoutSeconds: 20, agentMaxConcurrentRuns: 3 } as any, {} as any);
  const check = () => service.refreshParagraph('report','t',target,1,new Map([['doc',2],['other',1]]),{ user_id: 'alice' } as any);
  await check();
  expect(writer.write).not.toHaveBeenCalled();
  latest = source(original.replace('48','24'),2);
  await check();
  expect(writer.write.mock.calls[0]?.[0]).toMatchObject({ dependencyChanged: true, sources: [{ doc_id:'other' }, latest] });
});
