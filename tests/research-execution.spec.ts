import { expect, test } from '@jest/globals';
import { setImmediate as tick } from 'node:timers/promises';
import { coordinateReservations, mapResearchTasks } from '../src/ai/research-execution.js';
import { AgentExecutionError, reserveModelBudget } from '../src/ai/agent-execution.js';
import { emptyUsage, type WorkerOutput } from '../src/ai/agent-runtime.types.js';
import { ResearchWritingService } from '../src/ai/research-writing.service.js';
import { validateBrief, focusResearchBrief } from '../src/ai/research-writing.js';
import { BUILTIN_WRITING_SKILLS } from '../src/ai/writing-skills.service.js';
import { request } from './fixtures/agent-request.js';

const reply = (value: unknown) => ({ role: 'assistant' as const, content: JSON.stringify(value) });
function fixture(preview?: (evidence: Array<[string, string]>) => Array<[string, string]>) {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const brief = validateBrief({
    goal: '技术选型', audience: '研发', deliverable: '报告', report_format: 'overview',
    constraints: [], unknowns: [], preferred_sources: [],
    questions: ids.map(id => ({ id, text: '问题' + id, section_ids: [id] })),
    sections: ids.map(id => ({ id, title: '章节' + id, question_ids: [id],
      depends_on: id === 'd' ? ['b'] : id === 'e' ? ['d'] : [] })),
  });
  const candidate: WorkerOutput = {
    result: { kind: 'document', title: '报告', document_id: 'doc', markdown: '初稿 [a]', citation_ids: ids },
    evidence: ids.map(id => [id, '原文' + id]), citations: ids.map(id => ({ id, kind: 'text', title: id })),
    research_notes: ids.map(id => ({ question_id: id, findings: [{ statement: '事实' + id, evidence_ids: [id] }],
      conflicts: [], missing: [] })), observations: [], read_region_ids: [], selection_read: false, usage: emptyUsage(),
  };
  const controller = new AbortController();
  const input = { ...request(), output_target: 'new_document' as const };
  input.editor_snapshot.selection.text = '';
  const cached = new Map<string, unknown>();
  const written: string[] = [], reused: string[] = [], integrated: string[][] = [];
  const service = new ResearchWritingService();
  const run = (onChapter: (id: string, payload: any) => Promise<void> = async () => {}, incremental = true) =>
    service.chapters({
      brief, candidate, request: input, incremental, preview, signal: controller.signal,
      skill: { skill: BUILTIN_WRITING_SKILLS[0]!, inputs: {} },
      load: async key => cached.get(key), save: async (key, value) => { cached.set(key, value); },
      emit: (_, data) => { if (data.reused) reused.push(data.section_id); },
      turn: async (messages) => {
        const payload = JSON.parse(messages[1]!.content!);
        if (payload.purpose === 'research_integrate') {
          integrated.push(payload.chapters.map((c: any) => c.title));
          return reply({ markdown: '汇总 [a]', citation_ids: ['a'] });
        }
        const id = payload.section.id;
        written.push(id);
        await onChapter(id, payload);
        return reply({ markdown: '正文 [' + id + ']', citation_ids: [id] });
      },
    });
  return { run, cached, written, reused, integrated, brief, candidate, controller };
}

test.each<[boolean, number]>([[true, 3], [false, 1]])('chapter scheduling incremental=%s preserves outline order', async (enabled, expected) => {
  const h = fixture();
  let active = 0, max = 0;
  const completed: string[] = [];
  await h.run(async id => {
    max = Math.max(max, ++active);
    await tick();
    if (id === 'a') await tick();
    completed.push(id);
    active--;
  }, enabled);
  expect(max).toBe(expected);
  if (enabled) expect(completed[0]).not.toBe('a');
  expect(h.integrated).toEqual([h.brief.sections.map(s => s.title)]);
});

test('new briefs request evidence dependencies in the existing planning call', async () => {
  const { brief } = fixture();
  const skill = { skill: BUILTIN_WRITING_SKILLS[0]!, inputs: {} };
  const plan = { goal: brief.goal, outline: [], constraints: [], steps: skill.skill.steps };
  const planned = await new ResearchWritingService().brief(request('agent'), plan, skill, async (messages, options) => {
    expect(messages[0]!.content).toContain('depends_on');
    expect(options.prompt_version).toBe('research-report-format-1+research-incremental-1');
    return reply(brief);
  }, { incremental: true });
  expect(planned.sections).toEqual(brief.sections);
});

