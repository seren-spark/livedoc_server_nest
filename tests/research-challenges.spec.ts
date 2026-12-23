import { expect, test } from '@jest/globals';
import { createDeliveryNodes } from '../src/ai/graph/delivery-nodes.js';
import { createVerificationNodes } from '../src/ai/graph/verification-nodes.js';
import { ResearchWritingService } from '../src/ai/research-writing.service.js';
import { planChallenge, validateChallenges } from '../src/ai/research-challenges.js';
import { BUILTIN_WRITING_SKILLS } from '../src/ai/writing-skills.service.js';
import { request } from './fixtures/agent-request.js';

const claim = '建议所有地区选甲';
const challenge = { question_id: 'q', claim, check: '跨区高并发时乙的延迟是否更低？', source: null };
const source = { id: 'a', quote: '仅测试同一区域' };
const markdown = claim + ' [a]\n\n|维度|甲|乙|\n|---|---|---|\n|延迟|快[a]|慢[a]|';

// Exercise the graph nodes and real review parser, substituting only model responses and runtime storage.
function setup(recoveryV2 = true, challenges: unknown[] = [challenge]) {
  const input = { ...request(), allow_web: true, output_target: 'new_document' as const };
  input.editor_snapshot.selection.text = '';
  const skill = BUILTIN_WRITING_SKILLS.find(s => s.skill_id === 'builtin-technical-comparison')!;
  const brief = { questions: [{ id: 'q', text: '延迟如何影响选型？', section_ids: ['s'] }], sections: [], report_format: 'comparison' };
  const candidate = {
    result: { kind: 'document', markdown, title: '选型', document_id: 'doc', citation_ids: ['a'] },
    citations: [{ id: 'a', kind: 'text', title: '测试说明' }], evidence: [['a', '甲快乙慢，仅测试同一区域。']], observations: [],
  };
  const artifacts: Record<string, any> = { brief, first: candidate };
  const state: any = { researchBrief: 'brief', primary: 'first', candidateVersion: 0, correctionCount: 0,
    steps: [], outputs: {}, trace: { supplement_count: 0 } };
  const versions: string[] = [];
  const deps: any = {
    research: true, v2: true, recoveryV2, correctionLimit: recoveryV2 ? 2 : 1,
    researchSkill: { skill: { ...skill }, inputs: { options: '甲、乙', dimensions: '延迟' } },
    request: input, run: { control: {} }, researchWriter: new ResearchWritingService(),
    wrap: (_: string, fn: unknown) => fn, base: async () => ({ context: {} }),
    output: async (key: string) => artifacts[key], completed: async () => ({}),
    supervisor: { maxPlanSteps: () => 5 }, environment: () => ({ request: input }),
    saveResearchReview: async (key: string, data: unknown) => { artifacts[key] = data; },
    repo: {
      optionalArtifact: async (_: string, key: string) => artifacts[key],
      artifact: async (_: string, key: string) => artifacts[key],
      saveArtifact: async (_: string, _gen: number, key: string, data: unknown) => { artifacts[key] = data; },
    },
    runtime: { turn: async (_: unknown, messages: any[], _tools: unknown, options: any) => {
      versions.push(options.prompt_version);
      const data = JSON.parse(messages[1].content);
      return { role: 'assistant', content: JSON.stringify({
        candidate_version: data.candidate_version, recovery: { action: 'none', instruction: '' },
        items: [{ question_id: 'q', status: 'covered', citation_ids: ['a'], reason: '已回答', gap_declared: false,
          locations: [{ field: 'markdown', start: 0, end: claim.length }] }],
        ...(messages[0].content.includes('challenges') ? { challenges } : {}),
      }) };
    } },
    verifier: { verify: async () => ({ candidate_version: state.candidateVersion, passed: true, claims: [], recovery: { action: 'none' } }) },
    emit: () => {}, publishSupplement: () => {}, supplementBlock: () => undefined,
    publishVerification: async (key: string, report: any) => ({ verification: key,
      researchReview: report.research_review_key ?? state.researchReview }),
  };
  const review = async () => {
    Object.assign(state, await createDeliveryNodes(deps).review_candidate(state));
    return artifacts[state.researchReview];
  };
  const verify = async () => {
    Object.assign(state, await createVerificationNodes(deps).verify_evidence(state));
    return artifacts[state.verification];
  };
  return { review, verify, state, deps, versions, artifacts };
}

test.each([false, true])('routes an unproven challenge to one bounded search, policy v2=%s', async v2 => {
  const { review, verify, state, deps, versions, artifacts } = setup(v2);
  const initial = await review();
  expect(initial.challenges[0].suggestion).toBe('research');
  expect(versions).toHaveLength(1);
  expect(versions[0]).toContain('comparison-challenge-1');
  const verified = await verify();
  expect(verified.recovery.action).toBe('research');
  expect(verified.research_question_ids).toEqual(v2 ? ['q'] : undefined);
  const recovered = await createVerificationNodes(deps).recover_candidate(state);
  expect(recovered.steps?.at(-1)?.description).toContain(challenge.check);
  expect(recovered.trace?.supplement_count).toBe(1);
  artifacts.second = artifacts.first;
  Object.assign(state, recovered, { primary: 'second' });
  const next = await review();
  expect(next.recovery.action).toBe('none');
  expect(initial.challenges[0].outcome.status).toBe('pending');
  expect(next.challenges).toMatchObject([{ ...challenge, outcome: { status: 'researching' } }]);
  expect(next.source_keys).toEqual(expect.arrayContaining(['first', 'second']));
  expect(versions[1]).not.toContain('comparison-challenge-1');
  expect(versions[1]).toContain('comparison-verdict-1');
  expect((await verify()).passed).toBe(true);
  expect(artifacts[state.researchReview].challenges[0].outcome.status).toBe('inconclusive');
});

