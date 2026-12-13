import { afterEach, expect, jest, test } from '@jest/globals';
import { startLeaseHeartbeat } from '../src/jobs/lease-heartbeat.js';
import { IndexJobsService } from '../src/indexing/index-jobs.service.js';
import { DocumentImportsService } from '../src/document-imports/document-imports.service.js';
import type { AppConfig } from '../src/config/app-config.js';
import type { DatabaseService } from '../src/database/database.service.js';
import type { DocumentIndexRequest } from '../src/documents/document.types.js';
import type { DocumentImportRecord } from '../src/document-imports/document-import.types.js';

afterEach(() => { jest.useRealTimers(); });

test.each(['rejected', 'lost'])('heartbeat stops on %s renewal and never overlaps', async failure => {
  jest.useFakeTimers();
  let finish!: () => void;
  const renew = jest.fn(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    if (failure === 'rejected') throw new Error('mysql offline');
    return false;
  });
  const heartbeat = startLeaseHeartbeat(new Date(Date.now()+3000), renew);
  await jest.advanceTimersByTimeAsync(5000);
  expect(renew).toHaveBeenCalledTimes(1);
  finish();
  await jest.advanceTimersByTimeAsync(5000);
  expect(heartbeat.signal.aborted).toBe(true);
  expect(renew).toHaveBeenCalledTimes(1);
  heartbeat.stop();
});

const config = {indexJobLeaseSeconds:1, importJobLeaseSeconds:1, importJobMaxAttempts:3} as AppConfig;
const db = { indexJobsEnabled:false, importJobsEnabled:false } as DatabaseService;
const owner = { user_id:'owner',space_id:'space',team_ids:[] };

test('expired holders cannot revive, fail, or finish a reclaimed batch even with the same worker id', async () => {
  jest.useFakeTimers();
  const jobs = new IndexJobsService(config, db);
  const job = await jobs.enqueue({doc_id:'d',document_version:1} as DocumentIndexRequest,owner);
  const old = (await jobs.claimNext('worker'))!;
  jest.advanceTimersByTime(1001);
  expect(await jobs.heartbeat(job.job_id,'worker',old.generation)).toBe(false);
  const next = (await jobs.claimNext('worker'))!;
  expect(next.generation).toBeGreaterThan(old.generation);
  expect(await jobs.commitPublication(old)).toBe(false);
  await jobs.fail(job.job_id,'late','worker',old.generation);
  expect(await jobs.ownsLease(job.job_id,'worker',next.generation)).toBe(true);
  expect(await jobs.commitPublication(next)).toBe(true);
});

test('a late import cannot publish or overwrite the replacement preview', async () => {
  jest.useFakeTimers();
  const imports = new DocumentImportsService(config,db,{} as never,{} as never,{} as never,{} as never,{} as never,{} as never);
  const job = imports['makeJob']('imp',owner,1,new Date());
  imports['jobs'].set(job.job_id,job);
  imports['imports'].set('imp',{import_id:'imp',latest_job_id:job.job_id,status:'queued'} as DocumentImportRecord);
  const old = (await imports.claimNext('w'))!;
  jest.advanceTimersByTime(1001);
  const current = (await imports.claimNext('w'))!;
  expect(await imports.workerPatch(current,{status:'review_ready',parsed_content:'new'},'succeeded')).toBe(true);
  expect(await imports.workerPatch(old,{parsed_content:'stale'})).toBe(false);
  await imports.fail(old,'too late');
  expect(imports['imports'].get('imp')).toMatchObject({status:'review_ready',parsed_content:'new'});
});
