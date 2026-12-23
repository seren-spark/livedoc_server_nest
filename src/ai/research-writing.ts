import { RESEARCH_LIMITS } from './research-policy.js';
import { enforceComparison, type ComparisonCell } from './research-comparison.js';
import type { ChallengeVerdict, ComparisonChallenge } from './research-challenges.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentResult, AgentCitation } from './document-agent.types.js';
import type { WorkerHandoff } from './agent-handoff.js';
import type { WorkerOutput } from './agent-runtime.types.js';
import type { VerificationReport } from './evidence-verification.service.js';
import { RESEARCH_REPORT_FORMATS } from './research-prompts.js';

const id = z.string().min(1).max(160);
const text = z.string().trim().min(1).max(4000);
export const researchReportFormatSchema = z.enum(RESEARCH_REPORT_FORMATS);
export const briefSchema = z.object({
  goal: text, audience: z.string().max(2000), deliverable: text,
  constraints: z.array(text).max(30), unknowns: z.array(text).max(20), preferred_sources: z.array(text).max(20),
  questions: z.array(z.object({ id, text, section_ids: z.array(id).min(1).max(12) }).strict()).min(1).max(20),
  sections: z.array(z.object({ id, title: text, question_ids: z.array(id).min(1).max(20),
    depends_on: z.array(id).max(11).optional() }).strict()).min(1).max(12),
  report_format: researchReportFormatSchema.optional(),
}).strict();
export type ResearchBrief = z.infer<typeof briefSchema>;
export function validateBrief(value: unknown): ResearchBrief {
  const brief = briefSchema.parse(value);
  const questions = new Map(brief.questions.map(q => [q.id, q]));
  const sections = new Map(brief.sections.map(s => [s.id, s]));
  if (questions.size !== brief.questions.length || sections.size !== brief.sections.length ||
    brief.questions.some(q => new Set(q.section_ids).size !== q.section_ids.length ||
      q.section_ids.some(s => !sections.get(s)?.question_ids.includes(q.id))) ||
    brief.sections.some(s => new Set(s.question_ids).size !== s.question_ids.length ||
      s.question_ids.some(q => !questions.get(q)?.section_ids.includes(s.id)))) throw new Error('研究问题和章节映射无效');
  const prior = new Set<string>();
  for (const section of brief.sections) {
    const deps = section.depends_on ?? [];
    if (new Set(deps).size !== deps.length || deps.some(key => !prior.has(key)))
      throw new Error('章节依赖必须指向不重复的前置章节');
    prior.add(section.id);
  }
  return brief;
}

/** Dependencies pass the underlying questions and evidence, never a generated paragraph as a source. */
export function chapterBrief(brief: ResearchBrief, section: ResearchBrief['sections'][number]): ResearchBrief {
  const included = new Set([section.id]);
  for (const current of [...brief.sections].reverse()) {
    if (included.has(current.id)) for (const parent of current.depends_on ?? []) included.add(parent);
  }
  const sections = brief.sections.filter(s => included.has(s.id));
  const questions = new Set(sections.flatMap(s => s.question_ids));
  return { ...brief, sections, questions: brief.questions.filter(q => questions.has(q.id))
    .map(q => ({ ...q, section_ids: q.section_ids.filter(id => included.has(id)) })) };
}

export type ResearchNote = { question_id: string; findings: WorkerHandoff['findings']; missing: string[]; conflicts: WorkerHandoff['conflicts'] };
export function validateResearchNotes(value: unknown, brief: ResearchBrief, adopted: string[], observations: Array<{ citation_id: string; content: string }>): ResearchNote[] {
  const notes = z.array(z.object({ question_id: id,
    findings: z.array(z.object({ statement: text, evidence_ids: z.array(id).min(1).max(20) }).strict()).max(40),
    missing: z.array(text).max(30), conflicts: z.array(z.object({ description: text, evidence_ids: z.array(id).min(2).max(20) }).strict()).max(20),
  }).strict()).max(20).parse(value);
  const allowed = new Set(adopted), observed = new Set(observations.filter(o => o.content.trim()).map(o => o.citation_id));
  if (new Set(notes.map(n => n.question_id)).size !== notes.length || notes.some(n =>
    !brief.questions.some(q => q.id === n.question_id) ||
    [...n.findings, ...n.conflicts].some(f => f.evidence_ids.some(e => !allowed.has(e) || !observed.has(e))) ||
    !n.findings.length && !n.missing.length && !n.conflicts.length)) throw new Error('研究明细缺少有效问题或已观察证据');
  return notes;
}

