import { AgentExecutionError } from '../agent-execution.js';
import { activeChallenge, finishChallenge, skipChallenge } from '../research-challenges.js';
import { RESEARCH_EXECUTION } from '../research-execution.js';
import { verificationRequestEstimate, type VerificationInput } from '../evidence-verification.service.js';
import { dependencyClosure } from '../step-versions.js';
import { researchChapterCount } from '../research-writing.service.js';
import {
  contentHash,
  questionsForFailedClaims,
  researchEvidenceKeys,
  stalledResearchQuestions,
  stopResearchSupplement,
  type ResearchBrief,
} from '../research-writing.js';
import { RESEARCH_RECOVERY_POLICY } from './graph-policy.js';
import {
  RESEARCH_BATCH_CHARS,
  type State,
  type StoredResearchReview,
  type StoredVerification,
} from './graph-state.js';
import { candidateEvidence, writingConstraints } from './candidate-evidence.js';
import { type GraphRuntime } from './graph-runtime.js';

type Dependencies = Pick<
  GraphRuntime,
  | 'id'
  | 'run'
  | 'generation'
  | 'request'
  | 'research'
  | 'reportFormatting'
  | 'incremental'
  | 'recoveryV2'
  | 'correctionLimit'
  | 'researchSkill'
  | 'emit'
  | 'environment'
  | 'output'
  | 'completed'
  | 'base'
  | 'saveResearchReview'
  | 'publishVerification'
  | 'supplementBlock'
  | 'publishSupplement'
  | 'wrap'
  | 'flush'
  | 'signal'
  | 'repo'
  | 'runtime'
  | 'supervisor'
  | 'verifier'
  | 'retrieval'
  | 'context'
  | 'researchWriter'
>;

