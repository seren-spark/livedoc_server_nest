import type { Gain } from '../research-policy.js';
import { Annotation } from '@langchain/langgraph';
import { type SupervisorTrace, type SupervisorDecision } from '../agent-supervisor.service.js';
import type { ExecutionPlan } from '../document-agent.types.js';
import { type RecoveryDecision, type VerificationReport } from '../evidence-verification.service.js';
import { type StepOutputs } from '../step-versions.js';
import { type ResearchReview, type ResearchSupplement } from '../research-writing.js';

export const RESEARCH_BATCH_CHARS = 2400;
export const SUPPLEMENT_TURNS = 4;
export type StoredResearchReview = ResearchReview & { gain?: Gain; source_keys: string[] };
export type StoredVerification = VerificationReport & {
  challenge_only?: true;
  research_review_key?: string;
  research_question_ids?: string[];
};
export type SupplementTrigger = 'supervisor' | 'coverage' | 'verification';
export type SupplementOrigin = { trigger: SupplementTrigger; prior_evidence?: string[] };

export const GraphState = Annotation.Root({
  base: Annotation<string>(),
  constraintInput: Annotation<{ id: string; text: string; kind?: 'approval' | 'user' } | null>(),
  constraintNext: Annotation<string>(),
  plan: Annotation<ExecutionPlan | null>(),
  needsPlan: Annotation<boolean>(),
  needsKnowledge: Annotation<boolean>(),
  needsApproval: Annotation<boolean>(),
  approved: Annotation<boolean>(),
  planVersion: Annotation<number>(),
  planFeedback: Annotation<string>(),
  steps: Annotation<ExecutionPlan['steps']>(),
  trace: Annotation<SupervisorTrace>(),
  decision: Annotation<SupervisorDecision | null>(),
  outputs: Annotation<StepOutputs>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  questions: Annotation<Record<string, { question: string; choices: string[] } | null>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  answers: Annotation<Record<string, string>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  failures: Annotation<Record<string, { code: string; message: string; retryable: boolean } | null>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  primary: Annotation<string>(),
  reviewed: Annotation<string>(),
  finalStatus: Annotation<string>(),
  invalidated: Annotation<Record<string, boolean>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  candidateVersion: Annotation<number>({ default: () => 0, reducer: (_a, b) => b }),
  correctionCount: Annotation<number>({ default: () => 0, reducer: (_a, b) => b }),
  verification: Annotation<string>(),
  recoveryInstruction: Annotation<string>(),
  researchBrief: Annotation<string>(),
  researchReview: Annotation<string>(),
  researchSupplements: Annotation<ResearchSupplement[]>({
    default: () => [],
    reducer: (_previous, current) => current,
  }),
  researchSupplementOrigins: Annotation<Record<string, SupplementOrigin>>({
    default: () => ({}),
    reducer: (a, b) => ({ ...a, ...b }),
  }),
  researchRecoveryAction: Annotation<RecoveryDecision['action']>(),
});
export type State = typeof GraphState.State;
