import { randomUUID } from 'node:crypto';
import type { AgentMessage, FunctionTool } from '../src/ai/document-agent.types.js';
import { handoffArguments } from '../tests/fixtures/worker-handoff.js';
const failures = new Set<string>();
const completions = new Map<string, number>();
export const resetResearchBusinessModel = () => { failures.clear(); completions.clear(); };
const plain = (value: unknown) => ({ message: { role: 'assistant' as const, content: JSON.stringify(value) }, usage: { prompt_tokens: 20, completion_tokens: 10 } });
const call = (name: string, args: unknown) => ({ message: { role: 'assistant' as const, content: null, tool_calls: [{ id: randomUUID(),
  type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }] }, usage: { prompt_tokens: 30, completion_tokens: 10 } });
export const reportRevisionFact = 'Orion 在生产演练中完成数据库回滚。';

/** Controlled fixture responses exercise the production graph, not semantic quality. */
export function researchBusinessModel(payload: any, messages: AgentMessage[], tools: FunctionTool[]) {
  const query = String(payload.query ?? payload.brief?.goal ?? '');
  const recoveryCase = /research-recovery-(two|stalled|budget)/u.exec(query)?.[1];
  const formatCase = /research-format-(comparison|overview|checklist)/u.exec(query)?.[1];
  const revisionCase = query.includes('research-report-revision');
  if(payload.purpose==='research_report_impact'){
    const source=payload.evidence[0];
    const quote=source.text.includes('24小时')?'24小时':source.text.includes('完成服务回滚')?'完成服务回滚':source.text.includes('测试错误数字')?'测试错误数字':'';
    return plain({status:quote?'changed':'unchanged',evidence_id:source.id,quote});
  }
  if (payload.purpose === 'research_report_revision') {
    if(payload.required_evidence_id){
      const text=payload.evidence[0].text;
      return plain({answer:text.includes('24小时')?'回滚窗口为24小时。':text.includes('完成服务回滚')?'Orion 在生产演练中完成服务回滚。':'回滚窗口为72小时。',citation_ids:[payload.required_evidence_id]});
    }
    const source = payload.evidence.find((entry: { text: string }) => entry.text.includes(reportRevisionFact));
    return plain(source ? { answer: reportRevisionFact, citation_ids: [source.id] }
      : { answer: '实际案例使用72小时回滚。', citation_ids: [payload.evidence[0].id] });
  }
  if (payload.purpose === 'research_brief') {
    const missing = query.includes('research-missing'), chapters = query.includes('research-chapters');
    const hasThirdQuestion = missing || revisionCase || recoveryCase === 'two' || Boolean(formatCase);
    const questions = [{ id: 'q1', text: '谁是项目负责人', section_ids: chapters ? ['s1', 's2'] : ['s1'] },
      { id: 'q2', text: '回滚窗口是多久', section_ids: chapters ? ['s3', 's4'] : ['s2'] },
      ...(hasThirdQuestion ? [{ id: 'q3', text: recoveryCase === 'two' ? '演练频率' : '实际案例', section_ids: ['s3'] }] : [])];
    return plain({ goal: query, audience: '后端开发者', deliverable: '研究文章', constraints: [], unknowns: [], preferred_sources: ['所选资料'], questions,
      ...(formatCase ? { report_format: 'overview' } : {}),
      sections: chapters ? [
        { id: 's1', title: '项目背景', question_ids: ['q1'] }, { id: 's2', title: '负责人', question_ids: ['q1'] },
        { id: 's3', title: '回滚规则', question_ids: ['q2'] }, { id: 's4', title: '资料边界', question_ids: ['q2'] },
      ] : [{ id: 's1', title: '负责人', question_ids: ['q1'] }, { id: 's2', title: '回滚规则', question_ids: ['q2'] },
        ...(hasThirdQuestion ? [{ id: 's3', title: questions[2]!.text, question_ids: ['q3'] }] : [])] });
  }
  if (payload.purpose === 'research_coverage') {
    if (query.includes('research-review-error') && !failures.has(query)) { failures.add(query); throw new Error('CONTROLLED_RESEARCH_COVERAGE_UNAVAILABLE'); }
    const candidate = payload.candidate;
    const text = candidate.markdown ?? candidate.answer ?? '';
    if (revisionCase) return plain({ candidate_version: payload.candidate_version,
      items: payload.brief.questions.map(({ id }: { id: string }) => {
        const phrase = id === 'q1' ? '陈青' : id === 'q2' ? (text.includes('24小时')?'24小时':'48小时') : text.includes('完成服务回滚')?'完成服务回滚':text.includes(reportRevisionFact) ? reportRevisionFact : '资料未记录实际案例。';
        const start = text.indexOf(phrase);
        const missing = phrase === '资料未记录实际案例。';
        return { question_id: id, status: missing ? 'missing' : 'covered',
          locations: [{ field: 'markdown', start, end: start + phrase.length }],
          citation_ids: candidate.citation_ids, reason: missing ? '原资料没有案例' : '原文涵盖此问题', gap_declared: missing };
      }), recovery: { action: 'none', instruction: '' } });
    if (recoveryCase) {
      const items = payload.brief.questions.map((question: { id: string }) => {
        const expected = question.id === 'q1' ? '陈青' : question.id === 'q2' ? '48小时' : '每季度';
        const covered = text.includes(expected);
        return { question_id: question.id, status: covered ? 'covered' : 'missing',
          locations: [{ field: 'markdown', start: 0, end: text.length }], citation_ids: candidate.citation_ids,
          reason: covered ? '原文支持' : question.id === 'q2' ? '缺少回滚窗口' : '缺少演练频率', gap_declared: !covered };
      });
      const missing = items.find((item: { status: string }) => item.status === 'missing');
      const targeted = Array.isArray(payload.eligible_question_ids);
      if (targeted && payload.candidate_version > 0 && payload.previous_review?.action_taken !== 'research')
        throw new Error('Previous supplemental action is missing from the new coverage prompt');
      // Exercise the server guard even when the reviewer asks to search despite the reported limits.
      const research = missing && (targeted || payload.can_research && recoveryCase !== 'budget');
      const recovery = research ? { action: 'research', instruction: missing.reason,
        ...(targeted ? { question_ids: [missing.question_id] } : {}) } : { action: 'none', instruction: '' };
      return plain({ candidate_version: payload.candidate_version, items, recovery });
    }
    const missingWindow = !text.includes('48');
    return plain({ candidate_version: payload.candidate_version, items: payload.brief.questions.map((q: any) => ({
      question_id: q.id, status: q.id === 'q3' ? 'missing' : q.id === 'q2' && missingWindow ? 'missing' : 'covered',
      locations: q.id === 'q2' && missingWindow ? [] : [{ field: candidate.kind === 'document' ? 'markdown' : 'answer', start: 0, end: text.length }],
      citation_ids: candidate.citation_ids ?? [], reason: q.id === 'q3' ? '已明确说明资料未记录案例' : '根据原文核对必答问题',
      gap_declared: q.id === 'q3' && text.includes('未记录'),
    })), recovery: { action: missingWindow ? query.includes('research-supplement') && payload.can_research ? 'research' : 'repair' : 'none',
      instruction: missingWindow ? '补全回滚窗口这一必答问题，核实原文的48小时。' : '',
      ...(missingWindow && query.includes('research-supplement') && payload.can_research && Array.isArray(payload.eligible_question_ids)
        ? { question_ids: ['q2'] } : {}) } });
  }
  if (payload.purpose === 'research_repair') {
    const ids = payload.evidence.map((e: any) => e.id);
    if (query.includes('research-recheck')) {
      const revision = payload.quality_report.evidence.candidate_version + 1;
      return plain({ ...payload.candidate, markdown: `# 概述\n\n负责人为陈青。第${revision}稿仍写为回滚窗口96小时。${ids.map((id: string) => ` [${id}]`).join('')}` });
    }
    return plain({ ...payload.candidate, markdown: `# Orion 研究文章\n\n负责人为陈青，回滚窗口为48小时。${ids.map((id: string) => `[${id}]`).join(' ')}\n\n资料未记录实际案例。${ids.map((id: string) => `[${id}]`).join(' ')}`, citation_ids: ids });
  }
  if (payload.purpose === 'research_section') {
    const ids = payload.evidence.map((e: any) => e.id);
    return plain({ markdown: `## ${payload.section.title}\n\n负责人为陈青，回滚窗口为48小时。${ids.map((id: string) => `[${id}]`).join(' ')}`, citation_ids: ids });
  }
  if (payload.purpose === 'research_integrate') return plain({ title: 'Orion 研究文章', markdown: `# Orion 研究文章\n\n${payload.chapters.map((c: any) => c.markdown).join('\n\n')}`,
    citation_ids: [...new Set(payload.chapters.flatMap((c: any) => c.citation_ids))] });
  if (payload.purpose || payload.skill_snapshot?.skill.workflow !== 'research_writing') return;
  const available = (name: string) => tools.some(t => t.function.name === name);
  const invocations = messages.flatMap(m => m.tool_calls ?? []);
  const outputs = messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content ?? '{}'); } catch { return {}; } });
  const evidence = (payload.dependency_evidence ?? []).map((e: any) => ({ id: e.citation.id, content: e.content }));
  for (const output of outputs) for (const item of Array.isArray(output) ? output : [output, ...(output.sources ?? [])]) {
    if (item.citation_id) evidence.push({ id: item.citation_id, content: item.content ?? item.regions?.map((r: any) => r.text).join('\n') ?? '' });
  }
  const ids: string[] = [...new Set<string>(evidence.map((e: any) => e.id))];
  if (revisionCase) {
    const expected = ['research-source', ...(query.includes('[full-rerun]') ? ['research-revision-source'] : [])];
    const next = expected.find(ref => !ids.some(citationId => citationId.startsWith(`ref-${ref}:`)) &&
      !invocations.some(invocation => invocation.function.name === 'read_reference' &&
        JSON.parse(invocation.function.arguments).reference_id === ref));
    if (next && available('read_reference')) return call('read_reference', { reference_id: next });
    const previous = ids.find(id => id.startsWith('ref-research-source:'))!;
    const supplement = ids.find(id => id.startsWith('ref-research-revision-source:'));
    const cited = supplement ? [previous, supplement] : [previous];
    if (payload.step) return call('finish_answer', { ...handoffArguments({
      answer: `负责人为陈青，回滚窗口为48小时。 [${previous}]${supplement ? ` ${reportRevisionFact} [${supplement}]` : ''}`,
      citation_ids: cited,
    }), research_notes: payload.research_brief.questions.map(({ id }: { id: string }) => ({
      question_id: id, findings: id === 'q1' || id === 'q2'
        ? [{ statement: id === 'q1' ? '负责人为陈青' : '回滚窗口为48小时', evidence_ids: [previous] }]
        : supplement ? [{ statement: reportRevisionFact, evidence_ids: [supplement] }] : [],
      missing: id === 'q3' && !supplement ? ['资料未记录实际案例'] : [], conflicts: [],
    })) });
    const first = cited.length === 1 ? '负责人为陈青。' : '本项目由陈青负责。';
    const second = cited.length === 1 ? '回滚窗口为48小时。' : '上线后的48小时内可回滚。';
    const third = cited.length === 1 ? `资料未记录实际案例。 [${previous}]` : `${reportRevisionFact} [${supplement}]`;
    return call('propose_new_document', { title: 'Orion 研究报告', citation_ids: cited,
      markdown: `# 项目概述\n\n## 负责人\n\n${first} [${previous}]\n\n## 回滚规则\n\n${second} [${previous}]\n\n## 实际案例\n\n${third}` });
  }
  if (recoveryCase) {
    const facts = [
      { id: 'q1', reference: 'research-source', text: '负责人为陈青。', gap: '负责人尚未查实。' },
      { id: 'q2', reference: 'research-window', text: '回滚窗口为48小时。', gap: '本次未查到回滚窗口。' },
      { id: 'q3', reference: 'research-drill', text: '每季度演练一次。', gap: '本次未查到演练频率。' },
    ];
    const relevant = facts.filter(fact => payload.research_brief.questions.some((question: { id: string }) => question.id === fact.id));
    if (payload.step) {
      const targeted = String(payload.step.id).startsWith('verification_research_');
      const fact = targeted && recoveryCase === 'two'
        ? facts.find(entry => entry.id === (relevant.length === 1 ? relevant[0]?.id
          : payload.step.description.includes('演练') ? 'q3' : 'q2'))!
        : facts[0]!;
      if (!invocations.length && available('read_reference')) return call('read_reference', { reference_id: fact.reference });
      const cite = ids.find(id => id.startsWith(`ref-${fact.reference}`));
      const handoff = handoffArguments({ answer: cite ? `${fact.text} [${cite}]` : '本次未查到资料。', citation_ids: cite ? [cite] : [] });
      return call('finish_answer', { ...handoff,
        research_notes: relevant.map(question => ({ question_id: question.id,
          findings: cite && question.id === fact.id ? [{ statement: fact.text, evidence_ids: [cite] }] : [],
          missing: cite && question.id === fact.id ? [] : [question.gap], conflicts: [] })) });
    }
    const adopted = new Set<string>();
    const paragraphs = relevant.map(fact => {
      const cite = ids.find(id => id.startsWith(`ref-${fact.reference}`));
      if (cite) adopted.add(cite);
      const context = cite ?? ids.find(id => id.startsWith('ref-research-source'));
      if (context) adopted.add(context);
      return `${cite ? fact.text : fact.gap}${context ? ` [${context}]` : ''}`;
    });
    return call('propose_new_document', { title: 'Orion 研究文章', markdown: `# 概述\n\n${paragraphs.join('\n\n')}`, citation_ids: [...adopted] });
  }
  if (payload.step?.capability === 'read' && available('read_reference') && !invocations.length)
    return call('read_reference', { reference_id: payload.references[0].id });
  if (payload.step?.capability === 'search' && available('search_knowledge_base')) {
    const count = invocations.filter(c => c.function.name === 'search_knowledge_base').length;
    if (count < 2) return call('search_knowledge_base', { query: count ? 'Orion 回滚窗口 48小时' : 'Orion 负责人 陈青',
      question_id: count ? 'q2' : 'q1', gap_reason: count ? '还需核实回滚窗口' : '核实项目负责人', original_only: true });
  }
  if (payload.step) return call('finish_answer', { ...handoffArguments({ answer: `负责人陈青，回滚窗口48小时。${ids.map(id => `[${id}]`).join(' ')}`, citation_ids: ids }),
    research_notes: payload.research_brief.questions.map((q: any) => ({ question_id: q.id,
      findings: q.id === 'q3' || !ids.length ? [] : [{ statement: q.id === 'q1' ? '负责人陈青' : '回滚窗口48小时', evidence_ids: ids }],
      missing: q.id === 'q3' || !ids.length ? ['资料未记录实际案例'] : [], conflicts: [] })) });
  const count = completions.get(query) ?? 0; completions.set(query, count + 1);
  const incomplete = /research-(repair|supplement)/u.test(query) && !count;
  const cite = ids.map(id => `[${id}]`).join(' ');
  if (formatCase) {
    const guidance: Record<string, string> = { comparison: '先说明比较对象', overview: '按主题梳理主要发现', checklist: '组织清单' };
    if (payload.research_brief.report_format !== formatCase || !messages[0]?.content?.includes(guidance[formatCase]!))
      throw new Error('The draft model did not receive the selected report structure');
    const owner = `负责人陈青 ${cite}`;
    const window = `回滚窗口48小时 ${cite}`;
    const gap = `资料未记录实际案例 ${cite}`;
    const structure: Record<string, string> = {
      comparison: `| 维度 | 调研结论 |\n| --- | --- |\n| 负责人 | ${owner} |\n| 回滚窗口 | ${window} |\n| 实际案例 | ${gap} |`,
      overview: `## 负责人\n\n${owner}\n\n## 回滚窗口\n\n${window}\n\n## 资料缺口\n\n${gap}`,
      checklist: `- ${owner}\n- ${window}\n- ${gap}`,
    };
    return call('propose_new_document', { title: 'Orion 研究文章', markdown: `# 概述\n\n${structure[formatCase]}`, citation_ids: ids });
  }
  if (query.includes('research-recheck')) return call('propose_new_document', {
    title: 'Orion 研究文章', markdown: `# 概述\n\n负责人为陈青，回滚窗口为96小时。${cite}`, citation_ids: ids,
  });
  return call('propose_new_document', { title: 'Orion 研究文章', markdown: `# Orion 研究文章\n\n负责人为陈青${incomplete ? '' : '，回滚窗口为48小时'}。${cite}${query.includes('research-missing') ? `\n\n资料未记录实际案例。${cite}` : ''}`, citation_ids: ids });
}
