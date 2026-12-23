import { recoveryPolicy } from '../research-policy.js';
import { BadRequestException } from '@nestjs/common';
import { interrupt } from '@langchain/langgraph';
import { type WorkerOutput } from '../agent-runtime.types.js';
import { type RunCommand } from './agent-run.repository.js';
import { agentFailure, AgentExecutionError } from '../agent-execution.js';
import { activeStepOutputs, stepArtifactKey, stepFingerprint } from '../step-versions.js';
import { researchChapterCount } from '../research-writing.service.js';
import { researchEvidenceKeys, type ResearchBrief } from '../research-writing.js';
import { SUPPLEMENT_TURNS, type State } from './graph-state.js';
import { type GraphRuntime } from './graph-runtime.js';

type Dependencies = Pick<
  GraphRuntime,
  | 'id'
  | 'run'
  | 'generation'
  | 'request'
  | 'v2'
  | 'research'
  | 'recoveryV2'
  | 'researchSkill'
  | 'budget'
  | 'emit'
  | 'environment'
  | 'completed'
  | 'supplementBlock'
  | 'publishSupplement'
  | 'wrap'
  | 'worker'
  | 'signal'
  | 'repo'
  | 'supervisor'
  | 'config'
>;

export function createExecutionNodes(dependencies: Dependencies) {
  const {
    id,
    run,
    generation,
    request,
    v2,
    research,
    recoveryV2,
    researchSkill,
    budget,
    emit,
    environment,
    completed,
    supplementBlock,
    publishSupplement,
    wrap,
    worker,
    signal,
    repo,
    supervisor,
    config,
  } = dependencies;
  return {
    decide_next: wrap('decide_next', async (state: State) => {
      const done = await completed(state),
        pending = new Set(state.steps.filter((s) => !done[s.id]).map((s) => s.id));
      const ready = state.steps.filter((s) => pending.has(s.id) && s.depends_on.every((key) => done[key]));
      if (pending.size && !ready.length) throw new BadRequestException('无法满足计划依赖');
      const trace = structuredClone(state.trace);
      const brief =
        recoveryV2 && state.researchBrief
          ? await repo.artifact<ResearchBrief>(id, state.researchBrief)
          : undefined;
      const researchSupplementQuestions =
        brief &&
        !supplementBlock(
          state,
          researchChapterCount(request, researchSkill!, brief),
          1,
          false,
          2,
          3 * pending.size,
        )
          ? brief.questions.map(({ id, text }) => ({ id, text }))
          : [];
      const decision = await supervisor.decide(
        {
          environment: environment(state),
          plan: state.plan!,
          completed: done,
          ...(recoveryV2 || run?.control?.research_mode === 'stop_search' ? { researchSupplementQuestions } : {}),
          trace,
          execute: async () => {
            throw new Error('图节点负责步骤执行');
          },
        },
        state.steps,
        pending,
        ready,
      );
      if (decision.action === 'supplement') {
        let supplementId = 'supplement';
        while (state.steps.some((step) => step.id === supplementId)) supplementId += '_';
        const step = {
          id: supplementId,
          capability: 'search' as const,
          description: decision.instruction,
          depends_on: decision.depends_on,
        };
        const priorEvidence =
          research || decision.question_ids
            ? [...new Set(Object.values(done).flatMap((value) => researchEvidenceKeys(value)))]
            : [];
        trace.supplement_count++;
        return {
          trace,
          steps: [...state.steps, step],
          decision: { action: 'dispatch', task_ids: [step.id] },
          ...(research
            ? {
                researchSupplementOrigins: {
                  [step.id]: {
                    trigger: 'supervisor',
                    ...(decision.question_ids ? {} : { prior_evidence: priorEvidence }),
                  },
                },
              }
            : {}),
          ...(decision.question_ids
            ? {
                researchSupplements: [
                  ...(state.researchSupplements ?? []),
                  {
                    step_id: step.id,
                    question_ids: decision.question_ids,
                    prior_evidence: priorEvidence,
                  },
                ],
              }
            : {}),
        };
      }
      if (decision.action === 'clarify')
        return {
          trace,
          decision,
          questions: {
            supervisor: {
              question: decision.question,
              choices: decision.choices,
            },
          },
        };
      return { trace, decision };
    }),
    execute_step: wrap('execute_step', async (state) => {
      const step = state.steps.find((s) => s.id === state.stepId);
      if (!step) throw new BadRequestException('执行步骤不在当前计划中');
      const supplement = state.researchSupplements?.find((item) => item.step_id === step.id);
      const origin = state.researchSupplementOrigins?.[step.id];
      const round = origin
        ? {
            id: step.id,
            trigger: origin.trigger,
            round:
              state.steps
                .filter((item) => state.researchSupplementOrigins[item.id])
                .findIndex((item) => item.id === step.id) + 1,
            question_ids: supplement?.question_ids ?? [],
          }
        : undefined;
      const remaining = state.steps.filter(
        (s) =>
          !Object.hasOwn(
            v2
              ? activeStepOutputs(
                  state.steps,
                  state.outputs,
                  Object.keys(state.invalidated ?? {}).filter((key) => state.invalidated[key]),
                  state.base,
                )
              : state.outputs,
            s.id,
          ),
      ).length;
      const size = state.decision?.action === 'dispatch' ? state.decision.task_ids.length : 1;
      const repairReserve = state.trace.repair_count === 0 ? 1 : 0;
      const limit = config.agentMaxToolCalls - 3 - repairReserve - 3 * (remaining - size);
      const turns = Math.min(
        research &&
          step.capability === 'search' &&
          !state.researchSupplements?.some((item) => item.step_id === step.id)
          ? 8
          : SUPPLEMENT_TURNS,
        Math.floor((limit - budget.execution_turns) / size),
      );
      if (turns < 1) {
        if (round) publishSupplement({ ...round, round: undefined, status: 'skipped', reason: 'budget' });
        throw new BadRequestException('剩余执行预算不足');
      }
      if (round) publishSupplement({ ...round, status: 'running' });
      emit('step', {
        id: step.id,
        description: step.description,
        status: 'running',
      });
      let result: WorkerOutput;
      try {
        result = await worker(state, step, limit, turns);
      } catch (error) {
        signal.throwIfAborted();
        const failure = agentFailure(error);
        if (round)
          publishSupplement({
            ...round,
            status: 'failed',
            ...(failure.code === 'AGENT_BUDGET_EXCEEDED' ? { reason: 'budget' } : {}),
          });
        emit('step', {
          id: step.id,
          description: step.description,
          status: 'failed',
        });
        return {
          failures: {
            [step.id]: {
              ...failure,
              ...recoveryPolicy(failure.code, failure.retryable),
              message: error instanceof Error ? error.message : '步骤执行失败',
            },
          },
        };
      }
      if (result.result.kind === 'clarification') {
        if (round) publishSupplement({ ...round, status: 'waiting' });
        return { questions: { [step.id]: result.result } };
      }
      if (result.result.kind !== 'answer') throw new BadRequestException('步骤交付类型无效');
      const previousOutput = Object.hasOwn(state.outputs, step.id) ? state.outputs[step.id] : undefined;
      const version = typeof previousOutput === 'object' ? previousOutput.version + 1 : 1;
      const key = v2 ? stepArtifactKey(step.id, version) : `step:${step.id}`;
      await repo.saveArtifact(id, generation, key, result);
      if (round) {
        const previous = new Set(supplement?.prior_evidence ?? origin?.prior_evidence ?? []);
        const hasNewEvidence = (question?: string) =>
          researchEvidenceKeys(result, question).some((value) => !previous.has(value));
        const checked = round.question_ids.filter(q => !result.searched_questions || result.searched_questions.includes(q));
        const questions = checked.map((question_id) => ({
          question_id,
          new_evidence: hasNewEvidence(question_id),
        }));
        const hasEvidence = questions.length
          ? questions.some((question) => question.new_evidence)
          : hasNewEvidence();
        publishSupplement({
          ...round,
          status: 'done',
          reason: hasEvidence ? 'new_evidence' : 'no_new_evidence',
          questions,
          searches: result.research_progress?.searches,
          search_stop: result.research_progress?.stop_reason,
        });
      }
      emit('step', {
        id: step.id,
        description: step.description,
        status: 'done',
      });
      return {
        outputs: {
          [step.id]: v2
            ? {
                artifact_key: key,
                version,
                input_fingerprint: stepFingerprint(
                  step,
                  activeStepOutputs(
                    state.steps,
                    state.outputs,
                    Object.keys(state.invalidated ?? {}).filter((item) => state.invalidated[item]),
                  ),
                  state.base,
                ),
              }
            : key,
        },
        ...(v2 ? { invalidated: { [step.id]: false } } : {}),
      };
    }),
    after_batch: (state: State) => {
      const failures = Object.entries(state.failures).filter(([, value]) => value);
      const fatal = failures.find(([, value]) => !value!.retryable);
      if (fatal) throw new AgentExecutionError(fatal[1]!.code, fatal[1]!.message);
      if (failures.length) {
        // Barrier: all sibling writes are checkpointed before asking to retry failed steps.
        const command = interrupt({
          type: 'retry',
          failures: failures.map(([step_id, error]) => ({
            step_id,
            ...error,
          })),
        }) as RunCommand;
        if (command.action !== 'continue') throw new BadRequestException('请继续原任务');
        return {
          failures: Object.fromEntries(failures.map(([key]) => [key, null])),
        };
      }
      return {};
    },
  };
}
