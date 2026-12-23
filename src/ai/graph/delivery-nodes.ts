import { type WorkerOutput } from '../agent-runtime.types.js';
import { verificationRequestEstimate } from '../evidence-verification.service.js';
import { activeStepOutputs } from '../step-versions.js';
import { researchChapterCount } from '../research-writing.service.js';
import {
  contentHash,
  stalledResearchQuestions,
  type ResearchBrief,
} from '../research-writing.js';
import { RESEARCH_BATCH_CHARS, type State, type StoredResearchReview } from './graph-state.js';
import { candidateEvidence } from './candidate-evidence.js';
import { type GraphRuntime } from './graph-runtime.js';

import { supplementGain } from '../research-policy.js';
import { checkComparison } from '../research-comparison.js';
import { activeChallenge, planChallenge } from '../research-challenges.js';

type Dependencies = Pick<
  GraphRuntime,
  | 'id'
  | 'generation'
  | 'request'
  | 'v2'
  | 'research'
  | 'incremental'
  | 'recoveryV2'
  | 'researchSkill'
  | 'budget'
  | 'emit'
  | 'environment'
  | 'output'
  | 'completed'
  | 'base'
  | 'saveResearchReview'
  | 'supplementBlock'
  | 'wrap'
  | 'worker'
  | 'run'
  | 'context'
  | 'signal'
  | 'repo'
  | 'documentAgent'
  | 'runtime'
  | 'supervisor'
  | 'researchWriter'
>;