export function createVerificationNodes(dependencies: Dependencies) {
  const {
    retrieval, context,
    id,
    run,
    generation,
    request,
    research,
    reportFormatting,
    incremental,
    recoveryV2,
    correctionLimit,
    researchSkill,
    emit,
    environment,
    output,
    completed,
    base,
    saveResearchReview,
    publishVerification,
    supplementBlock,
    publishSupplement,
    wrap,
    flush,
    signal,
    repo,
    runtime,
    supervisor,
    verifier,
    researchWriter,
  } = dependencies;
  return {
    research_brief: wrap('research_brief', async (state: State) => {
      const effective = environment(state).request,
        b = await base(state);
      const fingerprint = contentHash({
        plan: state.plan,
        query: effective.query,
        constraints: writingConstraints(b.context),
        skill: researchSkill,
        ...(incremental ? { execution: RESEARCH_EXECUTION.version } : {}),
      });
      const key = `research:brief:${fingerprint}`;
      let brief = await repo.optionalArtifact<ResearchBrief>(id, key);
      if (!brief) {
        brief = await researchWriter.brief(
          effective,
          state.plan!,
          researchSkill!,
          (messages, options) => runtime.turn(environment(state), messages, [], options),
          reportFormatting ? { templateInstructions: b.context.template?.instructions, incremental } : undefined,
        );
        await repo.saveArtifact(id, generation, key, brief);
      }
      await repo.saveDelivery(id, generation, { research_brief_key: key, research_workflow: true });
      emit('research_brief', { brief });
      return { researchBrief: key };
    }),
    verify_evidence: wrap('verify_evidence', async (state: State) => {
      const candidate = await output(state.reviewed),
        b = await base(state);
      const observed = candidateEvidence(candidate);
      const dependencies = await completed(state);
      const key = `verification:${state.candidateVersion}`;
      const saved = recoveryV2 ? await repo.optionalArtifact<StoredVerification>(id, key) : undefined;
      if (saved) {
        if (saved.research_review_key)
          await saveResearchReview(
            saved.research_review_key,
            await repo.artifact(id, saved.research_review_key),
          );
        return publishVerification(key, saved);
      }
      emit('verification', {
        status: state.correctionCount ? 'rechecking' : 'checking',
        candidate_version: state.candidateVersion,
      });
      const verificationInput: VerificationInput = {
        ...(research ? { batch_chars: RESEARCH_BATCH_CHARS, parallel_batches: incremental } : {}),
        candidate: candidate.result,
        candidate_version: state.candidateVersion,
        request: environment(state).request,
        plan: state.plan ?? undefined,
        constraints: writingConstraints(b.context),
        citations: observed.citations,
        evidence: observed.evidence,
        step_evidence: Object.fromEntries(
          Object.entries(dependencies).map(([key, value]) => [
            key,
            value.citations.map((citation) => citation.id),
          ]),
        ),
        step_findings: Object.fromEntries(
          Object.entries(dependencies).map(([key, value]) => [key, value.handoff]),
        ),
        signal,
      };
      const report = await verifier
        .verify(verificationInput, (messages, options) =>
          runtime.turn(environment(state, true), messages, [], options),
        )
        .catch(async (error) => {
          emit('verification', {
            status: 'incomplete',
            candidate_version: state.candidateVersion,
            message: error instanceof Error ? error.message : '证据核验未完成',
          });
          await flush();
          throw error;
        });
      let researchReview: string | undefined;
      let challengeOnly = false;
      let researchQuestionIds: string[] = [];
      if (research && state.researchReview) {
        let coverage = await repo.artifact<StoredResearchReview>(id, state.researchReview);
        const active = activeChallenge(coverage);
        const selected = coverage.candidate_version === 0 ? active : undefined;
        if (selected && !report.passed) {
          // A failed factual check owns the correction. Do not pass a speculative query into the writer.
          coverage = { ...coverage, deliverable: true, recovery: { action: 'none', instruction: '' },
            challenges: coverage.challenges?.map(c => c === selected ? skipChallenge(c, '优先修正事实核验发现的问题。') : c) };
          researchReview = state.researchReview + ':fact-priority';
          await saveResearchReview(researchReview, coverage);
        }
        const wantsResearch =
          report.recovery.action === 'research' || (report.passed && coverage.recovery.action === 'research');
        if (!recoveryV2 && wantsResearch && run.control?.research_mode === 'stop_search') {
          if (report.passed) {
            coverage = { ...coverage, ...stopResearchSupplement(coverage),
              challenges: coverage.challenges?.map(c => c === selected ? skipChallenge(c, '用户已停止检索。') : c) };
            researchReview = state.researchReview + ':user-stop';
            await saveResearchReview(researchReview, coverage);
          } else {
            report.recovery = { ...report.recovery, action: 'repair', instruction: '用户已停止检索。仅按现有依据修订，删除无据结论并标出缺口。' };
          }
        }
        if (recoveryV2 && (wantsResearch || coverage.completeness === 'partial')) {
          const brief = await repo.artifact<ResearchBrief>(id, state.researchBrief);
          const blocked = supplementBlock(
            state,
            researchChapterCount(request, researchSkill!, brief, candidate.result),
            verificationRequestEstimate(verificationInput, RESEARCH_BATCH_CHARS),
            false,
          );
          const stalled = stalledResearchQuestions(state.researchSupplements ?? [], dependencies);
          const unresolved = wantsResearch
            ? report.passed
              ? (coverage.recovery.question_ids ?? [])
              : questionsForFailedClaims(report, coverage)
            : coverage.items.filter((item) => item.status !== 'covered').map((item) => item.question_id);
          const withoutEvidence = unresolved.filter((question) => stalled.has(question));
          const skipReason =
            unresolved.length && withoutEvidence.length === unresolved.length ? 'no_new_evidence' : blocked;
          if (unresolved.length && skipReason)
            publishSupplement({
              id: `skip:${state.candidateVersion}`,
              status: 'skipped',
              reason: skipReason,
              question_ids: unresolved,
            });
          if (wantsResearch && report.passed) {
            researchQuestionIds = blocked
              ? []
              : coverage.recovery.question_ids!.filter((question) => !stalled.has(question));
            const targets = researchQuestionIds;
            if (!targets.length) {
              const reason = skipReason === 'user_stop' ? '用户已停止检索。' : skipReason === 'budget'
                ? '剩余预算不足以补查并复验。' : '已达到补查限制或未获得新证据。';
              coverage = { ...coverage, ...stopResearchSupplement(coverage),
                challenges: coverage.challenges?.map(c => c === selected ? skipChallenge(c, reason) : c) };
            } else {
              const instruction = selected && selected.suggestion === 'research' ? coverage.recovery.instruction :
                brief.questions
                  .filter((question) => targets.includes(question.id))
                  .map(
                    (question) =>
                      `${question.id} ${question.text}：${coverage.items.find((item) => item.question_id === question.id)!.reason}`,
                  )
                  .join('\n') + '\n仍缺资料或存在分歧时，在对应问题处逐项说明。';
              coverage = {
                ...coverage,
                recovery: { action: 'research', instruction, question_ids: targets },
              };
            }
            // Artifact keys are immutable. Publish the applied decision under a separate key.
            researchReview = `${state.researchReview}:decision:${contentHash(coverage.recovery)}`;
            await saveResearchReview(researchReview, coverage);
          } else if (wantsResearch) {
            researchQuestionIds =
              !blocked && !state.trace.supplement_count ? questionsForFailedClaims(report, coverage) : [];
            if (!researchQuestionIds.length)
              report.recovery = {
                ...report.recovery,
                action: 'repair',
                instruction: `${report.recovery.instruction}\n补查不可用。按现有证据更正或移除未核实结论，逐项说明剩余缺口。`,
              };
          }
        }
        if (report.passed && active && coverage.challenges && researchSkill?.skill.revision === 3) {
          const starting = selected && selected.suggestion === coverage.recovery.action;
          if (starting || (coverage.candidate_version > 0 && coverage.deliverable)) {
            const challenges = coverage.challenges.map(c => {
              if (c !== active) return c;
              if (!starting) return finishChallenge(c, coverage, candidate, report);
              const search = c.suggestion === 'research';
              return { ...c, outcome: { status: search ? 'researching' as const : 'reviewing' as const,
                reason: search ? '已安排反证补查。' : '已安排核对原文与建议。', candidate_version: 0 } };
            });
            const { challenge_verdict: _proposal, ...rest } = coverage;
            coverage = { ...rest, challenges };
            researchReview = `research:outcome:${state.candidateVersion}:${contentHash(coverage)}`;
            await saveResearchReview(researchReview, coverage);
          }
        }
        if (report.passed && !coverage.deliverable) {
          challengeOnly = Boolean(selected && selected.suggestion === coverage.recovery.action);
          report.passed = false;
          report.recovery = {
            action: coverage.recovery.action === 'none' ? 'repair' : coverage.recovery.action,
            claim_ids: [],
            step_ids: [],
            instruction: coverage.recovery.instruction || '补全未覆盖问题或明确说明资料不足。',
            ...(coverage.recovery.question ? { question: coverage.recovery.question } : {}),
          };
        }
      }
      const result = {
        ...report,
        ...(challengeOnly ? { challenge_only: true as const } : {}),
        ...(researchReview ? { research_review_key: researchReview } : {}),
        ...(researchQuestionIds.length ? { research_question_ids: researchQuestionIds } : {}),
      };
      await repo.saveArtifact(id, generation, key, result);
      if (research && result.passed) {
        const supported = new Set(result.claims.filter(c => c.status === 'supported').flatMap(c => c.citation_ids));
        retrieval.markSupportedEvidence(context, new Set(observed.citations.filter(c =>
          c.kind === 'document' && supported.has(c.id)).map(c => c.id)));
      }
      return publishVerification(key, result);
    }),
    recover_candidate: wrap('recover_candidate', async (state: State) => {
      const report = await repo.artifact<StoredVerification>(id, state.verification);
      // A stop can arrive between checkpoints. Only an optional search on an already verified draft may be skipped.
      if (report.challenge_only && report.recovery.action === 'research' && run.control?.research_mode === 'stop_search') {
        const coverage = await repo.artifact<StoredResearchReview>(id, state.researchReview);
        const stopped = stopResearchSupplement(coverage);
        if (stopped.deliverable) {
          const reviewKey = state.researchReview + ':user-stop';
          await saveResearchReview(reviewKey, { ...coverage, ...stopped,
            challenges: coverage.challenges?.map(c => c.suggestion === 'research' ? skipChallenge(c, '用户已停止检索。') : c) });
          const key = state.verification + ':user-stop';
          const verified: StoredVerification = {
            candidate_version: report.candidate_version, claims: report.claims, passed: true, research_review_key: reviewKey,
            recovery: { action: 'none', step_ids: [], claim_ids: [], instruction: '' },
          };
          await repo.saveArtifact(id, generation, key, verified);
          return publishVerification(key, verified);
        }
      }
      if (state.correctionCount >= correctionLimit)
        throw new AgentExecutionError(
          'AGENT_REVIEW_FAILED',
          recoveryV2
            ? '研究报告在纠错额度内仍未通过核验，请补充资料或调整要求'
            : '证据问题在一次纠错后仍未通过核验，请调整要求',
        );
      const candidateVersion = state.candidateVersion + 1;
      const common = {
        correctionCount: state.correctionCount + 1,
        candidateVersion,
        recoveryInstruction: report.recovery.instruction,
        ...(recoveryV2 ? { researchRecoveryAction: report.recovery.action } : {}),
      };
      if (report.recovery.action === 'research' && run.control?.research_mode === 'stop_search') {
        report.recovery = { ...report.recovery, action: 'repair', instruction: '用户已停止检索，仅按已有证据修订并说明缺口。' };
        common.researchRecoveryAction = 'repair';
        common.recoveryInstruction = report.recovery.instruction;
      }
      const targets = recoveryV2 ? report.research_question_ids : undefined;
      if (report.recovery.action === 'clarify')
        return {
          ...common,
          questions: {
            verification: { question: report.recovery.question || report.recovery.instruction, choices: [] },
          },
        };
      if (
        research &&
        (['none', 'repair'].includes(report.recovery.action) ||
          (report.recovery.action === 'research' &&
            ((!targets?.length && state.trace.supplement_count) ||
              state.steps.length >= supervisor.maxPlanSteps())))
      ) {
        if (report.recovery.action === 'research') {
          report.recovery.action = 'repair';
          report.recovery.instruction += ' 补查额度已使用，仅根据现有证据修订并逐项说明仍缺资料的部分。';
        }
        const candidate = await output(state.reviewed);
        const revised = await researchWriter.repair(
          environment(state, true).request,
          await repo.artifact<ResearchBrief>(id, state.researchBrief),
          candidate,
          { evidence: report, coverage: await repo.artifact(id, state.researchReview) },
          (messages, options) => runtime.turn(environment(state, true), messages, [], options),
        );
        const key = `primary:v2:${candidateVersion}`;
        await repo.saveArtifact(id, generation, key, { ...candidate, result: revised });
        const reportKey = `${state.verification}:repair`;
        await repo.saveArtifact(id, generation, reportKey, report);
        return {
          ...common,
          primary: key,
          verification: reportKey,
          ...(recoveryV2 ? { researchRecoveryAction: 'repair' as const } : {}),
        };
      }
      if (report.recovery.action === 'repair' || report.recovery.action === 'none') {
        const candidate = await output(state.reviewed),
          b = await base(state);
        const observed = candidateEvidence(candidate);
        const revised = await verifier
          .repair(
            {
              candidate: candidate.result,
              candidate_version: state.candidateVersion,
              request: environment(state).request,
              plan: state.plan ?? undefined,
              constraints: writingConstraints(b.context),
              citations: observed.citations,
              evidence: observed.evidence,
              signal,
            },
            report,
            (messages, options) => runtime.turn(environment(state, true), messages, [], options),
          )
          .catch(async (error) => {
            emit('verification', {
              status: 'incomplete',
              candidate_version: state.candidateVersion,
              message: error instanceof Error ? error.message : '候选修复未完成',
            });
            await flush();
            throw error;
          });
        const key = `reviewed:v2:${candidateVersion}`;
        await repo.saveArtifact(id, generation, key, {
          ...candidate,
          result: revised,
          candidate_version: candidateVersion,
        });
        return { ...common, reviewed: key };
      }
      const done = await completed(state);
      if (report.recovery.action === 'research') {
        const cap = targets?.length ? RESEARCH_RECOVERY_POLICY.supplement_limit : 1;
        if (state.trace.supplement_count >= cap || state.steps.length >= supervisor.maxPlanSteps())
          throw new AgentExecutionError('AGENT_REVIEW_FAILED', '补充研究额度已使用，请补充资料后重新生成');
        let stepId = `verification_research_${recoveryV2 ? candidateVersion : state.planVersion}`;
        while (recoveryV2 && state.steps.some((step) => step.id === stepId)) stepId += '_';
        const step = {
          id: stepId,
          capability: 'search' as const,
          description: report.recovery.instruction,
          depends_on: Object.keys(done),
        };
        const trace = { ...state.trace, supplement_count: state.trace.supplement_count + 1 };
        const priorEvidence = research
          ? [
              ...new Set(
                [...Object.values(done), await output(state.reviewed)].flatMap((value) =>
                  researchEvidenceKeys(value),
                ),
              ),
            ]
          : [];
        return {
          ...common,
          trace,
          steps: [...state.steps, step],
          ...(research
            ? {
                researchSupplementOrigins: {
                  [step.id]: {
                    trigger: report.recovery.claim_ids.length ? 'verification' : 'coverage',
                    ...(targets?.length ? {} : { prior_evidence: priorEvidence }),
                  },
                },
              }
            : {}),
          ...(targets?.length
            ? {
                decision: { action: 'dispatch' as const, task_ids: [step.id] },
                researchSupplements: [
                  ...(state.researchSupplements ?? []),
                  { step_id: step.id, question_ids: targets, prior_evidence: priorEvidence },
                ],
              }
            : {}),
          plan: state.plan ?? { goal: request.query, outline: [], constraints: [], steps: [step] },
        };
      }
      const invalidated = dependencyClosure(state.steps, report.recovery.step_ids);
      if (!invalidated.length)
        throw new AgentExecutionError('AGENT_REVIEW_FAILED', '无法定位需要重新执行的步骤');
      const replanning = {
        invalidated_steps: invalidated,
        reused_steps: Object.keys(done).filter((key) => !invalidated.includes(key)),
        plan_version: state.planVersion + 1,
      };
      emit('replanning', replanning);
      await repo.saveDelivery(id, generation, { replanning });
      return {
        ...common,
        planVersion: state.planVersion + 1,
        invalidated: Object.fromEntries(invalidated.map((key) => [key, true])),
      };
    }),
  };
}
