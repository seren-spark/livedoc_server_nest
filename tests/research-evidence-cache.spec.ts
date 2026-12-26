import { expect, jest, test } from '@jest/globals';
import { ResearchEvidenceCache, evidenceScope } from '../src/retrieval/research-evidence-cache.js';
import { RetrievalService } from '../src/retrieval/retrieval.service.js';
import { DocumentCatalog } from '../src/database/document-catalog.js';
import { createVerificationNodes } from '../src/ai/graph/verification-nodes.js';

const user = { user_id: 'u', space_id: 's', team_ids: ['a','b'] };
const scope = { private: true, public: false, team: false, document_ids: ['d'] };
function hit(id: string) {
  return { pointId: id, score: 1, payload: { doc_id: 'd', document_version: 1, chunk_id: id, title: '文档', content: '规则'+id } };
}
function fixture() {
  const cache = new ResearchEvidenceCache();
  const req = { scope: evidenceScope(user, scope, 'snapshot',20), query: 'Redis 7 持久化',
    embed: jest.fn(async () => [1,0]), dense: jest.fn(async () => [hit('a'), hit('b')]),
    keyword: jest.fn(async () => [hit('k')]), valid: jest.fn(async () => true) };
  return { cache, req };
}

test('only a passed graph verification promotes adopted document evidence to semantic reuse', async () => {
  const { cache, req } = fixture();
  await cache.retrieve(req);
  const id = 'kb-d:1:a';
  let passed = false;
  const graph = createVerificationNodes({
    research: true, context: user, wrap: (_: string, fn: any) => fn, emit: () => {},
    environment: () => ({ request: {} }), base: async () => ({ context: {} }), completed: async () => ({}),
    output: async () => ({ citations: [{ id, kind: 'document' }], evidence: [[id, '原文']],
      result: { kind: 'document', citation_ids: [id] } }),
    repo: { saveArtifact: async () => {} }, publishVerification: async () => ({}),
    verifier: { verify: async () => ({ passed, claims: [{ status: 'supported', citation_ids: [id] }] }) },
    retrieval: { markSupportedEvidence: cache.markSupported.bind(cache) },
  } as any);
  await graph.verify_evidence({ candidateVersion: 0 } as any);
  expect((await cache.retrieve({ ...req, query: 'Redis 7 保存' })).reuse).toBe('miss');
  passed = true;
  await graph.verify_evidence({ candidateVersion: 1 } as any);
  expect((await cache.retrieve({ ...req, query: 'Redis 7 如何持久化' })).reuse).toBe('semantic');
});

test('coalesces identical calls, isolates mutable results, evicts at expiry and retries failed loads', async () => {
  const { cache, req } = fixture();
  const [first, other] = await Promise.all([cache.retrieve(req), cache.retrieve(req)]);
  expect(other.reuse).toBe('shared');
  first.dense[0]!.payload.content = 'modified';
  expect(other.dense[0]!.payload.content).toBe('规则a');
  expect((await cache.retrieve(req)).reuse).toBe('exact');
  expect(req.embed).toHaveBeenCalledTimes(1);
  const now = jest.spyOn(Date,'now').mockReturnValue(Date.now()+301000);
  try {
    req.dense.mockRejectedValueOnce(new Error('offline'));
    await expect(cache.retrieve(req)).rejects.toThrow('offline');
    expect((await cache.retrieve(req)).reuse).toBe('miss');
  } finally { now.mockRestore(); }
});

test('similar queries reuse only supported chunks plus fresh lexical results, without transitive semantic hits', async () => {
  const { cache, req } = fixture();
  await cache.retrieve(req);
  cache.markSupported({ ...user,user_id:'other' }, new Set(['kb-d:1:a']));
  expect((await cache.retrieve({ ...req, query: 'Redis 7 存储' })).reuse).toBe('miss');
  cache.markSupported(user, new Set(['kb-d:1:a']));
  const matched = await cache.retrieve({ ...req, query: 'Redis 7 的持久化机制' });
  expect(matched.reuse).toBe('semantic');
  expect(matched.dense.map(h => h.pointId)).toEqual(['a']);
  expect(req.keyword).toHaveBeenCalledTimes(3);
  expect(req.dense).toHaveBeenCalledTimes(2);
  expect((await cache.retrieve({ ...req, query: 'Redis 7 持久化策略', keyword: async () => [] })).reuse).toBe('miss');
  expect(req.dense).toHaveBeenCalledTimes(3);
  for (const query of ['Redis 6 持久化','Redis 7 不持久化','Kafka 7 持久化'])
    expect((await cache.retrieve({ ...req, query })).reuse).toBe('miss');
  expect((await cache.retrieve({ ...req, query: 'Redis 7 持久化成本', embed: async () => [0,1] })).reuse).toBe('miss');
});

test('keys isolate users, spaces, teams, filters and corpus versions', async () => {
  const { cache, req } = fixture();
  await cache.retrieve(req);
  for (const key of [
    evidenceScope({ ...user,user_id:'other' },scope,'snapshot',20),
    evidenceScope({ ...user,space_id:'other' },scope,'snapshot',20),
    evidenceScope({ ...user,team_ids:[] },scope,'snapshot',20),
    evidenceScope(user,{ ...scope,document_ids:[] },'snapshot',20),
    evidenceScope(user,scope,'updated',20),
  ]) expect((await cache.retrieve({ ...req,scope:key })).reuse).toBe('miss');
});

test('real retrieval pipeline rechecks ownership, deletion, publication, index generation and document version', async () => {
  const catalog = new DocumentCatalog({ metadataEnabled: false } as any);
  const doc = { doc_id: 'd', visibility: 'private', owner_id: 'u', space_id: 's', document_version: 1, active_index_version: 1 };
  catalog.records.set('d',doc as any);
  const search = jest.fn(async () => [hit('a')]);
  const rerank = jest.fn(async (_query: string, hits: any[]) => hits);
  let published = true;
  const service = new RetrievalService({ rerankTopN: 10 } as any, { embed: async () => [1,0] } as any,
    { embedQuery: () => [] } as any, { search, keywordSearch: async () => [] } as any, { rerank } as any,
    { compress: (c: any) => c } as any, { recordSearch: async () => {} } as any,
    { filterHits: async (hits: any[]) => published ? hits : [] } as any, catalog);
  const run = (query = '回滚规则') => service.searchWithTrace({ scope, mode:'hybrid', top_k:5,query } as any,
    user, undefined, 'original', 0, 'same');
  expect((await run()).citations).toHaveLength(1);
  expect((await run()).trace.evidence_reuse).toBe('exact');
  expect(search).toHaveBeenCalledTimes(1);
  expect(rerank).toHaveBeenCalledTimes(2);
  for (const change of [{ owner_id: 'other' }, { visibility: 'public' }, { deleted_at: new Date() }, { document_version: 2 }, { active_index_batch: 'other' }]) {
    catalog.records.set('d',{ ...doc,...change } as any);
    expect((await run()).citations).toEqual([]);
    catalog.records.set('d',doc as any);
    await run();
  }
  published = false;
  expect((await run()).citations).toEqual([]);
});
