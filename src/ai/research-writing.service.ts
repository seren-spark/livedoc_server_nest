import { RESEARCH_LIMITS } from './research-policy.js';
import { mapResearchTasks, RESEARCH_EXECUTION } from './research-execution.js';
import { parseChallengeVerdict, validateChallenges, type ComparisonChallenge } from './research-challenges.js';
import { CHALLENGE_VERDICT_PROMPT, CHALLENGE_VERDICT_VERSION, COMPARISON_CHALLENGE_PROMPT, COMPARISON_CHALLENGE_VERSION } from './research-prompts.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { AgentExecutionError } from './agent-execution.js';
import { parseModelJson, validateAgentResult } from './document-agent.validation.js';
import type { AgentMessage, AgentResult, ExecutionPlan } from './document-agent.types.js';
import type { DocumentAgentDto } from './document-agent.dto.js';
import type { WorkerOutput } from './agent-runtime.types.js';
import type { WritingSkillSnapshot } from './writing-skills.types.js';
import { parseMarkdown } from '../retrieval/markdown-structure.js';
import { textBlocks } from './research-report-revision.js';
import type { VerificationReport } from './evidence-verification.service.js';
import type { RecoveryDecision } from './evidence-verification.service.js';
import { SECTION_DEPENDENCIES_PROMPT, SCOPED_SECTION_PROMPT, RESEARCH_PROMPTS, RESEARCH_PROMPT_VERSION, RESEARCH_RECOVERY_COVERAGE, RESEARCH_RECOVERY_PROMPT_VERSION,
  RESEARCH_REPORT_BRIEF_PROMPT, RESEARCH_REPORT_FORMAT_VERSION, withResearchReportGuidance } from './research-prompts.js';
import { chapterBrief, contentHash, researchReportFormatSchema, validateBrief, validateResearchReview, type ResearchBrief, type ResearchReview } from './research-writing.js';

export type ResearchTurn = (messages: AgentMessage[], options: any) => Promise<AgentMessage>;
interface RecoveryFeedback {
  eligibleQuestionIds: string[];
  previous?: Pick<ResearchReview, 'candidate_version' | 'items' | 'recovery'>;
  actionTaken?: RecoveryDecision['action'];
}

export function researchChapterCount(request: DocumentAgentDto, skill: WritingSkillSnapshot, brief: ResearchBrief, candidate?: AgentResult) {
  const desired = Number((skill.inputs.length ?? '').match(/\d+/u)?.[0] ?? 0);
  return !request.editor_snapshot.selection.text && (!candidate || ['document', 'edits'].includes(candidate.kind)) &&
    (desired >= 4000 || brief.sections.length >= 4) ? brief.sections.length : 0;
}
const artifactSchema = z.object({ title: z.string().min(1).max(500).optional(), markdown: z.string().min(1),
  citation_ids: z.array(z.string()).max(200) }).strict();
const json = (purpose: string, prompt: string, data: unknown): AgentMessage[] => [
  { role: 'system', content: prompt }, { role: 'user', content: JSON.stringify({ purpose, ...data as object }) },
];
function preserveTarget(original: AgentResult, revised: AgentResult) {
  if (original.kind !== revised.kind || original.kind === 'document' && revised.kind === 'document' &&
    (original.document_id !== revised.document_id || original.category_id !== revised.category_id) ||
    original.kind === 'edits' && revised.kind === 'edits' && !isDeepStrictEqual(
      original.edits.map(({ id, operation, target }) => ({ id, operation, target })),
      revised.edits.map(({ id, operation, target }) => ({ id, operation, target })))) throw new Error('修订改变了候选类型或修改目标');
}
/** A single failing prose block can be repaired without letting the writer replace other sections. */
export function repairBlock(markdown: string, report?: VerificationReport) {
  const failed = report?.claims.filter(c => c.status !== 'supported') ?? [];
  if (!failed.length) return;
  const blocks = textBlocks(markdown);
  if (blocks.length < 2) return;
  const paragraphs = parseMarkdown(markdown).children?.filter(node => node.type === 'paragraph') ?? [];
  return blocks.find(block => paragraphs.some(node => node.position?.start.offset === block.start &&
    node.position.end.offset === block.end) && failed.every(({ location }) => location.field === 'markdown' &&
    block.start <= location.start && block.end >= location.end) &&
    !markdown.slice(block.start, block.end).includes('|') &&
    !markdown.slice(markdown.lastIndexOf('\n', block.start - 1) + 1, block.start).trim());
}

