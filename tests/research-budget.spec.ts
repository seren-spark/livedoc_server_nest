import { expect, test } from '@jest/globals';
import { createGraphRuntime } from '../src/ai/graph/graph-runtime.js';
import { request } from './fixtures/agent-request.js';
import { adaptiveAllowance, allocateQuestions, turnEstimate } from '../src/ai/research-budget.js';
import { emptyUsage, type WorkerOutput } from '../src/ai/agent-runtime.types.js';
import { researchAllowance } from '../src/ai/research-policy.js';
import { stalledResearchQuestions, type ResearchReview, validateBrief } from '../src/ai/research-writing.js';
import { graphFingerprint, supportedPolicy, RESEARCH_ADAPTIVE_POLICY, RESEARCH_RECOVERY_ADAPTIVE_POLICY,
  RESEARCH_INCREMENTAL_POLICY, RESEARCH_RECOVERY_INCREMENTAL_POLICY } from '../src/ai/graph/graph-policy.js';

test('adaptive budgeting is pinned independently of concurrency and recovery versions', () => {
  for (const [old, current] of [[RESEARCH_INCREMENTAL_POLICY, RESEARCH_ADAPTIVE_POLICY],
    [RESEARCH_RECOVERY_INCREMENTAL_POLICY, RESEARCH_RECOVERY_ADAPTIVE_POLICY]] as const) {
    expect(supportedPolicy(old)).toBe(true);
    expect(supportedPolicy(JSON.parse(JSON.stringify(current)))).toBe(true);
    expect(supportedPolicy({ ...current, budget_version: 'other' })).toBe(false);
    expect(graphFingerprint('base', 'v2', old)).not.toBe(graphFingerprint('base', 'v2', current));
  }
});

test('estimates trim allowances for elapsed time, expensive turns and parallelism without raising hard caps', () => {
  const limits = { agentMaxTotalTokens: 120000, agentFinalizationTokens: 8192, agentMaxOutputTokens: 4000, agentMaxModelRequests: 30 };
  const base = researchAllowance(emptyUsage(), limits, 0, 1, false);
  const estimate = turnEstimate([{ kind: 'model', status: 'success', duration_ms: 5000,
    attributes: { prompt_tokens: 9000, completion_tokens: 1000 } } as any]);
  expect(estimate).toEqual({ ms: 5000, tokens: 10000 });
  const input = { estimate, remainingTokens: 62000, remainingMs: 50000, width: 1, chapters: 0 };
  expect(adaptiveAllowance(base, limits, input).searches).toBe(3);
  expect(adaptiveAllowance(base, limits, { ...input, width: 2 }).searches).toBe(1);
  expect(adaptiveAllowance(base, limits, { ...input, turns: 2 }).searches).toBe(1);
  expect(adaptiveAllowance(base, limits, { ...input, remainingMs: 25000 })).toMatchObject({ searches: 1, reason: 'time_budget' });
  expect(adaptiveAllowance(base, limits, { ...input, remainingMs: 25000, chapters: 4 }).searches).toBe(0);
  expect(adaptiveAllowance(researchAllowance(emptyUsage(), limits, 0, 1, true), limits, input))
    .toMatchObject({ searches: 0, reason: 'user_stop' });
});

const ids = ['a','b','c','d'];
const brief = validateBrief({ goal: '技术选型', audience: '研发', deliverable: '报告', constraints: [], unknowns: [], preferred_sources: [],
  questions: ids.map(id => ({ id, text: id, section_ids: [id] })),
  sections: ids.map(id => ({ id, title: id, question_ids: [id], depends_on: id === 'd' ? ['b'] : [] })) });
const review = { items: ids.map((question_id, i) => ({ question_id, status: ['missing','missing','conflicted','covered'][i] })) } as ResearchReview;
const input = { brief, targets: ids, review, outputs: [], searches: 2, factual: false, stalled: new Set<string>(), gained: new Set<string>() };

