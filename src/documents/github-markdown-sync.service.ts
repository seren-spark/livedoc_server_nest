import { Injectable, Logger, NotFoundException, ServiceUnavailableException, type OnModuleDestroy, type OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { AccessContext } from '../common/types.js';
import { DatabaseService } from '../database/database.service.js';
import { IndexJobsService } from '../indexing/index-jobs.service.js';
import { DocumentsRepository } from './documents.repository.js';
import { toIndexRequest, type DocumentRecord } from './document.types.js';
import { VectorStoreService } from '../retrieval/vector-store.service.js';
import { drainGithubCleanup, retireGithubFiles } from './github-source-cleanup.js';
import { readGithubBatch, SYNC_LIMITS, GithubAccessUnconfirmed, GithubMarkdownClient, GithubRateLimited, GithubSourceUnavailable, syncSourcePool, githubDocumentId, parseGithubSources, type GithubSource } from './github-markdown-source.js';

interface FileRecord { doc_id: string; blob_sha: string; path: string }
interface SyncDocument { id: string; path: string; sha: string; content: string }
interface SyncState { state: string; revision: string | null; checked_at: Date | null; error: string | null }

@Injectable()
export class GithubMarkdownSyncService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly sources = parseGithubSources(process.env.GITHUB_MARKDOWN_SOURCES);
  private readonly retired = new Set((process.env.GITHUB_MARKDOWN_RETIRED_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean));
  private readonly retries = new Map<string, { count: number; after: number }>();
  private readonly repository: DocumentsRepository;
  private readonly github = new GithubMarkdownClient();
  private readonly logger = new Logger(GithubMarkdownSyncService.name);
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;

  constructor(private readonly db: DatabaseService, private readonly jobs: IndexJobsService, private readonly vectors: VectorStoreService) {
    if (this.sources.some(source => this.retired.has(source.id))) throw new Error('Active GitHub source cannot also be retired');
    this.repository = new DocumentsRepository(db);
  }

  onApplicationBootstrap() {
    if (!this.available) return;
    const poll = () => {
      this.sweep ??= this.syncAll().catch(() => this.logger.warn('GitHub 文档同步失败，将在下一轮重试'))
        .finally(() => { this.sweep = undefined; });
    };
    this.timer = setInterval(poll, SYNC_LIMITS.pollMs);
    this.timer.unref();
    poll();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.sweep;
  }

  async list(context: AccessContext) {
    if (!this.available) return [];
    return Promise.all(this.sources.filter(source => this.owns(source, context)).map(source => this.status(source)));
  }

  async syncForUser(id: string, context: AccessContext) {
    const source = this.sources.find(item => item.id === id && this.owns(item, context));
    if (!source) throw new NotFoundException('GitHub 文档来源不存在');
    if (!this.available) throw new ServiceUnavailableException('GitHub 文档同步需要 MySQL 文档和索引任务存储');
    await this.sync(source, true);
    return this.status(source);
  }

  private get available() {
    return this.db.metadataEnabled && this.db.indexJobsEnabled;
  }

  private owns(source: GithubSource, context: AccessContext) {
    return source.user_id === context.user_id && source.space_id === context.space_id;
  }

  private async syncAll() {
    await this.syncSources();
    await drainGithubCleanup(this.db, this.vectors, () => this.logger.warn('GitHub 旧索引清理失败，将自动重试'));
  }

  private async syncSources() {
    const current = new Set(this.sources.map(source => source.id));
    const stored = await this.db.query<{ source_id: string; state: string }>("SELECT source_id,state FROM github_source_sync WHERE state <> 'revoked'");
    const paused = new Set(stored.filter(row => row.state === 'suspended').map(row => row.source_id));
    const missing = stored.filter(row => !current.has(row.source_id) && (!paused.has(row.source_id) || this.retired.has(row.source_id)));
    await syncSourcePool(missing, async ({ source_id }) => {
      const retired = this.retired.has(source_id);
      const lease = await this.claim(source_id);
      if (lease) await this.finish(source_id, lease, retired ? 'revoked' : 'suspended', null, []);
    }, row => this.logger.warn(`无法暂停来源 ${row.source_id}`));
    await syncSourcePool(this.sources, async source => {
      if (paused.has(source.id) && !process.env[source.token_env]?.trim()) return;
      if ((this.retries.get(source.id)?.after ?? 0) <= Date.now() || !process.env[source.token_env]?.trim())
        await this.sync(source);
    }, source => this.logger.warn(`来源 ${source.id} 同步异常`));
  }

  private async status(source: GithubSource) {
    const [sync] = await this.db.query<SyncState>(
      'SELECT state,revision,checked_at,error FROM github_source_sync WHERE source_id=?', [source.id],
    );
    const files = await this.db.query<{ doc_id: string; path: string; blob_sha: string; index_status: string }>(
      `SELECT f.doc_id,f.path,f.blob_sha,d.index_status FROM github_source_files f
       JOIN knowledge_documents d ON d.doc_id=f.doc_id WHERE f.source_id=? AND f.active=TRUE AND d.deleted_at IS NULL
       AND d.owner_id=? AND d.space_id=? ORDER BY f.path`, [source.id, source.user_id, source.space_id],
    );
    return { id: source.id, repository: `${source.owner}/${source.repo}`, ref: source.ref,
      ...(sync ?? { state: 'pending', revision: null, checked_at: null, error: null }), files };
  }

  private async claim(id: string) {
    await this.db.query("INSERT IGNORE INTO github_source_sync(source_id,state) VALUES(?,'pending')", [id]);
    const lease = randomUUID();
    const result = await this.db.source.query(
      `UPDATE github_source_sync SET lease_id=?,lease_until=TIMESTAMPADD(SECOND,${SYNC_LIMITS.leaseSeconds},UTC_TIMESTAMP(6)),state='syncing'
       WHERE source_id=? AND (lease_until IS NULL OR lease_until<=UTC_TIMESTAMP(6))`, [lease, id],
    );
    return result.affectedRows === 1 ? lease : null;
  }

  private async sync(source: GithubSource, manual = false) {
    const lease = await this.claim(source.id);
    if (!lease) return;
    try {
      const token = process.env[source.token_env]?.trim();
      if (!token) {
        await this.finish(source.id, lease, 'suspended', null, []);
        return;
      }
      const existing = await this.db.query<FileRecord>(
        'SELECT doc_id,blob_sha,path FROM github_source_files WHERE source_id=? AND active=TRUE', [source.id],
      );
      // Retire the previous binding before a network failure can leave it readable.
      if (existing.some(file => githubDocumentId(source, file.path) !== file.doc_id)) {
        await this.finish(source.id, lease, 'suspended', null, []);
        this.retries.delete(source.id);
        return;
      }
      const signal = AbortSignal.timeout(SYNC_LIMITS.requestMs);
      const snapshot = await this.github.snapshot(source, token, signal);
      const versions = new Map(existing.map(file => [file.doc_id, file.blob_sha]));
      const paths = snapshot.files.map(file => ({ ...file, id: githubDocumentId(source, file.path) }));
      const updates: SyncDocument[] = [];
      for (let offset = 0; offset < paths.length; offset += SYNC_LIMITS.downloadConcurrency) {
        const batch = paths.slice(offset, offset + SYNC_LIMITS.downloadConcurrency).filter(file => versions.get(file.id) !== file.sha);
        updates.push(...await readGithubBatch(batch.map(async file => ({
          ...file, content: await this.github.read(source, token, file.sha, signal),
        }))));
      }
      await this.finish(source.id, lease, 'ready', snapshot.revision, paths.map(file => file.id), source, updates, manual);
      this.retries.delete(source.id);
    } catch (error) {
      if (error instanceof GithubSourceUnavailable) {
        this.retries.delete(source.id);
        await this.finish(source.id, lease, error instanceof GithubAccessUnconfirmed ? 'suspended' : 'revoked', null, []);
      } else {
        const limited = error instanceof GithubRateLimited;
        const count = Math.min(5, (this.retries.get(source.id)?.count ?? 0) + 1);
        this.retries.set(source.id, { count, after: Date.now() + Math.min(SYNC_LIMITS.maxBackoffMs, (limited ? 120_000 : 60_000) * 2 ** (count - 1)) });
        await this.db.query(
          `UPDATE github_source_sync SET state='error',error=?,checked_at=UTC_TIMESTAMP(6),lease_id=NULL,lease_until=NULL
           WHERE source_id=? AND lease_id=?`, [limited ? 'GitHub 限流，稍后重试' : '同步失败，保留最近一次成功同步的版本', source.id, lease],
        );
      }
    }
  }

  private async finish(id: string, lease: string, state: 'ready' | 'revoked' | 'suspended', revision: string | null,
    present: string[], source?: GithubSource, updates: SyncDocument[] = [], manual = false) {
    await this.db.transaction(async manager => {
      const lock = await manager.query(
        'SELECT source_id FROM github_source_sync WHERE source_id=? AND lease_id=? FOR UPDATE', [id, lease],
      );
      if (!lock.length) return;
      const suspend = state === 'suspended';
      if (suspend) this.logger.warn(`GitHub 来源 ${id} 无法确认配置或权限，暂停访问`);
      if (!suspend) await retireGithubFiles(manager, id, present);
      const missing = present.length ? `AND f.doc_id NOT IN (${present.map(() => '?').join(',')})` : '';
      await manager.query(
        `UPDATE github_source_files f JOIN knowledge_documents d ON d.doc_id=f.doc_id
         SET f.active=FALSE,d.deleted_at=UTC_TIMESTAMP(6),d.content=IF(?,d.content,''),d.editor_content=NULL,
             d.document_version=d.document_version+1,d.active_index_version=NULL,d.active_index_batch=NULL,
             d.latest_index_job_id=NULL,d.index_status='pending',d.updated_at=UTC_TIMESTAMP(6)
         WHERE f.source_id=? AND (f.active=TRUE OR (?=FALSE AND d.content<>'')) ${missing}`, [suspend, id, suspend, ...present],
      );
      if (source) {
        for (const file of updates) await this.publish(source, file, manager);
        await this.repairIndexes(source, manager, manual);
      }
      await manager.query(
        `UPDATE github_source_sync SET state=?,revision=?,checked_at=UTC_TIMESTAMP(6),error=?,lease_id=NULL,lease_until=NULL
         WHERE source_id=? AND lease_id=?`, [state, revision, suspend ? '无法确认配置或权限，已暂停访问并保留资料' : null, id, lease],
      );
    });
  }

  // SHA tracks content, not index health. Rebuild the same version under the source lease.
  private async repairIndexes(source: GithubSource, manager: EntityManager, manual: boolean) {
    const candidates: { doc_id: string }[] = await manager.query(
      `SELECT d.doc_id FROM github_source_files f JOIN knowledge_documents d ON d.doc_id=f.doc_id
       WHERE f.source_id=? AND f.active=TRUE AND d.deleted_at IS NULL
       AND d.owner_id=? AND d.space_id=?
       AND (d.index_status<>'ready' OR NOT (d.active_index_version <=> d.document_version) OR d.active_index_batch IS NULL)
       AND NOT EXISTS (SELECT 1 FROM index_jobs j WHERE j.doc_id=d.doc_id AND j.document_version=d.document_version
                       AND j.status IN ('queued','running','retry_wait'))
       AND (? OR (SELECT COUNT(*)<=? AND COALESCE(MAX(j.updated_at)<=TIMESTAMPADD(SECOND,-?,UTC_TIMESTAMP(6)),TRUE)
                  FROM index_jobs j WHERE j.doc_id=d.doc_id AND j.document_version=d.document_version))
       FOR UPDATE`,
      [source.id, source.user_id, source.space_id, manual, SYNC_LIMITS.maxAutoRepairs, SYNC_LIMITS.repairDelaySeconds],
    );
    for (const { doc_id } of candidates) {
      const record = await this.repository.findById(doc_id, manager);
      if (!record || record.deleted_at) continue;
      const job = await this.jobs.enqueue(toIndexRequest(record), {
        user_id: source.user_id, space_id: source.space_id, team_ids: [],
      }, true, manager);
      await manager.query(`UPDATE knowledge_documents SET latest_index_job_id=?,index_status='queued',
        index_error=NULL,active_index_version=NULL,active_index_batch=NULL WHERE doc_id=? AND document_version=?`,
        [job.job_id, doc_id, record.document_version]);
    }
  }

  private async publish(source: GithubSource, file: SyncDocument, manager: EntityManager) {
    const previous = await this.repository.findById(file.id, manager);
    const now = new Date();
    const record: DocumentRecord = {
      doc_id: file.id, space_id: source.space_id, owner_id: source.user_id, visibility: 'private', source_type: 'note',
      title: file.path, content: file.content, tags: ['github'], team_id: null, editor_content: null, source_import_id: null,
      url: `https://github.com/${source.owner}/${source.repo}/blob/${encodeURIComponent(source.ref)}/${file.path.split('/').map(encodeURIComponent).join('/')}`,
      document_version: (previous?.document_version ?? 0) + 1,
      active_index_version: null, active_index_batch: null, latest_index_job_id: null, index_status: 'pending',
      chunk_count: 0, indexed_at: null, index_error: null, created_at: previous?.created_at ?? now, updated_at: now,
    };
    await this.repository.saveSnapshot(record, manager);
    const job = await this.jobs.enqueue(toIndexRequest(record), {
      user_id: source.user_id, space_id: source.space_id, team_ids: [],
    }, false, manager);
    await manager.query(`UPDATE knowledge_documents SET deleted_at=NULL,active_index_batch=NULL,index_status='queued',
      latest_index_job_id=? WHERE doc_id=?`, [job.job_id, file.id]);
    await manager.query(`INSERT INTO github_source_files(source_id,doc_id,path,blob_sha,active) VALUES(?,?,?,?,TRUE)
      ON DUPLICATE KEY UPDATE path=VALUES(path),blob_sha=VALUES(blob_sha),active=TRUE`,
    [source.id, file.id, file.path, file.sha]);
  }
}
