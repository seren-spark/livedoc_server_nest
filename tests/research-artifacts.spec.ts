import { describe, expect, jest, test } from '@jest/globals';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentGraphService } from '../src/ai/graph/agent-graph.service.js';
import { AgentRunRepository } from '../src/ai/graph/agent-run.repository.js';
import { MySqlCheckpointSaver } from '../src/ai/graph/mysql-checkpoint-saver.js';
const alice = { user_id: 'alice', space_id: 'space', team_ids: [] };
function harness() {
  const artifacts = new Map<string, any>([
    ['brief', { goal: '研究' }],
    ['coverage', { candidate_version: 1, items: [], source_keys: ['source'] }],
    ['notes', { notes: [{ question_id: 'q1', findings: [] }, { question_id: 'q2', findings: [] }, { question_id: 'q1', findings: [] }], source_keys: ['source'] }],
    ['source', { citations: [{ id: 'doc', kind: 'document', doc_id: 'doc', version: 1 }], wiki_reads: [] }],
  ]);
  const repository = { db: { query: async () => [] }, artifact: async () => ({}),
    get: jest.fn<any>(async (_id: string, context: typeof alice) => {
    if (context.user_id !== 'alice') throw new NotFoundException('任务不存在');
    return { graph_version: 'v1', payload: { research_brief_key: 'brief', research_coverage_key: 'coverage', research_notes_key: 'notes' } };
  }), artifactBatch: jest.fn<any>(async (_id: string, keys: string[]) =>
    new Map(keys.map(key => [key, artifacts.get(key)]))) };
  const document = { validateIdentity: async () => {}, validateGraphSources: jest.fn<any>().mockResolvedValue(undefined) };
  const auth = { identityByUserId: async (user_id: string) => ({ ...alice, user_id }) };
  const service = new AgentGraphService(repository as any, {} as any, document as any, {} as any, auth as any, {} as any, {} as any, {} as any, {} as any);
  return { service, repository, document, artifacts };
}
describe('research artifact access', () => {
  test('batch reads scope keys to one run, deduplicate exact keys and reject missing rows', async () => {
    const db = { query: jest.fn<any>().mockResolvedValue([{ artifact_key: 'a', payload: '{"citations":[]}' }]) };
    const repo = new AgentRunRepository(db as any, {} as any);
    expect(await repo.artifactBatch('run', [])).toEqual(new Map());
    expect(db.query).not.toHaveBeenCalled();
    expect(await repo.artifactBatch('run', ['a','a'], true)).toEqual(new Map([['a', { citations: [] }]]));
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('JSON_EXTRACT'), ['run', 'a']);
    await expect(repo.artifactBatch('run', ['a', 'missing'])).rejects.toThrow('恢复资料已失效');
  });
  test('batch active and historical references once per request, retaining distinct versions', async () => {
    const h = harness();
    const source = h.artifacts.get('source');
    const proof = { wiki_id: 'wiki', revision: 2 };
    source.wiki_reads = [proof];
    const earlier = { ...source.citations[0], version: 0 };
    h.artifacts.set('prior', { citations: [...source.citations, earlier], wiki_reads: [proof] });
    h.artifacts.get('coverage').source_keys.push('prior');
    h.artifacts.set('active', source);
    const checkpoint = jest.spyOn(MySqlCheckpointSaver.prototype, 'getTuple').mockResolvedValueOnce({
      checkpoint: { channel_values: { outputs: { first: 'source', second: 'active' } } },
    } as any);
    try { await h.service.research('run', alice, undefined, 0, 10); } finally { checkpoint.mockRestore(); }
    expect(h.repository.get).toHaveBeenCalledTimes(1);
    expect(h.repository.artifactBatch).toHaveBeenNthCalledWith(1, 'run', ['brief', 'coverage', 'notes']);
    expect(h.repository.artifactBatch).toHaveBeenNthCalledWith(2, 'run', ['source', 'active', 'prior'], true);
    expect(h.document.validateGraphSources.mock.calls).toEqual([[source.citations, [proof], alice], [[earlier], [], alice]]);
    h.document.validateGraphSources.mockRejectedValue(new ForbiddenException());
    await expect(h.service.research('run', alice, undefined, 0, 10)).rejects.toThrow(ForbiddenException);
  });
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
