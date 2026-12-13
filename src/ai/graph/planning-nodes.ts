import { BadRequestException } from '@nestjs/common';
import { interrupt } from '@langchain/langgraph';
import { ruleRoute } from '../document-agent.service.js';
import { parseModelJson, validatePlan } from '../document-agent.validation.js';
import { writingGuidance } from '../document-agent-tools.service.js';
import type { ExecutionPlan } from '../document-agent.types.js';
import { type RunCommand } from './agent-run.repository.js';
import { type State } from './graph-state.js';
import { needsPlanApproval } from './graph-routing.js';
import { type GraphRuntime } from './graph-runtime.js';

type Dependencies = Pick<
  GraphRuntime,
  | 'id'
  | 'generation'
  | 'request'
  | 'v2'
  | 'personal'
  | 'emit'
  | 'environment'
  | 'base'
  | 'wrap'
  | 'run'
  | 'context'
  | 'signal'
  | 'repo'
  | 'documentAgent'
  | 'runtime'
  | 'supervisor'
  | 'wiki'
>;

export function createPlanningNodes(dependencies: Dependencies) {
  const {
    id,
    generation,
    request,
    v2,
    personal,
    emit,
    environment,
    base,
    wrap,
    run,
    context,
    signal,
    repo,
    documentAgent,
    runtime,
    supervisor,
    wiki,
  } = dependencies;
  return {
    prepare: wrap('prepare', async () => {
      await documentAgent.validateIdentity(request, context, personal, true);
      const contextData = await documentAgent.buildContext(
        request,
        context,
        environment({ answers: {}, approved: false } as State),
        `initial:${request.request_id}`,
        request.query,
        {
          skill:
            v2 && run.payload.policy.skills && request.skill_id
              ? await repo.artifact(id, 'selected_skill')
              : undefined,
        },
      );
      const knowledge_snapshot = request.knowledge_scope
        ? await wiki.knowledgeSnapshot(request.knowledge_scope, context).catch(() => null)
        : null;
      await repo.saveArtifact(id, generation, 'base', {
        context: contextData,
        knowledge_snapshot,
      });
      const approval = needsPlanApproval(request);
      let route = ruleRoute(request);
      const skillCatalog =
        v2 && run.payload.policy.skills && !request.skill_id ? await documentAgent.skillCatalog(context) : [];
      const explicitKnowledge = /知识库|资料库|文献|参考资料|选中资料/u.test(request.query);
      const localEdit =
        Boolean(request.editor_snapshot.selection.text) &&
        /改写|润色|纠错|摘要|简化/u.test(request.query) &&
        !explicitKnowledge;
      let needsKnowledge = Boolean(request.knowledge_scope) && explicitKnowledge;
      if (!route || (request.knowledge_scope && !explicitKnowledge && !localEdit)) {
        try {
          const response = await runtime.turn(
            environment({ answers: {}, approved: false } as State),
            [
              {
                role: 'system',
                content:
                  '判断任务为 react 单步或 plan_execute 多步骤，并判断是否需要检索用户选定的知识库。局部润色、问候及无关问题不需要检索；相关事实查询需要。只返回 JSON {strategy,reason,needs_knowledge:boolean,skill_suggestions?:string[]}。skill_suggestions仅可从skill_catalog选择适用ID，最多3个，用于向用户建议。',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  query: request.query,
                  reference_count: request.references.length,
                  ...(skillCatalog.length ? { skill_catalog: skillCatalog } : {}),
                  knowledge_scope_selected: Boolean(request.knowledge_scope),
                }),
              },
            ],
            [],
            { role: 'classifier', json: true, maxTokens: 300 },
          );
          const value = parseModelJson(response.content ?? '');
          if (Array.isArray(value.skill_suggestions)) {
            const suggested = skillCatalog
              .filter((skill) => value.skill_suggestions.includes(skill.skill_id))
              .slice(0, 3);
            if (suggested.length) emit('skill_suggestions', { skills: suggested });
          }
          if (!['react', 'plan_execute'].includes(value.strategy)) throw new Error('无效路由');
          route ??= {
            strategy: value.strategy,
            source: 'llm',
            reason: String(value.reason),
          };
          if (request.knowledge_scope && typeof value.needs_knowledge === 'boolean')
            needsKnowledge = value.needs_knowledge;
        } catch (e) {
          signal.throwIfAborted();
          if ((e as any).code === 'AGENT_BUDGET_EXCEEDED') throw e;
        }
      }
      route ??= {
        strategy: 'react',
        source: 'fallback',
        reason: '直接执行',
      };
      emit('route', route);
      return {
        base: 'base',
        needsApproval: approval,
        needsKnowledge,
        approved: !approval,
        planVersion: 0,
        planFeedback: '',
        needsPlan:
          approval ||
          route.strategy === 'plan_execute' ||
          needsKnowledge ||
          Boolean(contextData.skill_snapshot),
        plan: request.confirmed_plan ?? null,
        steps: request.confirmed_plan?.steps ?? [],
        trace: supervisor.createTrace(),
      };
    }),
    make_plan: wrap('make_plan', async (state: State) => {
      let plan: ExecutionPlan;
      const selectedSkill = (await base(state)).context.skill_snapshot;
      if (selectedSkill && !state.planFeedback) {
        plan = documentAgent.skillPlan(selectedSkill, environment(state).request.query);
      } else if (request.mode === 'ask' && state.needsKnowledge && !state.needsApproval) {
        plan = {
          goal: request.query,
          outline: [],
          constraints: [],
          steps: [
            {
              id: 'research',
              capability: 'search',
              description: `分析问题中的比较项和待回答项，在授权范围获取证据。${request.query}`,
              depends_on: [],
            },
          ],
        };
      } else {
        const response = await runtime.turn(
          environment(state),
          [
            {
              role: 'system',
              content:
                `为任务生成最多${supervisor.maxPlanSteps()}步的无环计划。仅返回 JSON {goal,outline:[],constraints:[],steps:[{id,description,depends_on:[],capability:"read"|"search"|"compose"}]}。步骤 id 和 depends_on 元素必须是字符串，例如 "read" 和 ["read"]。等待确认由系统处理，不列为执行步骤。简单选区改写只需读取及改写两步。不扩大知识库或联网范围。` +
                writingGuidance,
            },
            {
              role: 'user',
              content: JSON.stringify({
                ...(await base(state)).context,
                feedback: state.planFeedback,
                previous_plan: state.plan,
              }),
            },
          ],
          [],
          { role: 'plan', json: true },
        );
        plan = validatePlan(parseModelJson(response.content ?? ''));
      }
      supervisor.assertPlanFits(plan);
      emit('plan', { plan, plan_version: state.planVersion + 1 });
      return {
        plan,
        steps: plan.steps,
        planVersion: state.planVersion + 1,
      };
    }),
    review_plan: (state: State): Partial<State> => {
      const command = interrupt({
        type: 'plan',
        plan: state.plan,
        plan_version: state.planVersion,
      }) as RunCommand;
      if (command.action === 'revise_plan')
        return {
          approved: false,
          planFeedback: command.text ?? '',
          constraintInput: { id: `resume:${command.request_id}`, text: command.text ?? '' },
          constraintNext: 'make_plan',
        };
      if (command.action !== 'approve_plan') throw new BadRequestException('需要确认计划');
      const plan = command.plan ? validatePlan(command.plan) : state.plan!;
      supervisor.assertPlanFits(plan);
      return {
        plan,
        steps: plan.steps,
        approved: true,
        constraintInput: {
          id: `resume:${command.request_id}`,
          kind: 'approval',
          text: JSON.stringify({
            user_approved_goal: plan.goal,
            user_approved_constraints: plan.constraints,
          }),
        },
        constraintNext: 'decide_next',
      };
    },
    clarify: (state: State) => {
      const [key, question] = Object.entries(state.questions).find(([, value]) => value)!;
      const command = interrupt({
        type: 'clarification',
        ...question,
      }) as RunCommand;
      if (command.action !== 'answer' || !command.text?.trim()) throw new BadRequestException('请补充回答');
      return {
        questions: { [key]: null },
        answers: { [key]: command.text },
        constraintInput: { id: `resume:${command.request_id}`, text: command.text },
        constraintNext: Object.entries(state.questions).some(([id, value]) => id !== key && value)
          ? 'clarify'
          : state.plan
            ? 'decide_next'
            : 'compose',
      };
    },
    update_constraints: wrap('update_constraints', async (state: State) => {
      if (!state.constraintInput) return {};
      const previous = await base(state);
      const value = await documentAgent.buildContext(
        request,
        context,
        environment(state),
        state.constraintInput.id,
        state.constraintInput.text,
        {
          skill: previous.context.skill_snapshot,
          preferences: previous.context.user_preferences,
          extractPreferences: state.constraintInput.kind !== 'approval',
        },
      );
      const key = `base:${state.constraintInput.id}`;
      await repo.saveArtifact(id, generation, key, { ...previous, context: value });
      return { base: key, constraintInput: null };
    }),
  };
}