test('graph dispatch applies priorities to targeted work only on new policies and keeps budget events free of question data', async () => {
  const artifacts = new Map<string, unknown>([['input', request()], ['selected_skill', { inputs: {} }],
    ['brief', brief], ['review', review], ['base', { context: {} }]]);
  for (const policy of [RESEARCH_RECOVERY_INCREMENTAL_POLICY, RESEARCH_RECOVERY_ADAPTIVE_POLICY]) {
    const events: any[] = [];
    const services = {
      repo: { artifact: async (_id: string, key: string) => artifacts.get(key),
        event: async (_id: string, _generation: number, _name: string, data: any) => events.push(data) },
      settings: { runtime: async () => ({}) },
      config: { agentMaxTotalTokens: 100000, agentMaxOutputTokens: 4000, agentMaxModelRequests: 30, agentFinalizationTokens: 8192 },
      runtime: { runWorker: async ({ environment }: any) => {
        environment.emit('tool_start', { name: 'mcp__private_server', task_id: 's' });
        return { ...environment.researchAllowance, result: { kind: 'answer' },
          usage: { ...emptyUsage(), prompt_tokens: 42 }, evidence: [['id', '私密原文']] };
      } },
    };
    const graph = await createGraphRuntime(services as any, { graph_version: 'v2', payload: { policy, traces: [] },
      budget: emptyUsage() } as any, {} as any, new AbortController().signal, Date.now() + 90000);
    const step = { id: 's', capability: 'search' as const, description: '补查', depends_on: [] };
    const result = await graph.worker({ steps: [step], outputs: {}, base: 'base', researchBrief: 'brief',
      researchReview: 'review', researchSupplementOrigins: { s: { trigger: 'coverage' } },
      researchSupplements: [{ step_id: 's', question_ids: ids, prior_evidence: [] }] } as any, step, 8, 3);
    await graph.flush();
    if (policy === RESEARCH_RECOVERY_ADAPTIVE_POLICY)
      expect(result).toMatchObject({ searches: 2, questions: [{ question_id: 'c', searches: 1 }, { question_id: 'b', searches: 1 }] });
    else expect(result).toMatchObject({ searches: 3 });
    expect(events[0]).not.toHaveProperty('questions');
    const frames = events.filter(data => data.node_id === 'step:s');
    expect(frames.map(data => data.status)).toEqual(['running', 'done']);
    expect(frames[1]).toMatchObject({ tools: ['mcp'], prompt_tokens: 42, evidence_count: 1 });
    expect(JSON.stringify(frames)).not.toMatch(/私密原文|private_server|补查/);
  }
});

test('prioritize conflict and dependent conclusions, honor evidence gain, do not reopen covered questions', () => {
  expect(allocateQuestions(input).map(q => q.question_id)).toEqual(['c', 'b']);
  expect(allocateQuestions({ ...input, gained: new Set(['a']) }).map(q => q.question_id)).toEqual(['c', 'a']);
  expect(allocateQuestions({ ...input, stalled: new Set(['c', 'b']) })).toEqual([{ question_id: 'a', searches: 2 }]);
  expect(allocateQuestions({ ...input, factual: true, targets: ['d'] })).toEqual([{ question_id: 'd', searches: 2 }]);
  const challenges = [{ question_id: 'd', suggestion: 'research', outcome: { status: 'researching' } }] as any;
  expect(allocateQuestions({ ...input, review: { ...review, challenges } })[0]?.question_id).toBe('d');
});

test('an unfunded question remains eligible even when other searches returned no new sources', () => {
  const worker = { citations: [], observations: [], searched_questions: ['a'] } as unknown as WorkerOutput;
  expect(stalledResearchQuestions([{ step_id: 's', prior_evidence: [], question_ids: ['a', 'b'] }], { s: worker }))
    .toEqual(new Set(['a']));
});
