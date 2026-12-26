import { expect, jest, test } from '@jest/globals';
import { HttpException } from '@nestjs/common';
import { setImmediate as tick } from 'node:timers/promises';
import { ResearchReportWatchService, watchFailure } from '../src/ai/research-report-watch.service.js';
import { ResearchReportRevisionService } from '../src/ai/research-report-revision.service.js';

test('manual recovery clears attempts only for an owned, unleased target', async () => {
  const query = jest.fn<any>();
  const graph = { repository: { assertEnabled: () => {}, db: { query } } };
  const docs = { getWritable: async () => ({ owner_id: 'alice', visibility: 'private' }) };
  const service = new ResearchReportRevisionService(graph as any, docs as any, {} as any, {} as any,
    { reportWatchSeconds: 10 } as any, {} as any);
  await expect(service.retry('doc', 'target', { user_id: 'bob' } as any)).rejects.toThrow('研究报告不存在');
  expect(query).not.toHaveBeenCalled();
  await service.retry('doc', 'target', { user_id: 'alice' } as any);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("JSON_REMOVE(payload,'$.watch_attempts')"), ['doc', 'target']);
  expect(query.mock.calls[0]![0]).toContain('lease_id IS NULL');
});

test('bounded transient retries use exponential delays, jitter and permanent error classification', () => {
  for (const status of [408, 409, 429, 500, 502, 503, 504]) {
    const error = new HttpException('temporary', status);
    expect([0, 1, 2, 3].map(i => watchFailure(error, i, () => 0.5).delay)).toEqual([15, 30, 60, 120]);
    expect(watchFailure(error, 4)).toEqual({ state: 'failed', attempts: 5, delay: 0 });
  }
  expect(watchFailure(new Error(), 0, () => 0).delay).toBe(12);
  expect(watchFailure(new Error(), 0, () => 1).delay).toBe(18);
  for (const status of [400, 403, 404, 410, 422, 501])
    expect(watchFailure(new HttpException('permanent', status), 0).state).toBe('review');
});

function harness(owners = ['alice']) {
  const rows = owners.map((owner_id, index) => ({ owner_id, target_id: String(index), doc_id: 'doc' + index }));
  const leases = new Map<string, string>();
  const finishes: any[][] = [], checked: any[][] = [], published: string[] = [];
  let sourceVersion = 2, reportVersion = 1, checkedVersion = 1, attempts = 0;
  const query = jest.fn<any>(async (sql: string, args: any[]) => {
    if (sql.startsWith('SELECT r.doc_id,k.doc_id')) return [];
    if (sql.includes('SKIP LOCKED')) return rows.slice(0, args[0]);
    if (sql.includes('SET lease_id=?')) leases.set(args[2], args[0]);
    if (sql.startsWith('SELECT t.payload')) {
      if (leases.get(args[0]) !== args[1]) return [];
      return [{ payload: { watch_attempts: attempts }, document_version: reportVersion, report_version: 1 }];
    }
    if (sql.startsWith('SELECT s.source_id')) return [{ source_id: 's', version: sourceVersion, checked_version: checkedVersion }];
    if (sql.startsWith('SELECT doc_id')) {
      const row = rows.find(r => args.includes(r.doc_id))!;
      return [{ ...row, document_version: reportVersion, visibility: 'private' }, { doc_id: 's', document_version: sourceVersion }];
    }
    if (sql.includes('SET lease_id=NULL')) {
      if (args[6] !== leases.get(args[5])) return { affectedRows: 0 };
      finishes.push(args);
      attempts = args[3];
      return { affectedRows: 1 };
    }
    if (sql.startsWith('UPDATE research_report_sources')) { checked.push(args); checkedVersion = args[0]; }
  });
  let active = 0, peak = 0, overlappingOwner = false;
  const processing = new Set<string>();
  const refreshParagraph = jest.fn<any>(async (doc: string, id: string, _target: unknown, _version: number, versions: Map<string, number>, context: any) => {
    if (processing.has(context.user_id)) overlappingOwner = true;
    processing.add(context.user_id);
    peak = Math.max(peak, ++active);
    await tick();
    processing.delete(context.user_id);
    active--;
    return { preview: { revision_id: doc }, persist: async () => { published.push(id + ':' + versions.get('s')); } };
  });
  const watch = new ResearchReportWatchService({ transaction: (fn: any) => fn({ query }) } as any,
    { identityByUserId: async (user_id: string) => ({ user_id }) } as any, { refreshParagraph } as any,
    { agentTimeoutSeconds: 120, agentMaxConcurrentRuns: 6, reportWatchSeconds: 10, agentGraphEnabled: true } as any);
  return { watch, checked, published, leases, finishes, refreshParagraph, query,
    peak: () => peak, overlapping: () => overlappingOwner,
    editSource: () => { sourceVersion++; }, editReport: () => { reportVersion++; } };
}

test('claim one bounded batch and serialize generations per owner while other owners make progress', async () => {
  const h = harness(['alice', 'alice', 'bob', 'carol']);
  expect(await h.watch.checkNext()).toBe(3);
  expect(h.query).toHaveBeenCalledWith(expect.stringContaining('LIMIT ? FOR UPDATE SKIP LOCKED'), [3]);
  expect(h.peak()).toBe(2);
  expect(h.overlapping()).toBe(false);
  expect(h.published.sort()).toEqual(['0:2', '1:2', '2:2']);
  expect(new Set(h.leases.values()).size).toBe(3);
});

test.each(['source', 'report', 'lease'])('a changed %s fences stale drafts and checked versions', async change => {
  const h = harness();
  const persist = jest.fn();
  h.refreshParagraph.mockImplementationOnce(async () => {
    if (change === 'source') h.editSource();
    if (change === 'report') h.editReport();
    if (change === 'lease') h.leases.set('0', 'reclaimed');
    return { preview: { revision_id: 'stale' }, persist };
  });
  await h.watch.checkNext();
  expect(persist).not.toHaveBeenCalled();
  expect(h.checked).toHaveLength(0);
  if (change === 'lease') expect(h.finishes).toHaveLength(0);
  else expect(h.finishes[0]?.slice(0, 5)).toEqual(['retry', null, 1, 0, 0]);
});

test('coalesces edits before processing, retains attempts on the same version and resets on new input', async () => {
  const h = harness();
  h.refreshParagraph.mockRejectedValue(new HttpException('busy', 429));
  for (let i = 0; i < 5; i++) await h.watch.checkNext();
  expect(h.finishes.map(row => row[3])).toEqual([1, 2, 3, 4, 5]);
  expect(h.finishes[4]?.[0]).toBe('failed');
  h.editSource(); h.editSource();
  await h.watch.checkNext();
  expect(h.finishes[5]?.[3]).toBe(1);
  expect(h.checked.at(-1)).toEqual([4, '0', 's']);
});

test('poll immediately while busy, back off on idle, stop scheduling on shutdown', async () => {
  jest.useFakeTimers();
  const h = harness();
  try {
    const check = jest.spyOn(h.watch, 'checkNext').mockResolvedValueOnce(3).mockResolvedValue(0);
    h.watch.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(10001);
    expect(check).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(10000);
    expect(check).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(19000);
    expect(check).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(4);
    await h.watch.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(100000);
    expect(check).toHaveBeenCalledTimes(4);
  } finally { jest.useRealTimers(); }
});