// Identical surrounding bytes can still be reinterpreted by Markdown (e.g. an
// unclosed fence). Compare the parsed document outside the one permitted node.
export function replaceParagraph(markdown: string, block: { start: number; end: number }, replacement: string) {
  const text = replacement.trim();
  const fragment = parseMarkdown(text).children ?? [];
  const before = parseMarkdown(markdown).children ?? [];
  const index = before.findIndex(node => node.type === 'paragraph' &&
    node.position?.start.offset === block.start && node.position.end.offset === block.end);
  if (index < 0 || fragment.length !== 1 || fragment[0]?.type !== 'paragraph' || /[\r\n|]/u.test(text))
    throw new Error('局部修复超出目标段落');
  const result = markdown.slice(0, block.start) + text + markdown.slice(block.end);
  before[index] = fragment[0];
  const structural = (nodes: unknown) => JSON.stringify(nodes, (key, value) => key === 'position' ? undefined : value);
  if (structural(before) !== structural(parseMarkdown(result).children))
    throw new Error('局部修复改变了文档结构');
  return result;
}

export class ResearchWritingService {
  private options(role: string, trace_name: string, maxTokens: number, prompt_version = RESEARCH_PROMPT_VERSION) {
    return { role, trace_name, maxTokens, json: true, maxAttempts: 1, prompt_version };
  }
  async brief(request: DocumentAgentDto, plan: ExecutionPlan, skill: WritingSkillSnapshot, turn: ResearchTurn,
    formatting?: { templateInstructions?: string; incremental?: boolean }): Promise<ResearchBrief> {
    const selected = researchReportFormatSchema.safeParse(skill.inputs.report_format);
    const prompt = formatting ? RESEARCH_REPORT_BRIEF_PROMPT : RESEARCH_PROMPTS.brief;
    const response = await turn(json('research_brief', formatting?.incremental ? prompt + SECTION_DEPENDENCIES_PROMPT : prompt, {
      query: request.query, plan, skill: { inputs: skill.inputs, acceptance: skill.skill.acceptance },
      scope: { knowledge_scope: request.knowledge_scope, references: request.references.map(({ id, title }) => ({ id, title })), allow_web: request.allow_web },
      ...(formatting ? { selected_report_format: selected.data, template_instructions: formatting.templateInstructions } : {}),
    }), this.options('plan', 'research_brief', 3000, formatting?.incremental
      ? `${RESEARCH_REPORT_FORMAT_VERSION}+${RESEARCH_EXECUTION.version}` : formatting ? RESEARCH_REPORT_FORMAT_VERSION : undefined));
    const value = parseModelJson(response.content ?? '');
    if (!formatting) return validateBrief(value);
    const inferred = researchReportFormatSchema.safeParse(value?.report_format);
    return validateBrief({ ...value, report_format: selected.data ?? inferred.data ?? 'overview' });
  }
  async review(brief: ResearchBrief, candidate: WorkerOutput, dependencies: Record<string, WorkerOutput>, version: number,
    canResearch: boolean, turn: ResearchTurn, feedback?: RecoveryFeedback, challengeSelection = false,
    followUp?: ComparisonChallenge): Promise<ResearchReview> {
    try {
      const coveragePrompt = feedback ? RESEARCH_RECOVERY_COVERAGE : RESEARCH_PROMPTS.coverage;
      const coverageVersion = feedback ? RESEARCH_RECOVERY_PROMPT_VERSION : RESEARCH_PROMPT_VERSION;
      const prompt = brief.report_format ? withResearchReportGuidance(coveragePrompt, brief.report_format) +
        '检查文稿是否满足上述组织要求。结构实质影响阅读或违反用户明确要求时选择 repair，无需要求固定标题。' : coveragePrompt;
      const promptVersion = brief.report_format ? `${coverageVersion}+${RESEARCH_REPORT_FORMAT_VERSION}` : coverageVersion;
      const extra = challengeSelection ? COMPARISON_CHALLENGE_PROMPT : followUp ? CHALLENGE_VERDICT_PROMPT : '';
      const extraVersion = challengeSelection ? COMPARISON_CHALLENGE_VERSION : followUp ? CHALLENGE_VERDICT_VERSION : '';
      const response = await turn(json('research_coverage', prompt + extra, {
        ...(followUp ? { initial_challenge: { question_id: followUp.question_id, claim: followUp.claim, check: followUp.check } } : {}),
        brief, candidate: candidate.result, candidate_version: version, can_research: canResearch,
        evidence: candidate.evidence.map(([id, content]) => ({ id, content })),
        research_notes: Object.fromEntries(Object.entries(dependencies).map(([id, output]) => [id, output.research_notes ?? output.handoff])),
        ...(feedback ? { eligible_question_ids: feedback.eligibleQuestionIds, previous_review: feedback.previous && {
          candidate_version: feedback.previous.candidate_version, recovery: feedback.previous.recovery, action_taken: feedback.actionTaken,
          items: feedback.previous.items.filter(item => item.status !== 'covered')
            .map(({ question_id, status, reason, gap_declared }) => ({ question_id, status, reason, gap_declared })),
        } } : {}),
      }), this.options('coverage', 'research_coverage', 4000,
        extraVersion ? `${promptVersion}+${extraVersion}` : promptVersion));
      const value = parseModelJson(response.content ?? '');
      const { challenges, challenge_verdict, ...coverage } = value;
      const report = validateResearchReview(challengeSelection || followUp ? coverage : value, brief, candidate.result, version,
        candidate.citations.map(c => c.id), Boolean(feedback));
      if (challengeSelection && Array.isArray(challenges)) report.challenges = validateChallenges(challenges, report, candidate);
      if (followUp) report.challenge_verdict = parseChallengeVerdict(challenge_verdict);
      return report;
    } catch (error) { this.unavailable(error); }
  }
  async repair(request: DocumentAgentDto, brief: ResearchBrief, candidate: WorkerOutput, report: unknown, turn: ResearchTurn): Promise<AgentResult> {
    try {
      const original = candidate.result;
      const audit = report as { evidence?: VerificationReport & { challenge_only?: true }; coverage?: ResearchReview } | undefined;
      const block = original.kind === 'document' && audit?.coverage?.deliverable
        ? repairBlock(original.markdown, audit.evidence) : undefined;
      const scoped = original.kind === 'document' && block
        ? { ...original, markdown: original.markdown.slice(block.start, block.end) } : original;
      const instruction = block ? '仅返回修正后的当前段落，markdown 不含标题、换行、表格或其他章节。' : '';
      const response = await turn(json('research_repair', withResearchReportGuidance(RESEARCH_PROMPTS.repair, brief.report_format) + instruction, {
        query: request.query, brief, candidate: scoped,
        quality_report: audit?.coverage?.challenges
          ? { ...audit, coverage: { ...audit.coverage, challenges: undefined, challenge_verdict: undefined } } : report,
        evidence: candidate.evidence.map(([id, content]) => ({ id, content })),
      }), this.options('writer', 'research_repair', 6000, brief.report_format ? RESEARCH_REPORT_FORMAT_VERSION : undefined));
      const revised = validateAgentResult(parseModelJson(response.content ?? ''), request, new Set(candidate.citations.map(c => c.id)));
      preserveTarget(original, revised);
      if (block && original.kind === 'document' && revised.kind === 'document') {
        revised.markdown = replaceParagraph(original.markdown, block, revised.markdown);
        revised.title = original.title;
        revised.citation_ids = [...new Set([...original.citation_ids, ...revised.citation_ids])]
          .filter(id => revised.markdown.includes(`[${id}]`) || !original.markdown.includes(`[${id}]`));
        validateAgentResult(revised, request, new Set(candidate.citations.map(c => c.id)));
      }
      if (isDeepStrictEqual(original, revised) && !audit?.evidence?.challenge_only) throw new Error('修订未改变未通过的候选');
      return revised;
    } catch (error) { this.unavailable(error); }
  }
  async chapters(input: { request: DocumentAgentDto; skill: WritingSkillSnapshot; brief: ResearchBrief; candidate: WorkerOutput;
    incremental?: boolean;
    turn: ResearchTurn; load: (key: string) => Promise<any>; save: (key: string, value: unknown) => Promise<void>;
    preview?: (evidence: Array<[string, string]>, goal: string) => Array<[string, string]>;
    emit: (event: string, value: Record<string, any>) => void; signal: AbortSignal }): Promise<WorkerOutput> {
    const { request, skill, brief, candidate, turn, load, save, emit, signal } = input;
    if (!researchChapterCount(request, skill, brief, candidate.result)) return candidate;
    const promptVersion = brief.report_format ? RESEARCH_REPORT_FORMAT_VERSION : RESEARCH_PROMPT_VERSION;
    const available = new Set(candidate.citations.map(c => c.id));
    const incremental = input.incremental === true;
    const version = incremental ? `${promptVersion}+${RESEARCH_EXECUTION.version}` : promptVersion;
    const prompt = withResearchReportGuidance(RESEARCH_PROMPTS.section, brief.report_format) +
      (incremental ? SCOPED_SECTION_PROMPT : '');
    const width = incremental ? RESEARCH_EXECUTION.chapters : 1;
    const chapters = await mapResearchTasks(brief.sections, width, signal, async (section, _, beforeDispatch) => {
      const scope = incremental ? chapterBrief(brief, section) : brief;
      const questions = incremental ? scope.questions : brief.questions.filter(q => section.question_ids.includes(q.id));
      const ids = new Set(questions.map(q => q.id));
      const notes = candidate.research_notes?.filter(n => ids.has(n.question_id));
      const related = new Set(notes?.flatMap(n => [...n.findings, ...n.conflicts].flatMap(f => f.evidence_ids)));
      // Incomplete mappings require a conservative fallback to all evidence.
      const mapped = incremental ? questions.every(q => notes?.some(n => n.question_id === q.id &&
        (n.findings.length || n.conflicts.length))) && [...related].every(id =>
          available.has(id) && candidate.evidence.some(([key, body]) => key === id && body.trim())) : related.size > 0;
      const sources = mapped ? candidate.evidence.filter(([id]) => related.has(id)) : candidate.evidence;
      const evidence = (input.preview ? input.preview(sources, `${section.title}\n${questions.map(q => q.text).join('\n')}`) : sources)
        .map(([id, content]) => ({ id, content }));
      const messages = json('research_section', prompt, { brief: scope, section, evidence, notes });
      const options = this.options('writer', 'research_section', RESEARCH_LIMITS.sectionTokens, version);
      const visibleIds = new Set(evidence.filter(e => e.content.trim()).map(e => e.id));
      const sourceIds = new Set(sources.map(([id]) => id));
      const fingerprint = contentHash({ messages, options, ...(incremental ? {
        sources, citations: candidate.citations.filter(c => sourceIds.has(c.id)),
      } : {}) });
      const key = `research:chapter:${fingerprint}`;
      const saved = await load(key);
      beforeDispatch();
      let chapter: z.infer<typeof artifactSchema>;
      if (!saved) {
        emit('research_section', { section_id: section.id, title: section.title, status: 'writing' });
        const result = await turn(messages, options);
        chapter = { ...artifactSchema.parse(parseModelJson(result.content ?? '')), title: section.title };
      } else {
        chapter = artifactSchema.parse(saved);
      }
      if (chapter.citation_ids.some(id => !available.has(id) || (incremental && !visibleIds.has(id))))
        throw new Error(saved ? '缓存章节引用未交付的证据' : '章节引用未交付的证据');
      signal.throwIfAborted();
      if (!saved) await save(key, chapter);
      signal.throwIfAborted();
      emit('research_section', { section_id: section.id, title: section.title, status: 'done',
        ...(incremental ? { reused: !!saved } : {}) });
      return chapter;
    });
    const result = await turn(json('research_integrate', withResearchReportGuidance(RESEARCH_PROMPTS.integrate, brief.report_format),
      { brief, chapters, candidate: candidate.result }), this.options('writer', 'research_integrate', RESEARCH_LIMITS.integrationTokens, promptVersion));
    const value = parseModelJson(result.content ?? '');
    let revised: AgentResult;
    if (candidate.result.kind === 'document') {
      const integrated = artifactSchema.parse(value);
      revised = { ...candidate.result, title: integrated.title ?? candidate.result.title, markdown: integrated.markdown, citation_ids: integrated.citation_ids };
    } else revised = validateAgentResult(value, request, available);
    preserveTarget(candidate.result, revised);
    validateAgentResult(revised, request, available);
    signal.throwIfAborted();
    return { ...candidate, result: revised };
  }
  private unavailable(error: unknown): never {
    if (error instanceof AgentExecutionError) throw error;
    throw new AgentExecutionError('VERIFICATION_UNAVAILABLE', `研究质量审查未完成：${error instanceof Error ? error.message : '结构无效'}`, true);
  }
}