export type ResearchProgress = { searches: number; consecutive_empty: number; seen_queries: string[]; evidence_hashes: string[]; stop_reason?: string };
export const emptyResearchProgress = (): ResearchProgress => ({ searches: 0, consecutive_empty: 0, seen_queries: [], evidence_hashes: [] });
export const isResearchSearch = (name: string) => ['search_knowledge_base', 'search_web', 'personal_tavily_search'].includes(name) || name.startsWith('mcp__') && /search/iu.test(name);
export const contentHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function researchSearchStart(progress: ResearchProgress, name: string, args: any, brief: ResearchBrief) {
  if (progress.stop_reason || progress.searches >= RESEARCH_LIMITS.searchesPerStep) throw new Error('本研究步骤已停止搜索，请提交已知发现与缺口');
  if (!brief.questions.some(q => q.id === args.question_id) || typeof args.gap_reason !== 'string' || !args.gap_reason.trim())
    throw new Error('搜索必须关联有效question_id并说明gap_reason');
  const key = contentHash([name, String(args.query ?? '').trim().toLocaleLowerCase().replace(/\s+/gu, ' '), Boolean(args.original_only)]);
  if (progress.seen_queries.includes(key)) { progress.stop_reason = 'repeated_query'; throw new Error('重复查询已停止，请交付研究结果'); }
  progress.seen_queries.push(key); progress.searches++;
}
export function researchSearchEnd(progress: ResearchProgress, observations: Array<{ citation_id: string; content: string }>, citations: Map<string, AgentCitation>) {
  let added = 0;
  for (const observation of observations) {
    if (!observation.content.trim()) continue;
    const source = citations.get(observation.citation_id);
    if (!source) continue;
    // Citation IDs contain tool-call IDs. Deduplicate stable source plus actually returned content instead.
    const key = contentHash([source?.url ?? source?.doc_id ?? source?.reference_id ?? observation.citation_id,
      source?.version, source?.snapshot_hash, observation.content]);
    if (!progress.evidence_hashes.includes(key)) { progress.evidence_hashes.push(key); added++; }
  }
  progress.consecutive_empty = added ? 0 : progress.consecutive_empty + 1;
  if (progress.consecutive_empty >= 2) progress.stop_reason = 'no_new_evidence';
  else if (progress.searches >= RESEARCH_LIMITS.searchesPerStep) progress.stop_reason = 'search_limit';
  return added;
}

export const coverageSchema = z.object({ candidate_version: z.number().int().nonnegative(), items: z.array(z.object({
  question_id: id, status: z.enum(['covered', 'partial', 'missing', 'conflicted']),
  locations: z.array(z.object({ field: z.enum(['answer', 'markdown', 'edit']), edit_id: id.optional(),
    start: z.number().int().nonnegative(), end: z.number().int().positive() }).strict()).max(30),
  citation_ids: z.array(id).max(40), reason: text, gap_declared: z.boolean(),
}).strict()).max(20), recovery: z.object({ action: z.enum(['none', 'repair', 'research', 'clarify']),
  instruction: z.string().max(8000), question: text.optional() }).strict() }).strict();
const recoveryCoverageSchema = coverageSchema.extend({
  recovery: coverageSchema.shape.recovery.extend({ question_ids: z.array(id).min(1).max(20).optional() }),
});
export type ResearchReview = z.infer<typeof recoveryCoverageSchema> & {
  comparison?: ComparisonCell[];
  challenges?: ComparisonChallenge[];
  challenge_verdict?: ChallengeVerdict;
  deliverable: boolean;
  completeness: 'complete' | 'partial';
};

export interface ResearchSupplement {
  step_id: string;
  question_ids: string[];
  prior_evidence: string[];
}

export function researchEvidenceKeys(output: WorkerOutput, questionId?: string): string[] {
  const citations = new Map(output.citations.map(citation => [citation.id, citation]));
  const notes = output.research_notes?.find(note => note.question_id === questionId);
  const relevant = questionId ? new Set([...(notes?.findings ?? []), ...(notes?.conflicts ?? [])]
    .flatMap(finding => finding.evidence_ids)) : undefined;
  return output.observations.flatMap(({ citation_id, content }) => {
    const citation = citations.get(citation_id);
    if (!citation || !content.trim() || relevant && !relevant.has(citation_id) ||
      citation.evidence_kind === 'search_summary' || citation.evidence_kind === 'tool_output' ||
      citation.kind === 'web' && citation.evidence_kind !== 'source') return [];
    return [contentHash([citation.kind, citation.url ?? citation.doc_id ?? citation.import_id ?? citation.reference_id ??
      citation.source_anchor ?? citation.title, citation.version, citation.snapshot_hash, content.trim()])];
  });
}