test.each([
  ['resolved', '同区场景建议选甲', 'a', 'resolved'],
  ['resolved', claim, 'a', 'inconclusive'],
  ['dismissed', claim, 'a', 'dismissed'],
  ['dismissed', claim, 'unknown', 'inconclusive'],
  ['inconclusive', claim, 'a', 'inconclusive'],
])('finalize %s only against the verified passage %s and evidence %s', async (status, text, evidence, expected) => {
  const { deps, state, artifacts, review, verify } = setup(true, [{ ...challenge, source }]);
  await review();
  await verify();
  expect(artifacts[state.researchReview].challenges[0].outcome.status).toBe('reviewing');
  artifacts.second = { ...artifacts.first, result: { ...artifacts.first.result, markdown: markdown.replace(claim, text) } };
  Object.assign(state, { candidateVersion: 1, correctionCount: 1, primary: 'second', researchRecoveryAction: 'repair' });
  const location = { field: 'markdown', start: 0, end: text.length };
  deps.runtime.turn = async (_: unknown, messages: any[]) => {
    const payload = JSON.parse(messages[1].content);
    expect(payload.initial_challenge).toMatchObject({ claim, check: challenge.check, question_id: 'q' });
    return { content: JSON.stringify({
      candidate_version: 1, recovery: { action: 'none', instruction: '' },
      items: [{ question_id: 'q', status: 'covered', citation_ids: ['a'], reason: '已回答', gap_declared: false, locations: [location] }],
      challenge_verdict: { question_id: 'q', status, candidate_version: 1, revised_claim: text, reason: '核对原文', evidence_ids: [evidence] },
    }) };
  };
  deps.verifier.verify = async () => ({ passed: true, candidate_version: 1, recovery: { action: 'none' },
    claims: [{ status: 'supported', location, citation_ids: ['a'], text }] });
  const provisional = await review();
  expect(provisional.challenges[0].outcome.status).toBe('reviewing');
  const decision = await verify();
  const final = artifacts[decision.research_review_key];
  expect(final.challenges[0].outcome).toMatchObject({ status: expected, candidate_version: 1 });
  expect(final).not.toHaveProperty('challenge_verdict');
  if (expected !== 'inconclusive')
    expect(final.challenges[0].outcome).toMatchObject({ evidence_ids: ['a'], revised_claim: text });
  expect(await verify()).toEqual(decision);
});

test('rev 2 snapshots keep their original follow-up prompt', async () => {
  const { deps, state, review, verify, versions } = setup();
  deps.researchSkill.skill.revision = 2;
  expect((await review()).challenges[0].outcome).toBeUndefined();
  await verify();
  state.candidateVersion = 1;
  await review();
  expect(versions[0]).toContain('comparison-challenge-1');
  expect(versions[1]).not.toContain('comparison-verdict');
});

test('a factual failure never publishes a proposed resolution', async () => {
  const { deps, state, artifacts, review, verify } = setup();
  await review();
  await verify();
  state.candidateVersion = 1;
  const current = await review();
  current.challenge_verdict = { question_id: 'q', candidate_version: 1, status: 'dismissed',
    reason: '尚未核实', revised_claim: claim, evidence_ids: ['a'] };
  deps.verifier.verify = async () => ({ passed: false, candidate_version: 1, claims: [],
    recovery: { action: 'repair', instruction: '修正事实问题' } });
  expect((await verify()).passed).toBe(false);
  expect(artifacts[state.researchReview].challenges[0].outcome.status).toBe('researching');
});

test('a read quote permits a repair, but the speculative question is excluded from the instruction', async () => {
  const { review, verify } = setup(true, [{ ...challenge, source }]);
  expect((await review()).challenges[0].suggestion).toBe('repair');
  const { recovery } = await verify();
  expect(recovery.action).toBe('repair');
  expect(recovery.instruction).toContain(source.quote);
  expect(recovery.instruction).not.toContain(challenge.check);
});

test('discard fabricated evidence, summaries, unrelated claims, unknown questions and duplicates', async () => {
  const { review, artifacts } = setup();
  const report = await review();
  const check = (entry: unknown) => validateChallenges([entry], report, artifacts.first);
  for (const entry of [{ ...challenge, question_id: 'other' }, { ...challenge, claim: '没有这句话' },
    { ...challenge, source: { ...source, id: 'fake' } }, { ...challenge, source: { ...source, quote: '捏造的证据和引文' } },
    { ...challenge, action: 'repair' }]) expect(check(entry)).toEqual([]);
  artifacts.first.citations[0].evidence_kind = 'search_summary';
  expect(check({ ...challenge, source })).toEqual([]);
  expect(validateChallenges([challenge, challenge], report, artifacts.first)).toHaveLength(1);
});

