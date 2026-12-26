import type { AppConfig } from '../../config/app-config.js';
import type { AccessContext } from '../../common/types.js';
import type { DocumentAgentService } from '../document-agent.service.js';
import type { AgentRuntimeService } from '../agent-runtime.service.js';
import type { AgentSupervisorService } from '../agent-supervisor.service.js';
import type { AgentSettingsService } from '../agent-settings.service.js';
import type { WikiService } from '../../wiki/wiki.service.js';
import type { DocumentAgentDto } from '../document-agent.dto.js';
import type { ExecutionPlan } from '../document-agent.types.js';
import { type WorkerEnvironment, type WorkerOutput } from '../agent-runtime.types.js';
import type { AgentRunRepository, GraphRun } from './agent-run.repository.js';
import { agentFailure, AgentExecutionError, startAgentSpan } from '../agent-execution.js';
import type { AuthService } from '../../auth/auth.service.js';
import type { EvidenceVerificationService } from '../evidence-verification.service.js';
import { activeStepOutputs } from '../step-versions.js';
import type { ResearchWritingService } from '../research-writing.service.js';
import { researchAllowance } from '../research-policy.js';
import { adaptiveAllowance, allocateQuestions, QUESTION_BUDGET_VERSION, turnEstimate } from '../research-budget.js';
import { RESEARCH_EXECUTION, coordinateReservations } from '../research-execution.js';
import { researchChapterCount } from '../research-writing.service.js';
import { focusResearchBrief, stalledResearchQuestions, type ResearchBrief } from '../research-writing.js';
import type { WritingSkillSnapshot } from '../writing-skills.types.js';
import { RESEARCH_RECOVERY_POLICY } from './graph-policy.js';
import { RESEARCH_REPORT_FORMAT_VERSION } from '../research-prompts.js';
import {
  SUPPLEMENT_TURNS,
  type State,
  type StoredResearchReview,
  type StoredVerification,
} from './graph-state.js';

interface GraphServices {
  retrieval: import('../../retrieval/retrieval.service.js').RetrievalService;
  verifier: EvidenceVerificationService;
  researchWriter: ResearchWritingService;
  repo: AgentRunRepository;
  documentAgent: DocumentAgentService;
  runtime: AgentRuntimeService;
  supervisor: AgentSupervisorService;
  settings: AgentSettingsService;
  wiki: WikiService;
  config: AppConfig;
  auth: AuthService;
}

