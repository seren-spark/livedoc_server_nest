import type { AgentSpan } from './agent-execution.js';
import type { AgentUsage } from './agent-runtime.types.js';
import type { ResearchReview } from './research-writing.js';

export const RESEARCH_LIMITS = {
  searchesPerStep: 3,
  sectionTokens: 4000,
  integrationTokens: 8000,
  finalizationRequests: 6,
  requestOverhead: 1024,
} as const;

export function researchAllowance(usage: AgentUsage, limits: {
  agentMaxTotalTokens: number; agentMaxOutputTokens: number; agentFinalizationTokens: number;
  agentMaxModelRequests: number;
}, chapters: number, width: number, stop: boolean) {
  const output = Math.max(RESEARCH_LIMITS.sectionTokens, limits.agentMaxOutputTokens);
  const reserve = Math.max(limits.agentFinalizationTokens, (chapters + 3) * output + (chapters ? RESEARCH_LIMITS.integrationTokens : 0));
  const available = limits.agentMaxTotalTokens - (usage.charged_tokens ?? 0) - (usage.reserved_tokens ?? 0) - reserve;
  const calls = Math.min(limits.agentMaxModelRequests - usage.model_requests - RESEARCH_LIMITS.finalizationRequests,
    Math.floor(available / (output + RESEARCH_LIMITS.requestOverhead)));
  // Each worker needs one further turn to return its handoff.
  const searches = stop ? 0 : Math.max(0, Math.min(RESEARCH_LIMITS.searchesPerStep, Math.floor(calls / Math.max(1, width)) - 1));
  // With search disabled, let required reads and handoff use the ordinary budget.
  // A multi-chapter estimate can exceed the entire remaining task allowance.
  return { reserve: searches ? reserve : limits.agentFinalizationTokens,
    searches, reason: stop ? 'user_stop' : searches < RESEARCH_LIMITS.searchesPerStep ? 'budget' : undefined };
}

export function researchCosts(traces: AgentSpan[] = []) {
  const spans = new Map(traces.map(s => [s.span_id, s]));
  const groups = new Map<string, { node: string; requests: number; tokens: number; unknown: number; ms: number; failures: number }>();
  for (const model of traces) {
    if (model.kind !== 'model') continue;
    let root = model;
    const visited = new Set<string>();
    while (!visited.has(root.span_id)) {
      visited.add(root.span_id);
      const parent = spans.get(root.parent_span_id);
      if (!parent) break;
      root = parent;
    }
    const node = root.name;
    const row = groups.get(node) ?? { node, requests: 0, tokens: 0, unknown: 0, ms: 0, failures: 0 };
    row.requests++;
    row.ms += model.duration_ms ?? 0;
    if (model.status === 'error' || model.status === 'canceled') row.failures++;
    const { prompt_tokens, completion_tokens } = model.attributes;
    if (typeof prompt_tokens === 'number' && typeof completion_tokens === 'number')
      row.tokens += prompt_tokens + completion_tokens;
    else row.unknown++;
    groups.set(node, row);
  }
  return [...groups.values()];
}

export type Gain = ReturnType<typeof supplementGain>;
export function supplementGain(previous: ResearchReview | undefined, current: ResearchReview) {
  if (!previous || previous.candidate_version >= current.candidate_version) return;
  const gaps = previous.items.filter(item => item.status !== 'covered').map(item => item.question_id);
  const resolved = current.items.filter(item => item.status === 'covered' && gaps.includes(item.question_id));
  return { previous_gaps: gaps.length, resolved: resolved.map(item => item.question_id),
    remaining: current.items.filter(item => item.status !== 'covered').map(item => item.question_id) };
}

export function recoveryPolicy(code: string, retryable: boolean) {
  if (['ACCESS_DENIED', 'SOURCE_CHANGED', 'SOURCE_UNAVAILABLE'].includes(code))
    return { category: 'source', strategy: 'recheck_access', retryable: false };
  if (code === 'AGENT_BUDGET_EXCEEDED') return { category: 'budget', strategy: 'reduce_scope', retryable: false };
  if (code === 'AGENT_REVIEW_FAILED') return { category: 'evidence', strategy: 'human_review', retryable: false };
  if (code === 'INVALID_INPUT') return { category: 'input', strategy: 'clarify', retryable: false };
  return { category: 'execution', strategy: retryable ? 'retry_step' : 'stop', retryable };
}