test('transitive dependencies invalidate affected chapters even when the preview is unchanged', async () => {
  const h = fixture(sources => sources.map(([id]) => [id, '固定预览']));
  await h.run(async (id, payload) => {
    if (id === 'e') {
      expect(payload.brief.questions.map((q: any) => q.id)).toEqual(['b', 'd', 'e']);
      expect(payload.evidence.map((e: any) => e.id)).toEqual(['b', 'd', 'e']);
    }
  });
  h.written.length = 0;
  h.candidate.evidence[1]![1] = '另一份延迟原文';
  await h.run();
  expect(h.written.sort()).toEqual(['b', 'd', 'e']);
  expect(h.reused.sort()).toEqual(['a', 'c']);
  h.written.length = 0;
  h.brief.questions[0]!.text = '新的独立问题';
  await h.run();
  expect(h.written).toEqual(['a']);
  h.written.length = 0;
  h.candidate.citations[1]!.version = 5;
  await h.run();
  expect(h.written.sort()).toEqual(['b', 'd', 'e']);
  h.written.length = 0;
  h.brief.constraints.push('新增全局要求');
  await h.run();
  expect(h.written).toHaveLength(5);
  expect(h.integrated).toHaveLength(5);
});

test('a missing dependency note falls back to all evidence, including previously unrelated changes', async () => {
  const h = fixture();
  h.candidate.research_notes!.splice(1, 1);
  await h.run(async (id, payload) => {
    if (id === 'e') expect(payload.evidence).toHaveLength(5);
  });
  h.written.length = 0;
  h.candidate.evidence[0]![1] = '更新原文';
  await h.run();
  expect(h.written.sort()).toEqual(['a', 'b', 'd', 'e']);
});

test('dependency validation rejects missing, repeated and forward references and prunes filtered dependencies', () => {
  const { brief } = fixture();
  expect(focusResearchBrief(brief, ['e']).sections[0]!.depends_on).toEqual([]);
  for (const edges of [['absent'], ['b', 'b'], ['d'], ['e']]) {
    brief.sections[3]!.depends_on = edges;
    expect(() => validateBrief(brief)).toThrow('章节依赖');
  }
});

test('a failed chapter drains its siblings, does not integrate and resumes only unfinished work', async () => {
  const h = fixture();
  await expect(h.run(async id => {
    if (id === 'b') throw new Error('failed section');
    await tick();
  })).rejects.toThrow('failed section');
  expect(h.cached.size).toBe(2);
  expect(h.integrated).toHaveLength(0);
  expect(h.written).toEqual(['a', 'b', 'c']);
  h.written.length = 0;
  await h.run();
  expect(h.written.sort()).toEqual(['b', 'd', 'e']);
  expect(h.reused.sort()).toEqual(['a', 'c']);
});

test('aborting a chapter prevents new work, late saves and integration', async () => {
  const h = fixture();
  const error = new Error('stop');
  await expect(h.run(async () => { await tick(); h.controller.abort(error); })).rejects.toBe(error);
  expect(h.written).toHaveLength(3);
  expect(h.cached.size).toBe(0);
  expect(h.integrated).toHaveLength(0);
});

test('an unrelated cached citation cannot be reused in a scoped chapter', async () => {
  const h = fixture();
  await h.run();
  const key = [...h.cached.keys()][0]!;
  h.cached.set(key, { title: '章节a', markdown: '正文 [c]', citation_ids: ['c'] });
  await expect(h.run()).rejects.toThrow('缓存章节引用未交付的证据');
});

test('temporary overlap waits for settlement without exceeding the token or request cap', async () => {
  const usage = emptyUsage();
  const limits = { tokens: 100, requests: 2 };
  const signal = new AbortController().signal;
  const reserve = coordinateReservations(async (...args) => {
    const settle = reserveModelBudget(usage, ...args);
    return async actual => settle(actual);
  }, signal);
  await mapResearchTasks([1, 2], 2, signal, async () => {
    const settle = await reserve(10, 60, limits, 10);
    expect(usage.reserved_tokens).toBe(70);
    await tick();
    await settle({ prompt_tokens: 10, completion_tokens: 5 });
  });
  expect(usage).toMatchObject({ model_requests: 2, charged_tokens: 30, reserved_tokens: 0 });
  await expect(reserve(1, 1, limits, 0)).rejects.toMatchObject({ code: 'AGENT_BUDGET_EXCEEDED' });
  const denied = new AgentExecutionError('ACCESS_DENIED', 'denied');
  await expect(coordinateReservations(async () => { throw denied; }, signal)(1, 1, limits, 0)).rejects.toBe(denied);
});
