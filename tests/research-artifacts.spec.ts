import { describe, expect, jest, test } from '@jest/globals';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentGraphService } from '../src/ai/graph/agent-graph.service.js';
import { AgentRunRepository } from '../src/ai/graph/agent-run.repository.js';
const alice = { user_id: 'alice', space_id: 'space', team_ids: [] };
function harness() {
  const artifacts = new Map<string, any>([
    ['brief', { goal: '研究' }],
    ['coverage', { candidate_version: 1, items: [], source_keys: ['source'] }],
    ['notes', { notes: [{ question_id: 'q1', findings: [] }, { question_id: 'q2', findings: [] }, { question_id: 'q1', findings: [] }], source_keys: ['source'] }],
    ['source', { citations: [{ id: 'doc', kind: 'document', doc_id: 'doc', version: 1 }], wiki_reads: [] }],
  ]);
  const repository = { get: jest.fn<any>(async (_id: string, context: typeof alice) => {
    if (context.user_id !== 'alice') throw new NotFoundException('任务不存在');
    return { payload: { research_brief_key: 'brief', research_coverage_key: 'coverage', research_notes_key: 'notes' } };
  }), artifact: jest.fn<any>(async (_id: string, key: string) => artifacts.get(key)) };
  const document = { validateGraphSources: jest.fn<any>().mockResolvedValue(undefined) };
  const service = new AgentGraphService(repository as any, {} as any, document as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  jest.spyOn(service, 'authorizeProgress').mockResolvedValue(undefined);
  return { service, repository, document, artifacts };
}
describe('research artifact access', () => {
  test('persist only progress metadata and sanitize old event rows on replay', async () => {
    const stored: any[] = [];
    const manager = { query: async (sql: string, params: any[]) => {
      if (sql.startsWith('SELECT')) return [{ status: 'running', execution_generation: 1,
        lease_expires_at: new Date(Date.now() + 60000), payload: { research_workflow: true }, last_seq: stored.length }];
      if (sql.startsWith('INSERT')) stored.push({ event: params[2], payload: params[3] });
    } };
    const db = { transaction: async (fn: any) => fn(manager), query: async () => stored };
    const repository = new AgentRunRepository(db as any, {} as any);
    const frames = [
      ['research_coverage', { candidate_version: 0, status: 'repairing', items: [{ reason: '私密' }],
        challenges: [{ claim: '私密', source: { quote: '私密' } }], recovery: { instruction: '私密' } }],
      ['step', { id: 'verification_research_1', status: 'running', description: '私密' }],
      ['verification', { status: 'repairing', issues: [{ description: '私密' }] }],
    ] as const;
    for (const [event, payload] of frames) await repository.event('run', 1, event, payload);
    expect(JSON.stringify(stored)).not.toContain('私密');
    for (const [event, payload] of frames) stored.push({ event, payload: { ...payload, run_id: 'run', seq: stored.length + 1 } });
    const replay = await repository.events('run', 0, true);
    expect(JSON.stringify(replay)).not.toContain('私密');
    expect(replay[0]?.data).toMatchObject({ seq: 1, run_id: 'run', challenge_count: 1, has_details: true });
    expect(replay[3]?.data).toMatchObject({ seq: 4, run_id: 'run', items: [], challenge_count: 1, has_details: true });
  });

  test('only the authorized details endpoint exposes the reviewed outcome, never the provisional verdict', async () => {
    const h = harness();
    const coverage = h.artifacts.get('coverage');
    coverage.challenges = [{ claim: '原句', outcome: { status: 'inconclusive' } }];
    coverage.challenge_verdict = { reason: '未核实' };
    const result = await h.service.research('run', alice, undefined, 0, 10);
    expect(result.coverage.challenges).toEqual(coverage.challenges);
    expect(result.coverage).not.toHaveProperty('challenge_verdict');
  });
  test('pages notes by question and verifies the exact stored source references once', async () => {
    const h = harness();
    const result = await h.service.research('run', alice, 'q1', 0, 1);
    expect(result).toMatchObject({ total: 2, next_offset: 1, notes: [{ question_id: 'q1' }] });
    expect(result.coverage).not.toHaveProperty('source_keys');
    expect(h.document.validateGraphSources).toHaveBeenCalledTimes(1);
    expect(h.document.validateGraphSources).toHaveBeenCalledWith(h.artifacts.get('source').citations, [], alice);
  });
  test('revoking a cached source also blocks notes from steps no longer present in active progress', async () => {
    const h = harness();
    h.document.validateGraphSources.mockRejectedValue(new ForbiddenException('资料权限已撤回'));
    await expect(h.service.research('run', alice, undefined, 0, 10)).rejects.toThrow(ForbiddenException);
    expect(h.document.validateGraphSources).toHaveBeenCalledTimes(1);
  });
  test('challenge excerpts require provenance even after the initial step was invalidated', async () => {
    const h = harness();
    const coverage = h.artifacts.get('coverage');
    coverage.challenges = [{ claim: '原句' }];
    coverage.source_keys = [];
    await expect(h.service.research('run', alice, undefined, 0, 10)).rejects.toThrow('来源校验信息');
    coverage.source_keys = ['source', 'prior'];
    h.artifacts.set('prior', { citations: [{ id: 'prior' }] });
    h.document.validateGraphSources.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ForbiddenException());
    await expect(h.service.research('run', alice, undefined, 0, 10)).rejects.toThrow(ForbiddenException);
  });
  test('rejects another owner, invalid pages and cached content without source provenance', async () => {
    const h = harness();
    await expect(h.service.research('run', { ...alice, user_id: 'bob' }, undefined, 0, 10)).rejects.toThrow(NotFoundException);
    await expect(h.service.research('run', alice, undefined, -1, 10)).rejects.toThrow('分页参数');
    h.artifacts.set('notes', [{ question_id: 'q1', findings: [] }]);
    await expect(h.service.research('run', alice, undefined, 0, 10)).rejects.toThrow('来源校验信息');
  });
});