export function stalledResearchQuestions(supplements: ResearchSupplement[], completed: Record<string, WorkerOutput>): Set<string> {
  const stalled = new Set<string>();
  for (const { step_id, question_ids, prior_evidence } of supplements) {
    const output = completed[step_id];
    if (!output) continue;
    const previous = new Set(prior_evidence);
    for (const questionId of question_ids) {
      // Questions deferred by the budget have not yet had a chance to find evidence.
      if (output.searched_questions && !output.searched_questions.includes(questionId)) continue;
      if (researchEvidenceKeys(output, questionId).some(key => !previous.has(key))) stalled.delete(questionId);
      else stalled.add(questionId);
    }
  }
  return stalled;
}

export function focusResearchBrief(brief: ResearchBrief, questionIds: string[]): ResearchBrief {
  const ids = new Set(questionIds);
  const selected = brief.sections.filter(section => section.question_ids.some(id => ids.has(id)));
  const retained = new Set(selected.map(section => section.id));
  return {
    ...brief,
    questions: brief.questions.filter(question => ids.has(question.id)),
    sections: selected.map(section => ({ ...section, question_ids: section.question_ids.filter(id => ids.has(id)),
      ...(section.depends_on ? { depends_on: section.depends_on.filter(id => retained.has(id)) } : {}) })),
  };
}
export function candidateText(candidate: AgentResult, field: string, editId?: string): string | undefined {
  if (candidate.kind === 'document' && field === 'markdown') return candidate.markdown;
  if (candidate.kind === 'answer' && field === 'answer') return candidate.answer;
  if (candidate.kind === 'edits' && field === 'edit') return candidate.edits.find(e => e.id === editId)?.content_markdown;
}
export function validateResearchReview(value: unknown, brief: ResearchBrief, candidate: AgentResult, version: number,
  evidenceIds: string[], targetedRecovery = false): ResearchReview {
  const report = (targetedRecovery ? recoveryCoverageSchema : coverageSchema).parse(value) as z.infer<typeof recoveryCoverageSchema>;
  const known = new Set(evidenceIds);
  if (report.candidate_version !== version || report.items.length !== brief.questions.length ||
    new Set(report.items.map(i => i.question_id)).size !== report.items.length) throw new Error('覆盖报告版本或问题数量失配');
  for (const item of report.items) {
    if (!brief.questions.some(q => q.id === item.question_id) || item.citation_ids.some(e => !known.has(e))) throw new Error('覆盖报告引用未知问题或证据');
    for (const location of item.locations) {
      const value = candidateText(candidate, location.field, location.edit_id);
      if (value === undefined || location.end > value.length || location.end <= location.start || !value.slice(location.start, location.end).trim())
        throw new Error('覆盖报告文章位置无效');
    }
    if ((item.status === 'covered' || item.gap_declared) && !item.locations.length) throw new Error('覆盖内容或缺口声明必须有实际文章位置');
    if (item.status === 'covered' && !item.citation_ids.length) throw new Error('已覆盖问题缺少证据');
  }
  const targets = report.recovery.question_ids;
  if (targetedRecovery && report.recovery.action === 'research' &&
    (!targets?.length || new Set(targets).size !== targets.length ||
      targets.some(id => !report.items.some(item => item.question_id === id && item.status !== 'covered'))))
    throw new Error('补查必须关联未充分回答或存在冲突的必答问题');
  if (report.recovery.action !== 'research' && targets) throw new Error('只有补查动作可指定补查问题');
  const complete = report.items.every(i => i.status === 'covered');
  const deliverable = report.recovery.action === 'none' && report.items.every(i => i.status === 'covered' || i.gap_declared);
  if (report.recovery.action === 'none' && !deliverable || report.recovery.action !== 'none' && !report.recovery.instruction.trim() ||
    report.recovery.action === 'clarify' && !report.recovery.question?.trim()) throw new Error('覆盖问题缺少有效恢复动作');
  return { ...report, deliverable, completeness: complete ? 'complete' : 'partial' };
}

