import { ConversationConstraintsService } from '../ai/conversation-constraints.service.js';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { AccessContext, Visibility } from '../common/types.js';
import { AppConfig } from '../config/app-config.js';
import { DatabaseService } from '../database/database.service.js';
import { publicAsset } from '../documents/assets/asset.types.js';
import type { DocumentAssetRecord } from '../documents/assets/asset.types.js';
import { AssetsService } from '../documents/assets/assets.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { toIndexRequest, type DocumentRecord } from '../documents/document.types.js';
import { IndexJobsService } from '../indexing/index-jobs.service.js';
import type { IndexJobRecord } from '../indexing/index-job.types.js';
import { DocumentMemoryJobsService } from '../documents/document-memory/document-memory-jobs.service.js';
import { DocumentMemoryService } from '../documents/document-memory/document-memory.service.js';
import { PersistentJobStore } from '../jobs/persistent-job-store.js';
import { BLOB_STORAGE, type BlobStorage } from '../storage/blob-storage.js';
import type { DocumentImportDraftDto } from '../common/dto.js';
import type { DocumentImportRecord, ImportJobRecord } from './document-import.types.js';
import {
  DocumentImportsRepository,
  mapImportJobRow,
} from './document-imports.repository.js';
import { validateDocumentFile } from '../uploads/document-signature.js';

@Injectable()
export class DocumentImportsService {
  private readonly imports = new Map<string, DocumentImportRecord>();
  private readonly jobs = new Map<string, ImportJobRecord>();
  private readonly jobStore: PersistentJobStore<ImportJobRecord>;
  private readonly repository: DocumentImportsRepository;

  constructor(
    private readonly config: AppConfig,
    private readonly database: DatabaseService,
    private readonly assets: AssetsService,
    private readonly documents: DocumentsService,
    private readonly indexJobs: IndexJobsService,
    private readonly memoryJobs: DocumentMemoryJobsService,
    private readonly documentMemory: DocumentMemoryService,
    @Inject(BLOB_STORAGE) private readonly blobs: BlobStorage,
    private readonly constraints?: ConversationConstraintsService,
  ) {
    this.repository = new DocumentImportsRepository(database);
    this.jobStore = new PersistentJobStore({
      database: this.database,
      enabled: () => this.database.importJobsEnabled,
      tableName: 'document_import_jobs',
      leaseSeconds: () => this.config.importJobLeaseSeconds,
      jobs: this.jobs,
      mapRow: mapImportJobRow,
    });
  }

