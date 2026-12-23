import type { AgentSpan } from './agent-execution.js';
import type { WorkerOutput } from './agent-runtime.types.js';
import { RESEARCH_LIMITS, researchAllowance } from './research-policy.js';
import { RESEARCH_EXECUTION } from './research-execution.js';
import type { ResearchBrief, ResearchReview } from './research-writing.js';

export const QUESTION_BUDGET_VERSION = 'question-budget-1';

export function turnEstimate(traces: AgentSpan[] = []) {
  const models = traces.filter(t => t.kind === 'model' && t.status === 'success').slice(-8);
  const durations = models.flatMap(t => t.duration_ms ? [t.duration_ms] : []);
  const costs = models.flatMap(({ attributes: a }) =>
    typeof a.prompt_tokens === 'number' && typeof a.completion_tokens === 'number'
      ? [a.prompt_tokens + a.completion_tokens] : []);
  const mean = (values: number[]) => Math.ceil(values.reduce((sum, n) => sum + n, 0) / Math.max(1, values.length));
  return { ms: Math.max(2000, mean(durations)), tokens: mean(costs) };
}

type Limits = Parameters<typeof researchAllowance>[1];
export function adaptiveAllowance(base: ReturnType<typeof researchAllowance>, limits: Limits, input: {
  remainingTokens: number; remainingMs: number; chapters: number; width: number; turns?: number;
  estimate: ReturnType<typeof turnEstimate>;
}) {
  const { remainingTokens, remainingMs, chapters, width, turns, estimate } = input;
  const perTurn = Math.max(estimate.tokens, Math.max(limits.agentMaxOutputTokens, RESEARCH_LIMITS.sectionTokens) +
    RESEARCH_LIMITS.requestOverhead);
  const tokenSlots = Math.floor((remainingTokens - base.reserve) / perTurn / Math.max(1, width)) - 1;
  // Reserve time for handoff, writing, coverage and verification, including parallel chapter waves.
  const delivery = 4 + Math.ceil(chapters / RESEARCH_EXECUTION.chapters) + Number(chapters > 0);
  const timeSlots = Math.floor(remainingMs / estimate.ms) - delivery;
  const searches = Math.max(0, Math.min(base.searches, tokenSlots, timeSlots, (turns ?? 4) - 1));
  const reason = base.reason === 'user_stop' ? 'user_stop'
    : timeSlots < base.searches && timeSlots <= tokenSlots ? 'time_budget'
      : searches < RESEARCH_LIMITS.searchesPerStep ? 'budget' : undefined;
  return { searches, reason, reserve: searches ? base.reserve : limits.agentFinalizationTokens,
    searchWindowMs: Math.max(0, remainingMs - delivery * estimate.ms) };
}

export function allocateQuestions(input: {
  brief: ResearchBrief; targets: string[]; review?: ResearchReview; outputs: WorkerOutput[];
  stalled: Set<string>; gained: Set<string>; factual: boolean; searches: number;
}) {
  const { brief, review, targets, outputs, stalled, gained, factual, searches } = input;
  const notes = outputs.flatMap(o => o.research_notes ?? []);
  const ranked = brief.questions.flatMap(q => {
    if (!targets.includes(q.id) || stalled.has(q.id)) return [];
    const status = review?.items.find(i => i.question_id === q.id)?.status;
    const challenge = review?.challenges?.some(c => c.question_id === q.id && c.suggestion === 'research' &&
      ['pending', 'researching'].includes(c.outcome?.status ?? 'pending'));
    if (status === 'covered' && !challenge && !factual) return [];
    const evidence = notes.filter(n => n.question_id === q.id);
    const conflict = status === 'conflicted' || evidence.some(n => n.conflicts.length);
    const missing = status === 'missing' || (!status && !evidence.some(n => n.findings.length));
    const impacted = new Set(q.section_ids);
    for (const s of brief.sections) if (s.depends_on?.some(id => impacted.has(id))) impacted.add(s.id);
    const score = (challenge ? 12 : 0) + (conflict ? 8 : missing ? 4 : 2) +
      Math.min(3, impacted.size - 1) + Number(gained.has(q.id));
    return [{ question_id: q.id, score, searches: 0 }];
  }).sort((a, b) => b.score - a.score);
  // Cover different gaps before granting a second search to the highest priority question.
  for (let i = 0; ranked.length && i < searches; i++) ranked[i % ranked.length]!.searches++;
  return ranked.filter(row => row.searches).map(({ question_id, searches }) => ({ question_id, searches }));
}
