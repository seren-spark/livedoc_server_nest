import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DocumentAgentDto } from '../src/ai/document-agent.dto.js';
import type { AgentCitation, AgentResult } from '../src/ai/document-agent.types.js';
import type { AgentUsage } from '../src/ai/agent-runtime.types.js';
import { parseMarkdown, type MarkdownNode } from '../src/retrieval/markdown-structure.js';
import { reportRevisionFact } from './research-business-model.js';

type Request = (method: string, path: string, token?: string, body?: unknown) => Promise<{ status: number; data: any }>;
type Draft = Extract<AgentResult, { kind: 'document' }>;
type Delivery = { result: Draft; citations: AgentCitation[] };

function snapshot(markdown: string, docId: string, version: number, title: string): DocumentAgentDto['editor_snapshot'] {
  const text = (node: MarkdownNode): string => node.value ?? (node.children ?? []).map(text).join('');
  let heading = '';
  const regions = (parseMarkdown(markdown).children ?? []).map((node, index) => {
    const value = text(node);
    if (node.type === 'heading') heading = value;
    const type = node.type === 'heading' ? 'heading' : 'paragraph';
    return { id: `b${index}`, type, heading_path: heading ? [heading] : [], text: value,
      markdown: markdown.slice(node.position?.start.offset, node.position?.end.offset),
      original_json: { type, ...(type === 'heading' ? { attrs: { level: node.depth } } : {}),
        content: [{ type: 'text', text: value }] } };
  });
  return { identity: { kind: 'knowledge', doc_id: docId, persisted_version: version }, title, revision: 0, hash: 'eval-saved-report',
    json: { type: 'doc', content: regions.map(region => region.original_json) }, regions,
    selection: { text: '', inline: false, region_ids: [] } };
}

const metric = (usage: AgentUsage, sections: number, ms: number) => ({
  rewritten_sections: sections, model_requests: usage.model_requests, prompt_tokens: usage.prompt_tokens,
  completion_tokens: usage.completion_tokens, total_tokens: usage.prompt_tokens + usage.completion_tokens, elapsed_ms: ms,
});