  async createUpload(input: {
    data: Readable; filename: string; mime_type: string; title: string; visibility: Visibility;
    team_id: string | null; tags: string[]; folder: string | null; context: AccessContext;
  }): Promise<DocumentImportRecord> {
    const importId = randomUUID().replaceAll('-', '');
    const storageKey = `spaces/${input.context.space_id}/imports/${importId}/source/${safeFilename(input.filename)}`;
    const stored = await this.blobs.putStream(
      storageKey,
      input.data,
      this.config.importMaxUploadMb * 1024 * 1024,
    );
    try {
      const extension = input.filename.toLowerCase().endsWith('.pdf') ? '.pdf' : '.docx';
      try {
        await this.blobs.materialize(storageKey, (path) =>
          validateDocumentFile(path, extension),
        );
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : 'Uploaded document is invalid.',
        );
      }
      const source = await this.assets.create({
        space_id: input.context.space_id, owner_id: input.context.user_id, import_id: importId,
        doc_id: null, kind: 'source', filename: input.filename, mime_type: input.mime_type,
        byte_size: stored.byteSize, sha256: stored.sha256, storage_key: storageKey,
        page_number: null, ordinal: null, width: null, height: null, ocr_text: '', description: '',
        analysis_status: 'ready', analysis_error: null,
      });
      const now = new Date();
      const job = this.makeJob(importId, input.context, 1, now);
      const record: DocumentImportRecord = {
        import_id: importId, space_id: input.context.space_id, owner_id: input.context.user_id,
        visibility: input.visibility, team_id: input.team_id, tags: input.tags, folder: input.folder,
        title: input.title, filename: input.filename, mime_type: input.mime_type,
        file_size: stored.byteSize, sha256: source.sha256, source_asset_id: source.asset_id,
        status: 'queued', progress: 5, stage: '等待解析', parsed_content: '', editor_content: null,
        parser_version: null, error: null, document_id: null, latest_job_id: job.job_id,
        created_at: now, updated_at: now,
      };
      if (this.database.importJobsEnabled) {
        await this.repository.create(record, job);
      } else { this.imports.set(importId, record); this.jobs.set(job.job_id, job); }
      return this.withAssets(record);
    } catch (error) {
      await this.assets.removeWhere({ import_id: importId });
      await this.blobs.delete(storageKey);
      throw error;
    }
  }

  async get(importId: string): Promise<DocumentImportRecord | null> {
    let record: DocumentImportRecord | null;
    if (!this.database.importJobsEnabled) record = this.imports.get(importId) ?? null;
    else record = await this.repository.findById(importId);
    return record ? this.withAssets(record) : null;
  }

  async require(importId: string): Promise<DocumentImportRecord> {
    const record = await this.get(importId);
    if (!record) throw new NotFoundException('Document import not found.');
    return record;
  }

  assertOwner(record: DocumentImportRecord, context: AccessContext): void {
    if (record.space_id !== context.space_id || record.owner_id !== context.user_id) {
      throw new ForbiddenException('Document import access denied.');
    }
  }

  async saveDraft(importId: string, request: DocumentImportDraftDto): Promise<DocumentImportRecord> {
    const record = await this.require(importId);
    if (!['review_ready', 'failed'].includes(record.status)) throw new ConflictException('Import is not ready for editor updates.');
    return this.patch(importId, {
      title: request.title ?? record.title,
      parsed_content: request.content ?? record.parsed_content,
      editor_content: request.editor_content === undefined ? record.editor_content : request.editor_content,
    });
  }

  async confirm(importId: string, context: AccessContext): Promise<{
    document: DocumentRecord;
    assets: DocumentAssetRecord[];
    job: IndexJobRecord;
  }> {
    if (this.database.metadataEnabled && this.database.indexJobsEnabled && this.database.importJobsEnabled) {
      const ids = await this.database.transaction(async (manager) => {
        const record = await this.repository.lockImport(manager, importId);
        if (!record) throw new NotFoundException('Document import not found.');
        this.assertOwner(record, context);
        if (record.status === 'confirmed' && record.document_id) {
          return {
            docId: record.document_id,
            jobId: await this.repository.latestDocumentJobId(manager, record.document_id),
          };
        }
        if (record.status !== 'review_ready') {
          throw new ConflictException('Import must be reviewed before confirmation.');
        }
        if (!record.parsed_content.trim()) {
          throw new BadRequestException('Parsed document content is empty.');
        }

        const docId = `import_${record.import_id}`;
        const assets = await this.repository.lockAssets(manager, importId);
        const existingDocument = await this.repository.lockDocument(manager, docId);
        let document: DocumentRecord;
        if (existingDocument) {
          document = existingDocument;
          if (document.source_import_id !== importId) {
            throw new ConflictException('Import document id is already owned by another source.');
          }
        } else {
          const now = new Date();
          document = {
            doc_id: docId,
            space_id: record.space_id,
            title: record.title,
            content: record.parsed_content,
            visibility: record.visibility,
            source_type: record.visibility === 'team'
              ? 'team_doc'
              : record.visibility === 'public' ? 'public_article' : 'note',
            tags: [...record.tags],
            team_id: record.team_id,
            owner_id: record.owner_id,
            url: null,
            editor_content: record.editor_content,
            source_import_id: record.import_id,
            document_version: 1,
            index_status: 'pending',
            active_index_version: null,
            latest_index_job_id: null,
            chunk_count: 0,
            indexed_at: null,
            index_error: null,
            created_at: now,
            updated_at: now,
          };
          await this.repository.insertDocument(manager, document);
        }

        const dedupeKey = `${docId}:${document.document_version}`;
        let jobId = await this.repository.findIndexJobId(
          manager,
          document.latest_index_job_id,
          dedupeKey,
        );
        if (!jobId) {
          const now = new Date();
          jobId = randomUUID().replaceAll('-', '');
          const job: IndexJobRecord = {
            job_id: jobId,
            doc_id: docId,
            document_version: document.document_version,
            generation: await this.repository.nextIndexGeneration(
              manager,
              docId,
              document.document_version,
            ),
            status: 'queued',
            attempts: 0,
            max_attempts: this.config.indexJobMaxAttempts,
            requested_by: context.user_id,
            space_id: context.space_id,
            request_payload: {
              ...toIndexRequest(document),
              content: buildIndexContent(document.content, assets),
            },
            config_fingerprint: this.config.configFingerprint,
            dedupe_key: dedupeKey,
            worker_id: null,
            lease_expires_at: null,
            next_run_at: now,
            error: null,
            created_at: now,
            started_at: null,
            finished_at: null,
            updated_at: now,
          };
          await this.repository.insertIndexJob(manager, job);
        }

        const now = new Date();
        await this.repository.confirm(manager, importId, docId, jobId, assets, now);
        return { docId, jobId };
      });
      if (!ids.jobId) throw new ConflictException('Confirmed import has no index job.');
      await this.queueDocumentMemory(await this.documents.require(ids.docId), context);
      return this.confirmationResponse(ids.docId, ids.jobId);
    }

    const record = await this.require(importId);
    this.assertOwner(record, context);
    if (record.status === 'confirmed' && record.document_id) {
      const confirmedDocument = await this.documents.require(record.document_id);
      if (!confirmedDocument.latest_index_job_id) throw new ConflictException('Confirmed import has no index job.');
      return this.confirmationResponse(record.document_id, confirmedDocument.latest_index_job_id);
    }
    if (record.status !== 'review_ready') throw new ConflictException('Import must be reviewed before confirmation.');
    if (!record.parsed_content.trim()) throw new BadRequestException('Parsed document content is empty.');
    const docId = `import_${record.import_id}`;
    const assets = await this.assets.list({ import_id: importId });
    let document = await this.documents.get(docId);
    if (!document) {
      document = await this.documents.create({
        doc_id: docId,
        title: record.title,
        content: record.parsed_content,
        editor_content: record.editor_content,
        source_import_id: record.import_id,
        visibility: record.visibility,
        source_type: record.visibility === 'team' ? 'team_doc' : record.visibility === 'public' ? 'public_article' : 'note',
        tags: record.tags,
        team_id: record.team_id,
        index_now: true,
        asset_ids: assets.map((asset) => asset.asset_id),
      }, context);
    }
    let job = document.latest_index_job_id ? await this.indexJobs.get(document.latest_index_job_id) : null;
    if (!job) {
      job = await this.indexJobs.enqueue({
        ...toIndexRequest(document),
        content: buildIndexContent(document.content, assets),
      }, context);
      await this.documents.markQueued(document.doc_id, job.job_id);
    }
    await this.assets.link(assets.map((asset) => asset.asset_id), document.doc_id, context);
    await this.queueDocumentMemory(document, context);
    await this.patch(importId, {
      status: 'confirmed', stage: '已保存到知识库', document_id: document.doc_id,
      progress: 100, error: null,
    });
    return this.confirmationResponse(document.doc_id, job.job_id);
  }

  private async confirmationResponse(docId: string, jobId: string): Promise<{
    document: DocumentRecord;
    assets: DocumentAssetRecord[];
    job: IndexJobRecord;
  }> {
    const document = await this.documents.require(docId);
    const job = await this.indexJobs.get(jobId);
    if (!job) throw new ConflictException('Confirmed import index job is missing.');
    return { document, assets: await this.assets.list({ doc_id: docId }), job };
  }

  async patch(importId: string, values: Partial<DocumentImportRecord>): Promise<DocumentImportRecord> {
    const current = await this.require(importId);
    const next = { ...current, ...values, assets: undefined, updated_at: new Date() };
    if (this.database.importJobsEnabled) {
      await this.repository.patch(importId, values, next.updated_at);
    } else this.imports.set(importId, next);
    return this.withAssets(next);
  }

  async retry(importId: string, context: AccessContext): Promise<DocumentImportRecord> {
    const current = await this.require(importId);
    if (!['failed', 'retry_wait', 'review_ready'].includes(current.status)) throw new ConflictException('Import cannot be retried.');
    const generation = await this.nextGeneration(importId);
    const job = this.makeJob(importId, context, generation, new Date());
    if (this.database.importJobsEnabled) {
      await this.repository.insertJob(job);
    } else this.jobs.set(job.job_id, job);
    return this.patch(importId, { status: 'queued', stage: '等待解析', progress: 5, error: null, latest_job_id: job.job_id });
  }

  async claimNext(workerId: string): Promise<ImportJobRecord | null> {
    const claimed = await this.jobStore.claimNext(workerId);
    if (claimed && !(await this.workerPatch(claimed, { status: 'parsing', progress: 15, stage: '解析文档结构', error: null }))) {
      await this.finishJob(claimed, 'canceled', 'Import replaced');
      return null;
    }
    return claimed;
  }

  async heartbeat(job: ImportJobRecord): Promise<boolean> {
    return this.jobStore.heartbeat(job.job_id, job.worker_id ?? '', job.generation);
  }

  async ownsLease(job: ImportJobRecord): Promise<boolean> {
    return this.jobStore.ownsLease(job.job_id, job.worker_id, job.generation);
  }

  /** Progress and terminal state belong to the latest, still leased attempt only. */
  async workerPatch(job: ImportJobRecord, values: Partial<DocumentImportRecord>,
    finish?: 'succeeded' | 'failed' | 'retry_wait', nextRunAt = job.next_run_at): Promise<boolean> {
    const now = new Date();
    if (this.database.importJobsEnabled) return this.database.transaction(async manager => {
      const [owned] = await manager.query(
        `SELECT j.job_id FROM document_import_jobs j JOIN document_imports d
           ON d.import_id=j.import_id AND d.latest_job_id=j.job_id
         WHERE j.job_id=? AND j.worker_id=? AND j.generation=? AND j.status='running'
           AND j.lease_expires_at>UTC_TIMESTAMP(6) AND d.status<>'canceled' FOR UPDATE`,
        [job.job_id, job.worker_id, job.generation]);
      if (!owned) return false;
      await this.repository.patch(job.import_id, values, now, manager);
      if (finish) await manager.query(
        `UPDATE document_import_jobs SET status=?, error=?, next_run_at=?, worker_id=NULL,
           lease_expires_at=NULL, finished_at=?, updated_at=? WHERE job_id=?`,
        [finish, values.error ?? null, nextRunAt, finish === 'retry_wait' ? null : now, now, job.job_id]);
      return true;
    });
    const record = this.imports.get(job.import_id);
    const active = this.jobs.get(job.job_id);
    if (!record || record.latest_job_id !== job.job_id || record.status === 'canceled' ||
        active?.status !== 'running' || active.generation !== job.generation ||
        active.worker_id !== job.worker_id || !active.lease_expires_at || active.lease_expires_at <= now) return false;
    this.imports.set(job.import_id, { ...record, ...values, updated_at: now });
    if (finish) await this.finishJob(job, finish, values.error ?? null, nextRunAt);
    return true;
  }

  async fail(job: ImportJobRecord, error: string): Promise<void> {
    const terminal = job.attempts >= job.max_attempts;
    const status = terminal ? 'failed' : 'retry_wait';
    const delays = [30, 120, 600];
    const delay = delays[Math.min(Math.max(job.attempts - 1, 0), delays.length - 1)]!;
    await this.workerPatch(job, { status, stage: terminal ? '解析失败' : '等待重试', error: error.slice(0, 2000) },
      status, new Date(Date.now() + delay * 1000));
  }

  async remove(importId: string): Promise<void> {
    const current = await this.require(importId);
    if (['uploaded', 'queued', 'parsing', 'retry_wait'].includes(current.status)) {
      await this.jobStore.cancelWhere({
        whereSql: 'import_id=?',
        params: [importId],
        predicate: (job) => job.import_id === importId,
        error: 'Canceled by user',
      });
      await this.patch(importId, { status: 'canceled', stage: '已取消', error: null });
      return;
    }
    await this.constraints?.deleteDocument(importId, 'import');
    await this.assets.removeWhere({ import_id: importId });
    if (this.database.importJobsEnabled) {
      await this.repository.delete(importId);
    } else {
      this.imports.delete(importId);
    }
    await this.jobStore.deleteWhere({
      whereSql: 'import_id=?',
      params: [importId],
      predicate: (job) => job.import_id === importId,
    });
  }

  async cleanupExpired(): Promise<number> {
    const cutoff = new Date(Date.now() - this.config.importRetentionDays * 86400_000);
    const ids = !this.database.importJobsEnabled
      ? [...this.imports.values()].filter((item) => item.status !== 'confirmed' && item.updated_at < cutoff).map((item) => item.import_id)
      : await this.repository.listExpiredIds(cutoff);
    for (const id of ids) await this.remove(id);
    return ids.length;
  }

  private async queueDocumentMemory(document: DocumentRecord, context: AccessContext): Promise<void> {
    if (!this.config.documentMemoryEnabled || !document.content.trim()) return;
    try {
      await this.memoryJobs.enqueue(document, context);
    } catch (error) {
      await this.documentMemory.markPending(document);
      await this.documentMemory.markFailed(
        document.doc_id,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async withAssets(record: DocumentImportRecord): Promise<DocumentImportRecord> {
    return { ...record, assets: (await this.assets.list({ import_id: record.import_id })).map(publicAsset) };
  }

  private makeJob(importId: string, context: AccessContext, generation: number, now: Date): ImportJobRecord {
    return { job_id: randomUUID().replaceAll('-',''), import_id: importId, status: 'queued', attempts: 0,
      max_attempts: this.config.importJobMaxAttempts, generation, requested_by: context.user_id,
      space_id: context.space_id, config_fingerprint: this.config.configFingerprint,
      worker_id: null, lease_expires_at: null, next_run_at: now,
      error: null, created_at: now, started_at: null, finished_at: null, updated_at: now };
  }

  private async nextGeneration(importId: string): Promise<number> {
    if (!this.database.importJobsEnabled) return Math.max(0, ...[...this.jobs.values()].filter((job)=>job.import_id===importId).map((job)=>job.generation)) + 1;
    return this.repository.nextGeneration(importId);
  }

  private async finishJob(job: ImportJobRecord, status: ImportJobRecord['status'], error: string | null, nextRunAt = job.next_run_at): Promise<void> {
    await this.jobStore.finish(job.job_id, status, {
      error,
      nextRunAt,
      workerId: job.worker_id,
      generation: job.generation,
    });
  }
}

export function buildIndexContent(content: string, assets: DocumentAssetRecord[]): string {
  const sections = assets
    .filter((asset) => asset.kind !== 'source' && (asset.ocr_text || asset.description))
    .map((asset) => {
      const location = [
        asset.ordinal == null ? '' : `图片 ${asset.ordinal}`,
        asset.page_number == null ? '' : `第 ${asset.page_number} 页`,
      ].filter(Boolean).join('，');
      const text = [asset.ocr_text, asset.description].filter(Boolean).join('\n\n');
      return `### ${location || '图片内容'}\n\n${text}`;
    });
  return sections.length
    ? `${content.trim()}\n\n## 图片可检索内容\n\n${sections.join('\n\n')}`
    : content;
}

export function safeFilename(filename: string): string {
  const safe = filename.split(/[\\/]/u).at(-1)?.trim().replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0,512);
  if (!safe || safe === '.' || safe === '..') throw new BadRequestException('Invalid filename.');
  return safe;
}