export function stopResearchSupplement(review: ResearchReview): ResearchReview {
  const gaps = review.items.filter(item => item.status !== 'covered' && !item.gap_declared);
  if (!gaps.length) return enforceComparison({ ...review, deliverable: true, recovery: { action: 'none', instruction: '' } });
  return enforceComparison({ ...review, deliverable: false, recovery: { action: 'repair',
    instruction: `停止补查。用已有证据回答以下问题，仍缺资料或有冲突时逐项明确说明：${gaps.map(item => `${item.question_id} ${item.reason}`).join('；')}` } });
}

export function questionsForFailedClaims(report: VerificationReport, coverage: ResearchReview): string[] {
  const failed = report.claims.filter(claim => report.recovery.claim_ids.includes(claim.id));
  const matches = failed.map(({ location }) => coverage.items.filter(item => item.locations.some(part =>
    part.field === location.field && part.edit_id === location.edit_id && part.start < location.end && location.start < part.end))
    .map(item => item.question_id));
  return matches.some(ids => !ids.length) ? [] : [...new Set(matches.flat())];
}

export interface WebSourceSnapshot { content: string; hash: string; fetched_at: string; complete: boolean }
export interface WebSourceExcerpt { start: number; end: number; text: string }
export interface ResearchWebPage {
  citation_id: string;
  title: string;
  url: string;
  content: string;
  total_length?: number;
  excerpts?: WebSourceExcerpt[];
  summary?: string;
  summary_kind?: 'navigation_only';
  summary_status?: 'incomplete' | 'budget_skipped';
}

function sourceKeywords(query: string): string[] {
  const terms = query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  // CJK queries are often an entire sentence; bigrams retain useful terms without a new tokenizer.
  return [...new Set(terms.flatMap(t => /[\u4e00-\u9fff]/u.test(t) ? [...t].slice(0, -1).map((_, i) => t.slice(i, i + 2)) : [t]))];
}

export function researchWebFocus(brief: ResearchBrief | undefined,
  args: { question_id?: string; gap_reason?: string; query?: string }, fallback: string): string {
  const question = brief?.questions.find(item => item.id === args.question_id)?.text;
  return [...new Set([question, args.gap_reason, args.query].flatMap(part => part?.trim() ? [part.trim().slice(0, 700)] : []))]
    .join('\n') || fallback.slice(0, 700);
}

export function selectResearchWebPages(pages: ResearchWebPage[], focus: string): ResearchWebPage[] {
  const keywords = sourceKeywords(focus);
  const candidates = pages.flatMap((page, index) => {
    if (!page.excerpts?.some(excerpt => excerpt.text.trim())) return [];
    let url: URL;
    try { url = new URL(page.url); } catch { return []; }
    if (!['http:', 'https:'].includes(url.protocol)) return [];
    url.hash = '';
    const body = page.excerpts.map(excerpt => excerpt.text).join('\n').toLocaleLowerCase();
    const title = page.title.toLocaleLowerCase();
    const score = keywords.reduce((total, word) => total + 2 * Number(body.includes(word)) + Number(title.includes(word)), 0);
    return [{ page, index, url: url.href, score }];
  }).sort((left, right) => right.score - left.score || left.index - right.index);
  const unique = new Set<string>();
  const selected: ResearchWebPage[] = [];
  for (const { page, url, score } of candidates) {
    if (unique.has(url) || !score && (candidates.length > 1 || (page.total_length ?? 0) <= 5000)) continue;
    unique.add(url);
    selected.push(page);
    if (selected.length === 2) break;
  }
  return selected;
}

export function sourceExcerpts(content: string, query: string, maxChars = 5000): WebSourceExcerpt[] {
  const keywords = sourceKeywords(query);
  const blocks: Array<{ start: number; end: number; text: string; score: number }> = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(content.length, start + 1000);
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1]!)) end--;
    const text = content.slice(start, end), lower = text.toLocaleLowerCase();
    blocks.push({ start, end, text, score: keywords.filter(t => lower.includes(t)).length }); start = end;
  }
  let remaining = maxChars;
  return blocks.sort((a, b) => b.score - a.score || a.start - b.start).filter(b => {
    if (b.text.length > remaining) return false; remaining -= b.text.length; return true;
  }).sort((a, b) => a.start - b.start).map(({ start, end, text }) => ({ start, end, text }));
}
