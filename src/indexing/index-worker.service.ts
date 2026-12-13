import { startLeaseHeartbeat } from '../jobs/lease-heartbeat.js';
import { contextForJob } from './index-job.types.js';
import { Injectable, Optional } from '@nestjs/common';
import { ArticleRepository } from '../articles/article.repository.js';
import type { IndexJobRecord } from './index-job.types.js';
import { IndexJobsService } from './index-jobs.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { RetrievalService } from '../retrieval/retrieval.service.js';
import { VectorStoreService } from '../retrieval/vector-store.service.js';
import { AppConfig } from '../config/app-config.js';

@Injectable()
export class IndexWorkerService {
  constructor(
    private readonly jobs: IndexJobsService,
    private readonly documents: DocumentsService,
    private readonly retrieval: RetrievalService,
    private readonly store: VectorStoreService,
    private readonly config: AppConfig,
    @Optional() private readonly articleDrafts?: ArticleRepository,
  ) {}
  private cursor = '';

  /** Advance by one ready document per maintenance tick. Rebuild from the original
   * indexed payload (including extracted asset text), never from a stale version. */
  async reconcileOnce(docId?: string): Promise<void> {
    const row = docId ? await this.documents.get(docId) : await this.documents.nextPublishedIndex(this.cursor);
    if (!docId) this.cursor = row?.doc_id ?? '';
    if (!row?.active_index_batch || !row.latest_index_job_id || row.index_status !== 'ready' ||
        row.active_index_version !== row.document_version || row.deleted_at) return;
    const batch = row.active_index_batch;
    const count = await this.store.countBatch(row.doc_id, batch);
    await this.documents.activateCurrent(row.doc_id, row.document_version, async manager => {
      const current = await this.documents.get(row.doc_id, manager);
      if (current?.active_index_batch !== batch || current.index_status !== 'ready') return;
      if (count === current.chunk_count) {
        await this.store.pruneBatches(row.doc_id, row.document_version, batch);
        return;
      }
      const source = await this.jobs.get(row.latest_index_job_id!);
      if (!source || source.status !== 'succeeded' || source.doc_id !== row.doc_id ||
          source.document_version !== row.document_version || (this.articleDrafts &&
          !(await this.articleDrafts.eligible(row.doc_id, row.document_version)))) return;
      const repair = await this.jobs.enqueue(source.request_payload, contextForJob(source), true, manager);
      if (manager) await manager.query(
        "UPDATE knowledge_documents SET index_status='queued',latest_index_job_id=? WHERE doc_id=?",
        [repair.job_id, row.doc_id]);
      else await this.documents.markQueued(row.doc_id, repair.job_id, row.document_version);
    });
  }

  async runOnce(workerId: string, targetJobId?: string): Promise<IndexJobRecord | null> {
    const job = await this.jobs.claimNext(workerId, targetJobId);
    if (!job) return null;
    const { job_id: id, doc_id: doc, generation, document_version: version } = job;
    const batch = id + ':' + generation;
    const lease = startLeaseHeartbeat(job.lease_expires_at!, () => this.jobs.heartbeat(id, workerId, generation));
    const owns = async () => !lease.signal.aborted && await this.jobs.ownsLease(id, workerId, generation);
    const eligible = () => !this.articleDrafts || this.articleDrafts.eligible(doc, version);
    let committing = false;
    try {
      if (job.config_fingerprint !== this.config.configFingerprint)
        throw new Error('Index worker configuration fingerprint mismatch');
      const current = await this.documents.get(doc);
      if (!current || current.deleted_at || current.document_version !== version || !(await eligible()))
        return await this.jobs.supersede(id, workerId, generation);
      if (!(await owns())) return this.jobs.get(id);
      if (!(await this.documents.markIndexing(doc, version, id, generation)))
        return await this.jobs.supersede(id, workerId, generation);
      const count = await this.retrieval.indexDocument(job.request_payload, false, batch, lease.signal);
      if (!(await owns())) {
        await this.store.deleteBatch(doc, batch);
        return this.jobs.get(id);
      }
      await this.store.publishBatch(doc, batch);
      if (await this.store.countBatch(doc, batch) !== count) throw new Error('Incomplete index batch');
      let published = false;
      await this.documents.activateCurrent(doc, version, async manager => {
        if (!(await eligible())) return;
        lease.signal.throwIfAborted();
        // A lost commit acknowledgement must never trigger deletion of a committed batch.
        committing = true;
        if (!(await this.jobs.commitPublication(job, manager))) {
          committing = false;
          return;
        }
        await this.documents.markReady(doc, count, version, manager, batch, id);
        published = true;
      });
      if (!published) {
        await this.store.deleteBatch(doc, batch);
        return await this.jobs.supersede(id, workerId, generation);
      }
      try { await this.reconcileOnce(doc); }
      catch (error) { console.warn('Index maintenance deferred', error); }
      return this.jobs.get(id);
    } catch (error) {
      const owned = await owns();
      // A rollback leaves this attempt running. An ambiguous commit must be
      // checked against the durable lease before removing any published data.
      if (!committing || owned) await this.store.deleteBatch(doc, batch).catch(() => undefined);
      if (!owned) return this.jobs.get(id);
      const updated = await this.jobs.fail(id, describeWorkerError(error), workerId, generation);
      if (updated.generation !== generation) return updated;
      const current = await this.documents.get(doc);
      if (current && !current.deleted_at && current.document_version === version &&
          (!current.latest_index_job_id || current.latest_index_job_id === id)) {
        if (updated.status === 'failed') await this.documents.markFailed(doc, updated.error ?? 'Indexing failed', version, id);
        if (updated.status === 'retry_wait') await this.documents.markQueued(doc, id, version);
      }
      return updated;
    } finally {
      lease.stop();
    }
  }
}

function describeWorkerError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const apiError = error as Error & {
    status?: unknown;
    statusText?: unknown;
    data?: unknown;
  };
  const details: string[] = [error.message];
  if (apiError.status != null) details.push(`status=${String(apiError.status)}`);
  if (apiError.statusText && apiError.statusText !== error.message) {
    details.push(`statusText=${String(apiError.statusText)}`);
  }
  if (apiError.data != null) {
    try {
      details.push(`response=${JSON.stringify(apiError.data)}`);
    } catch {
      details.push(`response=${String(apiError.data)}`);
    }
  }
  return details.join('; ');
}
