import type { DocumentAgentDto } from '../document-agent.dto.js';
import type { ExecutionPlan } from '../document-agent.types.js';
import { type RecoveryDecision } from '../evidence-verification.service.js';
import { type ResearchSupplement } from '../research-writing.js';
import type { State } from './graph-state.js';

/** Checkpoints written before constraint state existed still have the original continuation. */
export function constraintContinuation(state: {
  constraintNext?: string;
  questions?: Record<string, unknown>;
  needsApproval?: boolean;
  approved?: boolean;
  plan?: ExecutionPlan | null;
}): string {
  if (state.constraintNext) return state.constraintNext;
  if (Object.values(state.questions ?? {}).some(Boolean)) return 'clarify';
  if (state.needsApproval && !state.approved) return 'make_plan';
  return state.plan ? 'decide_next' : 'compose';
}

export function needsPlanApproval(request: DocumentAgentDto) {
  return (
    request.mode === 'plan' ||
    (!request.confirmed_plan &&
      request.mode === 'agent' &&
      /先.{0,12}(?:给|看|生成|列|出).{0,8}(?:大纲|计划)|确认.{0,6}(?:后|再).{0,6}(?:写|生成|执行)/u.test(
        request.query,
      ))
  );
}

type PlanRoute = Pick<State, 'plan' | 'needsApproval' | 'approved' | 'needsPlan'>;

export function afterPreparation(state: PlanRoute, research: boolean) {
  if (!state.plan) return state.needsPlan ? 'make_plan' : 'compose';
  if (state.needsApproval && !state.approved) return 'review_plan';
  return research ? 'research_brief' : 'decide_next';
}

export function afterPlanning(state: Pick<PlanRoute, 'needsApproval' | 'approved'>, research: boolean) {
  if (research) return 'research_brief';
  return state.needsApproval && !state.approved ? 'review_plan' : 'decide_next';
}

export function afterConstraints(state: Parameters<typeof constraintContinuation>[0], research: boolean) {
  const next = constraintContinuation(state);
  return research && next === 'decide_next' ? 'research_brief' : next;
}

export function afterBatch(
  state: Pick<State, 'questions' | 'outputs'>,
  supplement?: Pick<ResearchSupplement, 'step_id'>,
) {
  if (Object.values(state.questions).some(Boolean)) return 'clarify';
  return supplement && Object.hasOwn(state.outputs, supplement.step_id) ? 'compose' : 'decide_next';
}

export function afterRecovery(action: RecoveryDecision['action'], research: boolean, hasSteps: boolean) {
  if (action === 'repair' || action === 'none') return research ? 'review_candidate' : 'verify_evidence';
  return hasSteps ? 'decide_next' : 'compose';
}