test('respect a user stop, exhausted allowance, stalled questions and unavailable sources', async () => {
  const stopped = setup(false);
  stopped.deps.run.control.research_mode = 'stop_search';
  const blocked = setup();
  blocked.deps.supplementBlock = () => 'budget';
  const noSources = setup(false);
  noSources.deps.request.allow_web = false;
  for (const fixture of [stopped, blocked, noSources]) {
    const report = await fixture.review();
    expect(report.challenges[0].suggestion).toBe('observe');
    expect(report.challenges[0].outcome.status).toBe('skipped');
    expect(planChallenge(report, true, []).deliverable).toBe(true);
    expect((await fixture.verify()).passed).toBe(true);
  }
});

test.each([true, false])('a newly blocked search does not turn a hypothesis into a repair, v2=%s', async v2 => {
  const { deps, review, verify } = setup(v2);
  expect((await review()).recovery.action).toBe('research');
  deps.run.control.research_mode = 'stop_search';
  deps.supplementBlock = () => 'user_stop';
  expect((await verify()).passed).toBe(true);
});

test.each([true, false])('stop between verification and recovery keeps the already verified draft, v2=%s', async v2 => {
  const { deps, review, verify, state, artifacts } = setup(v2);
  await review();
  expect((await verify()).challenge_only).toBe(true);
  deps.run.control.research_mode = 'stop_search';
  const resumed = await createVerificationNodes(deps).recover_candidate(state);
  expect(artifacts[resumed.verification!]).toMatchObject({ passed: true, candidate_version: 0, recovery: { action: 'none' } });
  expect(artifacts[resumed.researchReview!].deliverable).toBe(true);
  expect(artifacts[resumed.researchReview!].challenges[0].outcome.status).toBe('skipped');
  expect(resumed.steps).toBeUndefined();
});

test('the writer can keep a verified recommendation when a quoted counterexample proves irrelevant', async () => {
  const { deps, state, artifacts, review, verify } = setup(true, [{ ...challenge, source }]);
  await review();
  await verify();
  deps.runtime.turn = async (_: unknown, messages: any[]) => {
    expect(messages[1].content).not.toContain(challenge.check);
    return { role: 'assistant', content: JSON.stringify(artifacts.first.result) };
  };
  const resumed = await createVerificationNodes(deps).recover_candidate(state);
  expect(artifacts[resumed.primary!].result).toEqual(artifacts.first.result);
  expect(resumed.candidateVersion).toBe(1);
});

test('table errors and independent verification failures take priority', async () => {
  const table = setup();
  table.deps.researchSkill.inputs.dimensions += '、成本';
  const report = await table.review();
  expect(report.recovery.action).toBe('repair');
  expect(report.challenges[0].suggestion).toBe('observe');
  const fact = setup();
  fact.deps.verifier.verify = async () => ({
    candidate_version: 0, passed: false,
    claims: [{ id: 'c', status: 'unsupported', location: { field: 'markdown', start: 0, end: claim.length } }],
    recovery: { action: 'repair', claim_ids: ['c'], step_ids: [], instruction: '事实修正' },
  });
  await fact.review();
  expect((await fact.verify()).recovery.instruction).toBe('事实修正');
  const coverage = fact.artifacts[fact.state.researchReview];
  expect(coverage.recovery.action).toBe('none');
  expect(coverage.challenges[0].suggestion).toBe('observe');
  expect(coverage.challenges[0].outcome.status).toBe('skipped');
  fact.deps.runtime.turn = async (_: unknown, messages: any[]) => {
    expect(messages[1].content).not.toContain(challenge.check);
    return { role: 'assistant', content: JSON.stringify({ ...fact.artifacts.first.result, markdown: '修订后的建议 [a]' }) };
  };
  await createVerificationNodes(fact.deps).recover_candidate(fact.state);
});

test('legacy policy also reserves the verification budget before optional searches', async () => {
  const { deps, review } = setup(false);
  deps.supplementBlock = () => 'budget';
  expect((await review()).recovery.action).toBe('none');
});

test('an empty list of challenges adds no correction and a checkpoint does not repeat the prompt', async () => {
  const { review, verify, versions } = setup(true, []);
  await review();
  expect((await review()).challenges).toEqual([]);
  expect(versions).toHaveLength(1);
  expect((await verify()).passed).toBe(true);
});

test('legacy snapshots and ordinary writing leave the original coverage protocol intact', async () => {
  const legacy = setup();
  legacy.deps.researchSkill.skill.revision = 1;
  const writing = setup();
  writing.deps.researchSkill.skill.skill_id = 'builtin-research-writing';
  for (const fixture of [legacy, writing]) {
    expect((await fixture.review()).challenges).toBeUndefined();
    expect(fixture.versions[0]).not.toContain('comparison-challenge-1');
  }
});