export async function compareSavedReportRevision(input: DocumentAgentDto, initialRunId: string, delivery: Delivery,
  token: string, http: Request, rerun: (input: DocumentAgentDto) => Promise<{ delivery: Delivery; usage: AgentUsage; runId: string }>) {
  const docId = delivery.result.document_id;
  const title = delivery.result.title;
  const manual = '负责人为陈青。 [1]（编辑者已确认）';
  let original = delivery.result.markdown;
  delivery.citations.forEach((citation, index) => { original = original.replaceAll(`[${citation.id}]`, `[${index + 1}]`); });
  original = original.replace('负责人为陈青。 [1]', manual);
  const editor = snapshot(original, docId, 1, title);
  const saved = await http('POST', '/documents', token, { doc_id: docId, title, content: original,
    editor_content: editor.json, visibility: 'private', source_type: 'draft', index_now: false });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const url = `/ai/research-reports/${docId}`;
  const found = await http('GET', url, token);
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.deepEqual(found.data.gaps.map((gap: any) => [gap.id, gap.available]), [['q3', true]]);
  assert.equal((await http('PUT', url, token, { run_id: initialRunId })).status, 204);
  const createSource = async (content: string) => {
    const result = await http('POST', '/documents', token, { title: '新增案例原文', content, visibility: 'private', index_now: false });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data as { doc_id: string; title: string; document_version: number };
  };
  const source = await createSource(reportRevisionFact);
  const irrelevant = await createSource('资料只有项目背景。');
  const propose = (sourceId: string, version = 1, questionId = 'q3') => http('POST', `${url}/revisions`, token,
    { question_id: questionId, expected_version: version, source_ids: [sourceId] });
  assert.equal((await propose(irrelevant.doc_id)).status, 422, 'An unsupported revision was delivered');
  assert.equal((await propose(source.doc_id, 1, 'q1')).status, 409, 'A covered section was editable through the gap endpoint');
  const staleSource = await propose(source.doc_id);
  assert.equal(staleSource.status, 201, JSON.stringify(staleSource.data));
  const update = await http('PATCH', `/documents/${source.doc_id}`, token,
    { content: `${reportRevisionFact}\n\n案例来自复盘。`, expected_version: source.document_version });
  assert.equal(update.status, 200);
  const accept = (revisionId: string) => http('POST', `${url}/revisions/${revisionId}/adopt`, token, {});
  assert.equal((await accept(staleSource.data.revision_id)).status, 409, 'A changed source was accepted');
  const staleReport = await propose(source.doc_id);
  assert.equal(staleReport.status, 201, JSON.stringify(staleReport.data));
  const before = `${original}\n\n## 编辑备注\n\n保持人工补充的说明。`;
  const newEditor = snapshot(before, docId, 2, title);
  const changed = await http('PATCH', `/documents/${docId}`, token,
    { content: before, editor_content: newEditor.json, expected_version: 1 });
  assert.equal(changed.status, 200);
  assert.equal((await accept(staleReport.data.revision_id)).status, 409, 'An edited report was overwritten');

  const started = Date.now();
  const preview = await propose(source.doc_id, 2);
  assert.equal(preview.status, 201, JSON.stringify(preview.data));
  assert.equal(preview.data.before, '资料未记录实际案例。 [1]');
  assert.equal(preview.data.answer, reportRevisionFact);
  assert.equal(preview.data.citations[0].version, update.data.document_version);
  assert(preview.data.citations[0].snippet.includes(reportRevisionFact));
  const previewMs = Date.now() - started;
  const unchanged = await http('GET', `/documents/${docId}`, token);
  assert.equal(unchanged.data.content, before, 'Preview mutated the report');

  const fullStarted = Date.now();
  const full = await rerun({ ...input, conversation_id: randomUUID(), editor_snapshot: newEditor,
    query: `${input.query} [full-rerun] 使用同样的原始资料和新增案例重新生成完整报告。`,
    references: [...input.references, { id: 'research-revision-source', kind: 'document', doc_id: source.doc_id, title: source.title }] });
  const fullMs = Date.now() - fullStarted;
  assert(full.delivery.result.markdown.includes(reportRevisionFact));
  assert(full.delivery.citations.some(citation => citation.doc_id === source.doc_id), 'Full run failed to use the same new source');
  assert(!full.delivery.result.markdown.includes('编辑者已确认'), 'Full output should exercise a rewritten chapter');
  const adoptStarted = Date.now();
  const adopted = await accept(preview.data.revision_id);
  const adoptMs = Date.now() - adoptStarted;
  assert.equal(adopted.status, 200, JSON.stringify(adopted.data));
  const expected = before.replace('资料未记录实际案例。 [1]',
    `${reportRevisionFact} [来源 1](/editor/draft?mode=knowledge&docId=${source.doc_id})`);
  assert.equal(adopted.data.content, expected, 'A paragraph outside the gap changed');
  assert.equal(adopted.data.document_version, 3);
  const changedNodes = adopted.data.editor_content.content as unknown[];
  assert.deepEqual(changedNodes.filter((_, index) => index !== 6),
    (newEditor.json.content as unknown[]).filter((_, index) => index !== 6), 'An unrelated rich text node changed');
  assert.deepEqual((await accept(preview.data.revision_id)).data, adopted.data, 'Repeating adoption was not idempotent');
  assert.equal((await http('GET', url, token)).data.gaps[0].resolved, true);
  const waitForCheck=async()=>{
    let report;
    for(let attempt=0;attempt<60;attempt++){
      const response=await http('GET',url,token);
      assert.equal(response.status,200,JSON.stringify(response.data));
      report=response.data;
      assert.equal(report.tracked,3,JSON.stringify(report));
      if(!report.updates.some((entry:any)=>entry.state==='checking')) return report.updates as any[];
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    throw new Error('Timed out checking sources '+JSON.stringify(report));
  };
  const change=async (id:string,version:number,content:string)=>{
    const response=await http('PATCH','/documents/'+id,token,{content,expected_version:version});
    assert.equal(response.status,200,JSON.stringify(response.data));
  };
  await change(source.doc_id,2,reportRevisionFact+' 案例来自复盘，备注已整理。');
  assert.deepEqual(await waitForCheck(),[], 'Unrelated changes produced a proposal');
  const primary=input.references[0]!.doc_id!;
  await change(primary,1,'Orion 项目的负责人为陈青，回滚窗口改为24小时。');
  const updates=await waitForCheck();
  assert.equal(updates.length,2,JSON.stringify(updates));
  assert.equal(updates.find(row=>row.section==='负责人')?.state,'review');
  assert.equal(updates.find(row=>row.section==='回滚规则')?.affected_count, 1, JSON.stringify(updates));
  const windowUpdate=updates.find(row=>row.section==='回滚规则')?.candidate;
  assert.equal(windowUpdate?.answer,'回滚窗口为24小时。',JSON.stringify(updates));
  assert.equal(windowUpdate.citations[0].version,2);
  assert.equal(windowUpdate.changes[0].from,1);
  assert.equal((await http('GET','/documents/'+docId,token)).data.content,expected);
  assert.equal((await waitForCheck()).find(row=>row.candidate)?.candidate.revision_id,windowUpdate.revision_id);
  await change(primary,2,'Orion 项目的负责人为陈青，回滚窗口改为24小时。更新备注。');
  assert.equal((await accept(windowUpdate.revision_id)).status,409);
  const current=(await waitForCheck()).find(row=>row.candidate)?.candidate;
  assert.equal(current.citations[0].version,3);
  assert.equal((await http('POST',url+'/revisions/'+current.revision_id+'/dismiss',token,{})).status,204);
  assert.equal((await accept(current.revision_id)).status,409);
  await change(primary,3,'Orion 项目的负责人为陈青，回滚窗口为24小时。');
  const valid=(await waitForCheck()).find(row=>row.candidate)?.candidate;
  assert.equal(valid.usage.model_requests,4);
  const updated=await accept(valid.revision_id);
  assert.equal(updated.status,200,JSON.stringify(updated.data));
  const after=expected.replace('回滚窗口为48小时。 [1]', '回滚窗口为24小时。 [来源 1](/editor/draft?mode=knowledge&docId='+primary+')');
  assert.equal(updated.data.content,after);
  assert.deepEqual(updated.data.editor_content.content.filter((_:any,i:number)=>i!==4),changedNodes.filter((_,i)=>i!==4));
  assert.deepEqual((await accept(valid.revision_id)).data,updated.data);
  await change(source.doc_id,3,'Orion 在生产演练中完成服务回滚。');
  const retracked=(await waitForCheck()).find(row=>row.candidate);
  assert.equal(retracked?.affected_count, 1);
  const follow=retracked?.candidate;
  assert.equal(follow.before,reportRevisionFact+' 来源 1');
  assert.equal((await accept(follow.revision_id)).data.content,after.replace(reportRevisionFact,follow.answer));
  assert.equal((await http('GET',url,token)).data.gaps[0].resolved,true);
  await change(primary,4,'测试错误数字');
  assert.equal((await waitForCheck()).find(row=>row.section==='回滚规则')?.state,'review');
  const trashed=await http('DELETE','/documents/'+source.doc_id,token,{});
  assert.equal(trashed.status,200,JSON.stringify(trashed.data));
  const deleted=(await waitForCheck()).find(row=>row.section==='实际案例');
  assert.equal(deleted.state,'unavailable');
  assert(!deleted.candidate);
  assert(!('affected_count' in deleted));
  const countSections = (markdown: string) => (parseMarkdown(markdown).children ?? [])
    .filter(node => node.type === 'heading' && node.depth === 2).length;
  return { automatic_revision: metric(valid.usage,1,valid.elapsed_ms), local_revision: metric(preview.data.usage, 1, previewMs), adoption_elapsed_ms: adoptMs,
    full_rerun: metric(full.usage, countSections(full.delivery.result.markdown), fullMs), full_run_id: full.runId,
    checks: ['same_report_and_new_source', 'unsupported_reference_blocked', 'covered_question_blocked',
      'changed_source_blocked', 'changed_report_blocked', 'preview_read_only', 'only_target_paragraph_changed',
      'original_citations_and_manual_edits_preserved', 'idempotent_explicit_adoption','automatic_change_detection','unrelated_change_ignored','manual_edit_protected',
      'verified_paragraph_only','stale_and_dismissed_blocked','adopted_gap_retracked','bad_citation_blocked','deleted_source_hidden'] };
}
