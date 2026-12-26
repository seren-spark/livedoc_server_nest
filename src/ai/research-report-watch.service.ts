import { HttpException, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuthService } from '../auth/auth.service.js';
import { AppConfig } from '../config/app-config.js';
import { DatabaseService } from '../database/database.service.js';
import { ResearchReportRevisionService } from './research-report-revision.service.js';
import { clearProbe, parsePayload, withProbe, type ReportTarget } from './research-report-tracking.js';
import { discoverCounterevidence } from './report-discovery.js';

interface Task {
  target_id: string;
  doc_id: string;
  owner_id: string;
  lease: string;
}
type Draft = Awaited<ReturnType<ResearchReportRevisionService['refreshParagraph']>>;

export function watchFailure(error: unknown, previous: number, random = Math.random) {
  const status = error instanceof HttpException ? error.getStatus() : 500;
  const transient = [408, 409, 425, 429].includes(status) || (status >= 500 && ![501, 505].includes(status));
  if (!transient) return { state: 'review', attempts: 0, delay: 0 };
  const attempts = previous + 1;
  if (attempts >= 5) return { state: 'failed', attempts, delay: 0 };
  const delay = Math.round(15 * 2 ** previous * (0.8 + 0.4 * random()));
  return { state: 'retry', attempts, delay };
}

