import { HttpException, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuthService } from '../auth/auth.service.js';
import { AppConfig } from '../config/app-config.js';
import { DatabaseService } from '../database/database.service.js';
import { ResearchReportRevisionService } from './research-report-revision.service.js';
import { parsePayload, type ReportTarget } from './research-report-tracking.js';

interface Task {
  target_id: string;
  doc_id: string;
  owner_id: string;
  document_version: number;
  payload: ReportTarget | string;
}

@Injectable()
export class ResearchReportWatchService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private readonly logger = new Logger(ResearchReportWatchService.name);
  constructor(
    private readonly db: DatabaseService,
    private readonly auth: AuthService,
    private readonly reports: ResearchReportRevisionService,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.agentGraphEnabled || !this.config.reportWatchSeconds) return;
    this.timer = setInterval(() => {
      if (!this.running)
        this.running = this.checkNext()
          .catch(() => {
            this.logger.warn('研究报告变更检查失败，将在后续轮询重试');
          })
          .finally(() => {
            this.running = undefined;
          });
    }, this.config.reportWatchSeconds * 1000);
    this.timer.unref();
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  async checkNext() {
    // Lease a single paragraph. Never hold database locks across model calls.
    const lease = randomUUID();
    const job = await this.db.transaction(async (manager) => {
      const [task]: Task[] = await manager.query(`SELECT t.target_id,t.doc_id,t.payload,d.owner_id,d.document_version
        FROM research_report_targets t JOIN knowledge_documents d ON t.doc_id=d.doc_id
        WHERE d.deleted_at IS NULL AND d.visibility='private' AND d.owner_id IS NOT NULL AND t.next_check<=UTC_TIMESTAMP(6)
        AND (EXISTS (SELECT 1 FROM research_report_sources s LEFT JOIN knowledge_documents k ON s.source_id=k.doc_id AND k.deleted_at IS NULL
          WHERE s.target_id=t.target_id AND s.checked_version<>COALESCE(k.document_version,0))
          OR (t.state='ready' AND t.report_version<>d.document_version) OR t.state='retry')
        ORDER BY t.next_check LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!task) return;
      const rows: { source_id: string; version: number | string }[] = await manager.query(
        `SELECT s.source_id,COALESCE(k.document_version,0) AS version
        FROM research_report_sources s LEFT JOIN knowledge_documents k ON k.doc_id=s.source_id AND k.deleted_at IS NULL WHERE s.target_id=?`,
        [task.target_id],
      );
      await manager.query(
        'UPDATE research_report_targets SET lease_id=?,next_check=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)) WHERE target_id=?',
        [lease, this.config.agentTimeoutSeconds + 30, task.target_id],
      );
      return { task, versions: new Map(rows.map((r) => [r.source_id, Number(r.version)])) };
    });
    if (!job) return;
    const { task, versions } = job;
    let state = 'review',
      revision: string | null = null;
    try {
      const context = await this.auth.identityByUserId(task.owner_id);
      if (context && ![...versions.values()].includes(0)) {
        const result = await this.reports.refreshParagraph(
          task.doc_id,
          task.target_id,
          parsePayload<ReportTarget>(task.payload),
          task.document_version,
          versions,
          context,
        );
        state = result ? 'ready' : 'current';
        revision = result?.revision_id ?? null;
      }
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 500;
      if (status === 409 || status === 429) state = 'retry';
      else if (status >= 500) state = 'failed';
    }
    await this.db.transaction(async (manager) => {
      const result = await manager.query(
        `UPDATE research_report_targets SET lease_id=NULL, state=?,revision_id=?,report_version=?,
        next_check=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)) WHERE target_id=? AND lease_id=?`,
        [state, revision, task.document_version, state === 'retry' ? 15 : 0, task.target_id, lease],
      );
      if (!result.affectedRows) return;
      for (const [source, version] of versions)
        await manager.query('UPDATE research_report_sources SET checked_version=? WHERE target_id=? AND source_id=?', [
          version,
          task.target_id,
          source,
        ]);
    });
  }
}
