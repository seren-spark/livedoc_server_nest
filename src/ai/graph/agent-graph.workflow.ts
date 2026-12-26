import { Injectable } from '@nestjs/common';
import { StateGraph, START, END, Send } from '@langchain/langgraph';
import { AppConfig } from '../../config/app-config.js';
import { RetrievalService } from '../../retrieval/retrieval.service.js';
import type { AccessContext } from '../../common/types.js';
import { DocumentAgentService } from '../document-agent.service.js';
import { AgentRuntimeService } from '../agent-runtime.service.js';
import { AgentSupervisorService } from '../agent-supervisor.service.js';
import { AgentSettingsService } from '../agent-settings.service.js';
import { WikiService } from '../../wiki/wiki.service.js';
import { AgentRunRepository, type GraphRun } from './agent-run.repository.js';
import { MySqlCheckpointSaver } from './mysql-checkpoint-saver.js';
import { AuthService } from '../../auth/auth.service.js';
import { EvidenceVerificationService, type VerificationReport } from '../evidence-verification.service.js';
import { ResearchWritingService } from '../research-writing.service.js';
import { GraphState, type State } from './graph-state.js';
import {
  afterPreparation,
  afterPlanning,
  afterConstraints,
  afterBatch,
  afterRecovery,
} from './graph-routing.js';
import { createGraphRuntime } from './graph-runtime.js';
import { createPlanningNodes } from './planning-nodes.js';
import { createExecutionNodes } from './execution-nodes.js';
import { createDeliveryNodes } from './delivery-nodes.js';
import { createVerificationNodes } from './verification-nodes.js';

export { needsPlanApproval, constraintContinuation } from './graph-routing.js';

@Injectable()
export class AgentGraphWorkflow {
  private readonly verification = new EvidenceVerificationService();
  private readonly research = new ResearchWritingService();
  constructor(
    private readonly repository: AgentRunRepository,
    private readonly document: DocumentAgentService,
    private readonly runtime: AgentRuntimeService,
    private readonly supervisor: AgentSupervisorService,
    private readonly settings: AgentSettingsService,
    private readonly wiki: WikiService,
    private readonly config: AppConfig,
    private readonly auth: AuthService,
    private readonly retrieval: RetrievalService,
  ) {}

  async build(run: GraphRun, context: AccessContext, signal: AbortSignal, deadline?: number) {
    const runtime = await createGraphRuntime(
      {
        verifier: this.verification,
        researchWriter: this.research,
        repo: this.repository,
        documentAgent: this.document,
        runtime: this.runtime,
        supervisor: this.supervisor,
        settings: this.settings,
        wiki: this.wiki,
        config: this.config,
        auth: this.auth,
        retrieval: this.retrieval,
      },
      run,
      context,
      signal,
      deadline,
    );
    const { repo, id, generation, v2, research, recoveringSupplement, flush } = runtime;
    const planning = createPlanningNodes(runtime);
    const execution = createExecutionNodes(runtime);
    const delivery = createDeliveryNodes(runtime);
    const verification = createVerificationNodes(runtime);

    const builder = new StateGraph(GraphState)
      .addNode('prepare', planning.prepare)
      .addNode('make_plan', planning.make_plan)
      // Keep interrupt outside generic catches; resuming reruns only this side-effect-free node.
      .addNode('review_plan', planning.review_plan)
      .addNode('decide_next', execution.decide_next)
      .addNode('execute_step', execution.execute_step)
      .addNode('after_batch', execution.after_batch)
      .addNode('clarify', planning.clarify)
      .addNode('update_constraints', planning.update_constraints)
      .addNode('compose', delivery.compose)
      .addNode('review_candidate', delivery.review_candidate)
      .addNode('deliver', delivery.deliver)
      .addEdge(START, 'prepare')
      .addConditionalEdges('prepare', (s) => afterPreparation(s, research))
      .addConditionalEdges('make_plan', (s) => afterPlanning(s, research))
      .addEdge('review_plan', 'update_constraints')
      .addConditionalEdges('update_constraints', (s) => afterConstraints(s, research))
      .addConditionalEdges('decide_next', (s) =>
        s.decision?.action === 'dispatch'
          ? s.decision.task_ids.map((stepId) => new Send('execute_step', { ...s, stepId }))
          : s.decision?.action === 'clarify'
            ? 'clarify'
            : 'compose',
      )
      .addEdge('execute_step', 'after_batch')
      .addConditionalEdges('after_batch', (s) => afterBatch(s, recoveringSupplement(s)))
      .addEdge('clarify', 'update_constraints')
      .addConditionalEdges('compose', (s) =>
        Object.values(s.questions).some(Boolean) ? 'clarify' : 'review_candidate',
      )
      .addEdge('deliver', END);
    if (v2) {
      if (research)
        builder
          .addNode('research_brief', verification.research_brief)
          .addConditionalEdges('research_brief', (s) =>
            s.needsApproval && !s.approved ? 'review_plan' : 'decide_next',
          );
      builder
        .addNode('verify_evidence', verification.verify_evidence)
        .addNode('recover_candidate', verification.recover_candidate)
        .addConditionalEdges('review_candidate', () => 'verify_evidence')
        .addConditionalEdges('verify_evidence', async (state: State) => {
          const report = await repo.artifact<VerificationReport>(id, state.verification);
          return report.passed ? 'deliver' : 'recover_candidate';
        })
        .addConditionalEdges('recover_candidate', async (state: State) => {
          if (Object.values(state.questions).some(Boolean)) return 'clarify';
          const supplement = recoveringSupplement(state);
          if (supplement) return new Send('execute_step', { ...state, stepId: supplement.step_id });
          const report = await repo.artifact<VerificationReport>(id, state.verification);
          if (report.passed) return 'deliver';
          return afterRecovery(report.recovery.action, research, state.steps.length > 0);
        });
    } else builder.addEdge('review_candidate', 'deliver');
    const saver = new MySqlCheckpointSaver(repo.db, async (manager) => {
      await repo.fence(manager, id, generation);
    });
    return {
      graph: builder.compile({ checkpointer: saver }),
      flush,
    };
  }
}