@Injectable()
export class ResearchReportWatchService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private closed = false;
  private readonly logger = new Logger(ResearchReportWatchService.name);
  constructor(
    private readonly db: DatabaseService,
    private readonly auth: AuthService,
    private readonly reports: ResearchReportRevisionService,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.agentGraphEnabled || !this.config.reportWatchSeconds) return;
    this.schedule(this.config.reportWatchSeconds);
  }

  private schedule(seconds: number) {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      const base = this.config.reportWatchSeconds;
      this.running = this.poll().then(count => {
        this.schedule(count ? 0 : Math.min(4 * base, Math.max(base, seconds * 2)));
      }, () => {
        this.logger.warn('研究报告变更检查失败，将在后续轮询重试');
        this.schedule(base);
      });
    }, seconds * 1000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private async poll() {
    const found = await this.db.transaction(discoverCounterevidence).catch(() => {
      this.logger.warn('新增反例检索失败，将在后续轮询重试');
      return false;
    });
    const count = await this.checkNext();
    return count || found;
  }

  async checkNext() {
    const width = Math.min(3, this.config.agentMaxConcurrentRuns);
    const tasks = await this.db.transaction(async manager => {
      // One row per paragraph. A newer version supersedes a pending backoff, never a live lease.
      const rows: Omit<Task, 'lease'>[] = await manager.query(`SELECT t.target_id,t.doc_id,d.owner_id
        FROM research_report_targets t JOIN knowledge_documents d ON t.doc_id=d.doc_id
        WHERE d.deleted_at IS NULL AND d.visibility='private' AND d.owner_id IS NOT NULL
        AND (t.next_check<=UTC_TIMESTAMP(6) OR (t.lease_id IS NULL AND t.state='retry'))
        AND (t.lease_id IS NOT NULL OR (t.state='retry' AND t.next_check<=UTC_TIMESTAMP(6))
          OR (t.state IN ('ready','retry') AND t.report_version<>d.document_version)
          OR EXISTS (SELECT 1 FROM research_report_sources s LEFT JOIN knowledge_documents k
            ON s.source_id=k.doc_id AND k.deleted_at IS NULL
            WHERE s.target_id=t.target_id AND s.checked_version<>COALESCE(k.document_version,0)))
        ORDER BY t.next_check,t.target_id LIMIT ? FOR UPDATE SKIP LOCKED`, [width]);
      const jobs = rows.map(row => ({ ...row, lease: randomUUID() }));
      for (const job of jobs) {
        await manager.query(
          'UPDATE research_report_targets SET lease_id=?,next_check=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)) WHERE target_id=?',
          [job.lease, this.config.agentTimeoutSeconds + 30, job.target_id],
        );
      }
      return jobs;
    });
    // The revision service allows only one active generation per owner.
    const owners = new Map<string, Task[]>();
    for (const task of tasks) {
      const group = owners.get(task.owner_id) ?? [];
      group.push(task);
      owners.set(task.owner_id, group);
    }
    await Promise.all([...owners.values()].map(async group => {
      for (const task of group) {
        try { await this.process(task); }
        catch { this.logger.warn('研究段落检查事务失败，租约到期后重新领取'); }
      }
    }));
    return tasks.length;
  }

  private async process(task: Task) {
    // Refresh both lease and inputs after any queueing behind the same owner's previous paragraph.
    const snapshot = await this.db.transaction(async manager => {
      const [row] = await manager.query(`SELECT t.payload,t.report_version,d.document_version
        FROM research_report_targets t JOIN knowledge_documents d ON t.doc_id=d.doc_id
        WHERE t.target_id=? AND t.lease_id=? AND t.next_check>UTC_TIMESTAMP(6)
        AND d.deleted_at IS NULL AND d.visibility='private' AND d.owner_id=? FOR UPDATE`,
        [task.target_id, task.lease, task.owner_id]);
      if (!row) return;
      const sources: { source_id: string; checked_version: number; version: number }[] = await manager.query(
        `SELECT s.source_id,s.checked_version,COALESCE(k.document_version,0) AS version
         FROM research_report_sources s LEFT JOIN knowledge_documents k ON k.doc_id=s.source_id AND k.deleted_at IS NULL
         WHERE s.target_id=?`, [task.target_id]);
      await manager.query('UPDATE research_report_targets SET next_check=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)) WHERE target_id=?',
        [this.config.agentTimeoutSeconds + 30, task.target_id]);
      const target = withProbe(parsePayload<ReportTarget>(row.payload));
      const changed = row.report_version !== row.document_version || sources.some(s => Number(s.version) !== s.checked_version);
      return { target, version: Number(row.document_version), attempts: changed ? 0 : target.watch_attempts ?? 0,
        versions: new Map(sources.map(s => [s.source_id, Number(s.version)])) };
    });
    if (!snapshot) return;
    const { target, versions, version } = snapshot;
    let outcome = { state: 'review', attempts: 0, delay: 0 };
    let draft: Draft = null;
    try {
      const context = await this.auth.identityByUserId(task.owner_id);
      if (context && versions.size && ![...versions.values()].includes(0)) {
        draft = await this.reports.refreshParagraph(task.doc_id, task.target_id, target, version, versions, context);
        outcome.state = draft ? 'ready' : 'current';
      }
    } catch (error) {
      outcome = watchFailure(error, snapshot.attempts);
    }
    await this.db.transaction(async manager => {
      const ids = [task.doc_id, ...versions.keys()].sort();
      const docs: { doc_id: string; document_version: number; owner_id: string; visibility: string }[] = await manager.query(
        `SELECT doc_id,document_version,owner_id,visibility FROM knowledge_documents
         WHERE doc_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY doc_id FOR UPDATE`, ids);
      const current = new Map(docs.map(doc => [doc.doc_id, doc]));
      const report = current.get(task.doc_id);
      if (!report || report.owner_id !== task.owner_id || report.visibility !== 'private') return;
      const stale = report.document_version !== version ||
        [...versions].some(([id, expected]) => (current.get(id)?.document_version ?? 0) !== expected);
      if (stale) outcome = { state: 'retry', attempts: 0, delay: 0 };
      const result = await manager.query(
        `UPDATE research_report_targets SET lease_id=NULL,state=?,revision_id=?,report_version=?,
         payload=JSON_SET(payload,'$.watch_attempts',?),next_check=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6))
         WHERE target_id=? AND lease_id=? AND next_check>UTC_TIMESTAMP(6)`,
        [outcome.state, stale ? null : draft?.preview.revision_id ?? null, version, outcome.attempts, outcome.delay, task.target_id, task.lease],
      );
      if (!result.affectedRows || stale) return;
      await draft?.persist(manager);
      if (target.probe && outcome.state === 'current') await clearProbe(manager, task.target_id, target.probe);
      for (const [source, checked] of versions) {
        await manager.query('UPDATE research_report_sources SET checked_version=? WHERE target_id=? AND source_id=?',
          [checked, task.target_id, source]);
      }
    });
  }
}