/** All mutable state, event ordering and budget reservations belong to one invocation. */
export async function createGraphRuntime(
  services: GraphServices,
  run: GraphRun,
  context: AccessContext,
  signal: AbortSignal,
  deadline = Date.now() + run.payload.limits.total_seconds * 1000 - run.active_ms,
) {
  const { repo, settings, documentAgent, supervisor, config, auth, runtime } = services;
  const generation = run.execution_generation,
    id = run.run_id;
  const request = await repo.artifact<DocumentAgentDto>(id, 'input');
  const v2 = run.graph_version === 'v2';
  const research = v2 && run.payload.policy?.research_writing === true;
  const incremental = research && run.payload.policy.execution?.version === RESEARCH_EXECUTION.version;
  const adaptive = research && run.payload.policy.budget_version === QUESTION_BUDGET_VERSION;
  const reportFormatting =
    research && run.payload.policy.report_format_version === RESEARCH_REPORT_FORMAT_VERSION;
  const recoveryV2 = research && run.payload.policy.version === RESEARCH_RECOVERY_POLICY.version;
  const correctionLimit = recoveryV2 ? RESEARCH_RECOVERY_POLICY.correction_limit : 1;
  const researchSkill = research
    ? await repo.artifact<WritingSkillSnapshot>(id, 'selected_skill')
    : undefined;
  const personal = await settings.runtime(context);
  const budget = run.budget;
  const reserve: NonNullable<WorkerEnvironment['ledger']>['reserve'] = async (prompt, max, limits, finalReserve) => {
    const r = await repo.reserve(id, generation, prompt, max, limits, finalReserve);
    Object.assign(budget, r.budget);
    return async actual => {
      Object.assign(budget, await repo.settle(id, r.reservation, actual));
    };
  };
  const reserveModel = incremental ? coordinateReservations(reserve, signal) : reserve;
  let events: Promise<void> = Promise.resolve();
  const flush = () => events;
  const emit = (event: string, data: Record<string, any>) => {
    if (event === 'done') return;
    events = events.then(() => repo.event(id, generation, event, data));
    // The node barrier below propagates this error before any following checkpoint.
    void events.catch(() => undefined);
  };
  const environment = (state: State, primary = false): WorkerEnvironment => ({
    run_id: id,
    request: {
      ...request,
      mode: state.approved && request.mode === 'plan' ? 'agent' : request.mode,
      ...(state.plan && state.approved ? { confirmed_plan: state.plan } : {}),
      query:
        request.query +
        Object.entries(state.answers ?? {})
          .map(([key, text]) => `\n用户对 ${key} 的补充：${text}`)
          .join(''),
    },
    context,
    personal,
    signal,
    budget,
    traces: run.payload.traces,
    parent_span_id: (state as State & { __span_id?: string }).__span_id,
    ...(primary ? { task_id: 'primary' } : {}),
    researchManaged: Boolean(state.plan),
    modelProgress: true,
    features: v2 ? run.payload.policy : undefined,
    emit,
    ledger: {
      waitsForSettlement: incremental,
      increment: async (counter, limit) => {
        Object.assign(budget, await repo.increment(id, generation, counter, limit));
      },
      reserve: reserveModel,
    },
  });
  const output = async (key: string) => {
    const value = await repo.artifact<WorkerOutput>(id, key);
    await documentAgent.validateGraphSources(value.citations, value.wiki_reads ?? [], context);
    return value;
  };
  const completed = async (state: State): Promise<Record<string, WorkerOutput>> =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(
          v2
            ? activeStepOutputs(
                state.steps,
                state.outputs,
                Object.keys(state.invalidated ?? {}).filter((key) => state.invalidated[key]),
                state.base,
              )
            : state.outputs,
        ).map(async ([key, ref]) => [key, await output(typeof ref === 'string' ? ref : ref.artifact_key)]),
      ),
    );
  const base = (state: State) => repo.artifact<any>(id, state.base);
  const saveResearchReview = async (key: string, report: StoredResearchReview) => {
    await repo.saveArtifact(id, generation, key, report);
    await repo.saveDelivery(id, generation, {
      research_coverage_key: key,
      research_completeness: report.completeness,
    });
    emit('research_coverage', {
      candidate_version: report.candidate_version, deliverable: report.deliverable, completeness: report.completeness,
      challenge_count: report.challenges?.length ?? 0, has_details: true,
      status: report.deliverable ? report.completeness : 'repairing',
    });
  };
  const publishVerification = async (key: string, report: StoredVerification) => {
    await repo.saveDelivery(id, generation, {
      verification: {
        candidate_version: report.candidate_version,
        passed: report.passed,
        claim_count: report.claims.length,
        action: report.recovery.action,
      },
    });
    emit('verification', {
      status: report.passed ? 'passed' : 'repairing',
      candidate_version: report.candidate_version,
      issues: report.claims
        .filter((claim) => claim.status !== 'supported')
        .map((claim) => ({ type: claim.status, description: claim.reason })),
    });
    return {
      verification: key,
      ...(report.research_review_key ? { researchReview: report.research_review_key } : {}),
    };
  };
  const supplementBlock = (
    state: State,
    chapters: number,
    verificationCalls: number,
    pendingReview: boolean,
    supervisorTurns = 0,
    otherWorkerTurns = 0,
  ) => {
    if (run.control?.research_mode === 'stop_search') return 'user_stop';
    if (
      state.correctionCount >= correctionLimit ||
      state.trace.supplement_count >= RESEARCH_RECOVERY_POLICY.supplement_limit ||
      state.steps.length >= supervisor.maxPlanSteps()
    )
      return 'round_limit';
    if (!request.knowledge_scope && !request.allow_web && !request.references.length) return 'no_sources';
    const rootTurns = 4;
    const auditCalls = 1 + verificationCalls;
    const currentAudit = pendingReview ? auditCalls : 0;
    const finalRequests = rootTurns + auditCalls + chapters + Number(chapters > 0);
    const paidResearchRequests = SUPPLEMENT_TURNS + supervisorTurns + otherWorkerTurns;
    if (adaptive && deadline - Date.now() < turnEstimate(run.payload.traces).ms *
      (paidResearchRequests + rootTurns + Math.ceil(chapters / RESEARCH_EXECUTION.chapters) +
        Math.ceil(verificationCalls / RESEARCH_EXECUTION.verification) + 1)) return 'budget';
    const requestReserve = Math.max(6, finalRequests);
    const outputTokens = config.agentMaxOutputTokens;
    const finalTokens = Math.max(
      config.agentFinalizationTokens,
      (rootTurns + auditCalls + chapters) * Math.max(4000, outputTokens) + (chapters ? 8000 : 0),
    );
    const fits =
      budget.execution_turns + paidResearchRequests + rootTurns <= config.agentMaxToolCalls &&
      budget.model_requests + currentAudit + paidResearchRequests + requestReserve <=
        config.agentMaxModelRequests &&
      (budget.charged_tokens ?? 0) +
        (budget.reserved_tokens ?? 0) +
        (paidResearchRequests + currentAudit) * (Math.max(4000, outputTokens) + 1024) +
        finalTokens <=
        config.agentMaxTotalTokens;
    return fits ? undefined : 'budget';
  };
  const publishSupplement = (data: Record<string, unknown>) =>
    emit('research_supplement', { ...data, at_ms: Date.now() });
  const recoveringSupplement = (state: State) => {
    if (!recoveryV2 || state.researchRecoveryAction !== 'research' || state.decision?.action !== 'dispatch')
      return undefined;
    const [stepId] = state.decision.task_ids;
    return state.researchSupplements?.find((item) => item.step_id === stepId);
  };
  type NodeInput = State & { stepId?: string; __span_id?: string };
  const wrap =
    (name: string, work: (state: NodeInput) => Promise<Partial<State>>) => async (state: NodeInput) => {
      signal.throwIfAborted();
      const current = await auth.identityByUserId(run.user_id);
      if (!current || current.space_id !== run.space_id)
        throw new AgentExecutionError('ACCESS_DENIED', '用户访问身份已失效');
      Object.assign(context, current);
      await repo.stage(id, generation, name);
      const span = startAgentSpan(environment(state), 'worker', name);
      try {
        const result = await work({ ...state, __span_id: span.span.span_id });
        await flush();
        signal.throwIfAborted();
        const failure = Object.values(result?.failures ?? {}).find(Boolean);
        span.finish(failure ? new AgentExecutionError(failure.code, failure.message) : undefined);
        return result;
      } catch (error) {
        span.finish(error);
        throw error;
      } finally {
        await repo.recordTraces(id, generation, run.payload.traces);
      }
    };
  const worker = async (
    state: State,
    step?: ExecutionPlan['steps'][number],
    executionLimit?: number,
    stepTurnLimit?: number,
  ) => {
    const b = await base(state),
      dependencies = await completed(state);
    const env = environment(state, !step);
    if (research && state.researchBrief) {
      const brief = await repo.artifact<ResearchBrief>(id, state.researchBrief);
      const supplement = step && state.researchSupplements?.find((item) => item.step_id === step.id);
      const width = step && state.decision?.action === 'dispatch' ? state.decision.task_ids.length : 1;
      const chapters = researchChapterCount(request, researchSkill!, brief);
      const baseAllowance = researchAllowance(budget, config, chapters, width, run.control?.research_mode === 'stop_search');
      env.researchAllowance = baseAllowance;
      if (adaptive) {
        const { searchWindowMs, ...allowed } = adaptiveAllowance(baseAllowance, config, {
          remainingTokens: config.agentMaxTotalTokens - (budget.charged_tokens ?? 0) - (budget.reserved_tokens ?? 0),
          remainingMs: deadline - Date.now(), chapters, width, turns: stepTurnLimit, estimate: turnEstimate(run.payload.traces),
        });
        env.researchAllowance = { ...allowed, searchUntil: Date.now() + searchWindowMs };
        const origin = step && state.researchSupplementOrigins?.[step.id];
        if (step && (origin || supplement) && allowed.searches) {
          const review = state.researchReview ? await repo.artifact<StoredResearchReview>(id, state.researchReview) : undefined;
          const history = state.researchSupplements ?? [];
          const stalled = stalledResearchQuestions(history, dependencies);
          const gained = new Set(history.flatMap(h => dependencies[h.step_id]?.searched_questions ?? []));
          const challenge = review?.challenges?.find(c => c.suggestion === 'research' && c.outcome?.status === 'researching');
          const targets = supplement?.question_ids ?? (challenge ? [challenge.question_id] : brief.questions.map(q => q.id));
          const questions = allocateQuestions({ brief, targets, review, outputs: Object.values(dependencies),
            stalled, gained, factual: origin?.trigger === 'verification', searches: allowed.searches });
          env.researchAllowance.questions = questions;
          if (!questions.length) env.researchAllowance = { searches: 0, reserve: config.agentFinalizationTokens, searchUntil: 0,
            reason: targets.every(id => stalled.has(id)) ? 'no_new_evidence' : 'questions_addressed' };
        }
      }
      if (supplement || !step || state.researchSupplementOrigins?.[step.id]) {
        env.priorSearches = [...new Set(Object.values(dependencies).flatMap(d => d.research_progress?.seen_queries ?? []))];
      }
      const { searches, reserve, reason } = env.researchAllowance;
      emit('research_budget', { task_id: step?.id ?? 'primary', searches, reserve, reason });
      env.research_brief = supplement ? focusResearchBrief(brief, supplement.question_ids) : brief;
    }
    env.knowledge_snapshot = b.knowledge_snapshot;
    const started = Date.now();
    const node = {
      node_id: step ? 'step:' + step.id : 'primary',
      capability: step?.capability ?? 'primary',
      depends_on: (step?.depends_on ?? Object.keys(dependencies)).map(key => 'step:' + key),
    };
    const tools = new Set<string>();
    emit('worker_progress', { ...node, status: 'running', at_ms: started });
    const execute = () => runtime.runWorker({
      task_id: step?.id ?? 'primary',
      role: step?.capability === 'read' ? 'reader' : step?.capability === 'search' ? 'researcher' : 'primary',
      environment: {
        ...env,
        emit(event, data) {
          if (event === 'tool_start' && typeof data.name === 'string')
            tools.add(data.name.startsWith('mcp__') ? 'mcp' : data.name);
          env.emit(event, data);
        },
        execution_limit: executionLimit,
        step_turn_limit: stepTurnLimit,
      },
      base: {
        ...b.context,
        query: env.request.query,
        clarification_answers: state.answers,
        ...(v2 && state.recoveryInstruction ? { recovery_instruction: state.recoveryInstruction } : {}),
        ...(state.plan ? { execution_plan: state.plan } : {}),
        ...(env.research_brief ? { research_brief: env.research_brief } : {}),
      },
      step,
      dependencies: step
        ? Object.fromEntries(step.depends_on.map((key) => [key, dependencies[key]!]))
        : dependencies,
    });
    try {
      const output = await execute();
      const { prompt_tokens, completion_tokens, tool_calls, model_requests } = output.usage;
      emit('worker_progress', { ...node, status: output.result.kind === 'clarification' ? 'waiting' : 'done',
        duration_ms: Date.now() - started, tools: [...tools], prompt_tokens, completion_tokens, tool_calls,
        model_requests, evidence_count: output.evidence.length, searches: output.research_progress?.searches,
        compactions: output.context_events?.filter(event => event.kind === 'compaction').length });
      return output;
    } catch (error) {
      emit('worker_progress', { ...node, status: 'failed', duration_ms: Date.now() - started,
        tools: [...tools], code: agentFailure(error).code });
      throw error;
    }
  };
  return {
    ...services,
    run,
    context,
    signal,
    id,
    generation,
    request,
    v2,
    research,
    reportFormatting,
    incremental,
    recoveryV2,
    correctionLimit,
    researchSkill,
    personal,
    budget,
    emit,
    environment,
    output,
    completed,
    base,
    saveResearchReview,
    publishVerification,
    supplementBlock,
    publishSupplement,
    recoveringSupplement,
    wrap,
    worker,
    flush,
  };
}

export type GraphRuntime = Awaited<ReturnType<typeof createGraphRuntime>>;