export function createDeliveryNodes(dependencies: Dependencies) {
  const {
    id,
    generation,
    request,
    v2,
    research,
    incremental,
    recoveryV2,
    researchSkill,
    budget,
    emit,
    environment,
    output,
    completed,
    base,
    saveResearchReview,
    supplementBlock,
    wrap,
    worker,
    run,
    context,
    signal,
    repo,
    documentAgent,
    runtime,
    supervisor,
    researchWriter,
  } = dependencies;
  return {
    compose: wrap('compose', async (state: State) => {
      let result = await worker(state);
      if (result.result.kind === 'clarification') return { questions: { primary: result.result } };
      if (research) {
        const dependencies = await completed(state);
        const notes = Object.entries(dependencies).flatMap(([task_id, output]) =>
          (output.research_notes ?? []).map((note) => ({ ...note, task_id })),
        );
        const source_keys = Object.values(
          activeStepOutputs(
            state.steps,
            state.outputs,
            Object.keys(state.invalidated ?? {}).filter((key) => state.invalidated[key]),
            state.base,
          ),
        );
        const noteArtifact = { notes, source_keys };
        const notesKey = `research:notes:${contentHash(noteArtifact)}`;
        await repo.saveArtifact(id, generation, notesKey, noteArtifact);
        await repo.saveDelivery(id, generation, { research_notes_key: notesKey });
        result = await researchWriter.chapters({
          incremental,
          request: environment(state, true).request,
          skill: researchSkill!,
          brief: await repo.artifact<ResearchBrief>(id, state.researchBrief),
          candidate: result,
          turn: (messages, options) =>
            runtime.turn(
              options.trace_name === 'research_section'
                ? { ...environment(state, true), task_id: 'research_writer' }
                : environment(state, true),
              messages,
              [],
              options,
            ),
          preview: (evidence, goal) => runtime.evidencePreview(evidence, goal),
          load: (key) => repo.optionalArtifact(id, key),
          save: (key, value) => repo.saveArtifact(id, generation, key, value),
          emit,
          signal,
        });
      }
      const key = v2 ? `primary:v2:${state.candidateVersion}` : `primary:${run.execution_generation}`;
      await repo.saveArtifact(id, generation, key, result);
      return { primary: key };
    }),
    review_candidate: wrap('review_candidate', async (state: State) => {
      const result = await output(state.primary),
        b = await base(state);
      const observed = v2 ? candidateEvidence(result) : result;
      if (research) {
        const reportKey = `research:coverage:${state.candidateVersion}`;
        const reviewedKey = `reviewed:v2:${state.candidateVersion}`;
        const saved = recoveryV2
          ? await repo.optionalArtifact<StoredResearchReview>(id, reportKey)
          : undefined;
        if (saved) {
          await saveResearchReview(reportKey, saved);
          await repo.saveArtifact(id, generation, reviewedKey, {
            ...result,
            candidate_version: state.candidateVersion,
          });
          return { reviewed: reviewedKey, researchReview: reportKey };
        }
        const brief = await repo.artifact<ResearchBrief>(id, state.researchBrief);
        const dependencies = await completed(state);
        const previous =
          state.researchReview
            ? await repo.artifact<StoredResearchReview>(id, state.researchReview)
            : undefined;
        const stalled = stalledResearchQuestions(state.researchSupplements ?? [], dependencies);
        const comparison = researchSkill?.skill.skill_id === 'builtin-technical-comparison';
        const challengeSelection = comparison && [2, 3].includes(researchSkill.skill.revision) && state.candidateVersion === 0 &&
          (result.result.kind === 'document' || result.result.kind === 'answer');
        const history = previous?.challenges && previous.candidate_version < state.candidateVersion ? previous : undefined;
        const followUp = comparison && researchSkill.skill.revision === 3 ? activeChallenge(history) : undefined;
        const blocked = (recoveryV2 || challengeSelection) && supplementBlock(
          state,
          researchChapterCount(request, researchSkill!, brief, result.result),
          verificationRequestEstimate(
            {
              candidate: result.result,
              candidate_version: state.candidateVersion,
              request: environment(state).request,
              citations: observed.citations,
              evidence: observed.evidence,
            },
            RESEARCH_BATCH_CHARS,
          ),
          true,
        );
        const eligibleQuestionIds = (recoveryV2 || challengeSelection) && !blocked
            ? brief.questions.filter((question) => !stalled.has(question.id)).map((question) => question.id)
            : [];
        const canResearch = run.control?.research_mode === 'stop_search' ? false : recoveryV2
          ? eligibleQuestionIds.length > 0
          : !state.correctionCount &&
            !state.trace.supplement_count &&
            state.steps.length < supervisor.maxPlanSteps();
        const report = await researchWriter.review(
          brief,
          result,
          dependencies,
          state.candidateVersion,
          canResearch,
          (messages, options) => runtime.turn(environment(state, true), messages, [], options),
          recoveryV2
            ? {
                eligibleQuestionIds,
                actionTaken: state.researchRecoveryAction,
                previous: previous?.candidate_version === state.candidateVersion ? undefined : previous,
              }
            : undefined,
          challengeSelection,
          followUp,
        );
        const checked = comparison
          ? checkComparison(researchSkill.inputs, result, report) : report;
        const hasSources = Boolean(request.knowledge_scope || request.allow_web || request.references.length);
        const skipReason = run.control?.research_mode === 'stop_search' ? '用户已停止检索。'
          : blocked === 'budget' ? '剩余预算不足以补查并复验。'
          : blocked === 'round_limit' || (!canResearch && state.trace.supplement_count) ? '已达到补查上限。' : undefined;
        const planned = planChallenge(checked, canResearch && hasSources && eligibleQuestionIds.length > 0,
          recoveryV2 ? eligibleQuestionIds : undefined, skipReason);
        // Revision 2 never asks for a final verdict. Retain its original suggestion-only display.
        if (researchSkill?.skill.revision === 2 && planned.challenges)
          planned.challenges = planned.challenges.map(({ outcome: _outcome, ...challenge }) => challenge);
        await saveResearchReview(reportKey, {
          ...planned,
          ...(history ? { challenges: history.challenges } : {}),
          gain: supplementGain(previous, checked),
          source_keys: [
            // Earlier review excerpts remain subject to the original sources' access checks.
            ...(history?.challenges?.length ? history.source_keys : []),
            state.primary,
            ...Object.values(
              activeStepOutputs(
                state.steps,
                state.outputs,
                Object.keys(state.invalidated ?? {}).filter((key) => state.invalidated[key]),
                state.base,
              ),
            ),
          ],
        });
        await repo.saveArtifact(id, generation, reviewedKey, {
          ...result,
          candidate_version: state.candidateVersion,
        });
        return { reviewed: reviewedKey, researchReview: reportKey };
      }
      const review = await documentAgent.reviewCandidate(
        result.result,
        environment(state, true),
        b.context,
        state.plan ?? undefined,
        new Map(observed.citations.map((c) => [c.id, c])),
        new Map(observed.evidence),
        run,
      );
      const key = v2 ? `reviewed:v2:${state.candidateVersion}` : `reviewed:${run.execution_generation}`;
      await repo.saveArtifact(id, generation, key, {
        ...result,
        result: review.candidate,
        reflection: run.payload.reflection,
        candidate_version: v2 ? state.candidateVersion : review.revised ? 1 : 0,
      });
      return { reviewed: key };
    }),
    deliver: wrap('deliver', async (state: State) => {
      const result = await repo.artifact<WorkerOutput & { reflection: unknown; candidate_version: number }>(
        id,
        state.reviewed,
      );
      const dependencies = await completed(state),
        b = await base(state);
      const all = [...Object.values(dependencies), result];
      const proofs = new Map(all.flatMap((o) => o.wiki_reads ?? []).map((p) => [p.wiki_id, p]));
      run.payload.reflection = result.reflection;
      run.payload.supervisor = state.trace;
      const effective = environment(state, true).request;
      for await (const event of documentAgent.finishCandidate({
        candidate: result.result,
        candidateVersion: result.candidate_version,
        request: effective,
        context,
        signal,
        external: signal,
        run,
        citations: new Map(result.citations.map((c) => [c.id, c])),
        readRegions: new Set(result.read_region_ids),
        coverageRegions: new Set(all.flatMap((o) => o.read_region_ids)),
        selectionRead: result.selection_read,
        wikiProofs: proofs,
        wikiKnowledge: b.knowledge_snapshot,
        usage: budget,
        budget,
        now: Date.now() - run.active_ms,
        emit: (event, data) => ({
          event,
          data: { ...data, run_id: id, seq: 0 },
        }),
        saveRun: async (record) => {
          await repo.saveDelivery(id, generation, record.payload);
        },
      }))
        emit(event.event, event.data);
      return { finalStatus: run.status };
    }),
  };
}
