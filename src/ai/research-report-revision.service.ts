import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { AccessContext } from '../common/types.js';
import type { DocumentRecord } from '../documents/document.types.js';
import { DocumentsService } from '../documents/documents.service.js';
import { DocumentMemoryJobsService } from '../documents/document-memory/document-memory-jobs.service.js';
import { AppConfig } from '../config/app-config.js';
import { AgentGraphService } from './graph/agent-graph.service.js';
import type { AgentUsage } from './agent-runtime.types.js';
import { DocumentAgentService } from './document-agent.service.js';
import type { AgentCitation } from './document-agent.types.js';
import { contentHash, type ResearchBrief, type ResearchReview } from './research-writing.js';
import { ResearchReportWriterService } from './research-report-writer.service.js';
import { fragmentIndex, type FragmentIndexes } from './evidence-fragments.js';
import { applyReportGap, locateReportGap, reportGaps, type ReportGap } from './research-report-revision.js';
import {
  claimImpact,
  clearProbe,
  withProbe,
  upstreamChanged,
  paragraphHash,
  originalTargets,
  trackParagraph,
  adoptedTarget,
  parsePayload as json,
  type ReportTarget,
} from './research-report-tracking.js';

interface SavedReport {
  discovery?: string;
  brief: ResearchBrief;
  gaps: ReportGap[];
  tracking?: boolean;
}
interface Revision {
  upstream?: ReportTarget['upstream'];
  claims?: ReportTarget['claims'];
  target_id?: string;
  changes?: { title: string; from: number; to: number }[];
  gap: ReportGap;
  snapshot: string;
  before: string;
  answer: string;
  citations: AgentCitation[];
  usage: AgentUsage;
  elapsed_ms: number;
}
interface RevisionRow {
  question_id: string;
  base_version: number;
  adopted_version: number | null;
  payload: Revision | string;
}

function preview(revision: Revision, revisionId: string, version: number) {
  const { gap, snapshot: _snapshot, target_id: _target, claims: _claims, upstream: _upstream, ...visible } = revision;
  return {
    ...visible,
    revision_id: revisionId,
    section: gap.section,
    question: gap.question,
    document_version: version,
  };
}
const fingerprint = (document: DocumentRecord) => contentHash([document.content, document.editor_content]);

@Injectable()
export class ResearchReportRevisionService {
  private readonly active = new Set<string>();

  constructor(
    private readonly graph: AgentGraphService,
    private readonly documents: DocumentsService,
    private readonly agent: DocumentAgentService,
    private readonly writer: ResearchReportWriterService,
    private readonly config: AppConfig,
    private readonly memoryJobs: DocumentMemoryJobsService,
  ) {}

  private get repository() {
    return this.graph.repository;
  }
  private get db() {
    return this.repository.db;
  }

  private async document(id: string, context: AccessContext, manager?: EntityManager) {
    this.repository.assertEnabled();
    const document = await this.documents.getWritable(id, context, manager);
    if (document.owner_id !== context.user_id || document.visibility !== 'private')
      throw new NotFoundException('研究报告不存在');
    return document;
  }

  async register(id: string, runId: string, context: AccessContext) {
    const document = await this.document(id, context);
    const saved = await this.saved(id);
    if (saved) {
      if (!saved.tracking) await this.backfill(id, context, saved);
      return;
    }
    const run = await this.repository.get(runId, context);
    const delivery = run.payload.delivery;
    if (
      !['awaiting_review', 'completed'].includes(run.status) ||
      run.payload.feedback?.document === 'discarded' ||
      run.payload.research_workflow !== true ||
      run.payload.verification?.passed !== true ||
      delivery?.result.kind !== 'document' ||
      delivery.result.document_id !== id
    )
      throw new NotFoundException('未找到此报告的核验记录');
    const details = await this.graph.research(runId, context, undefined, 0, 1);
    const brief = details.brief as ResearchBrief | null,
      coverage = details.coverage as ResearchReview | null;
    if (!brief || !coverage?.deliverable || coverage.candidate_version !== delivery.candidate_version)
      throw new ConflictException('交付报告缺少对应的覆盖审查');
    const citationIds = delivery.result.citation_ids;
    const citations = delivery.citations.filter((c: AgentCitation) => citationIds.includes(c.id));
    const gaps = reportGaps(delivery.result.markdown, brief, coverage, citations);
    const verified = await this.repository.optionalArtifact<import('./evidence-verification.service.js').VerificationReport>(
      runId, `verification:${delivery.candidate_version}`,
    );
    const claims = verified?.passed && verified.candidate_version === delivery.candidate_version ? verified.claims : [];
    const indexes: FragmentIndexes = new Map();
    for (const c of citations as AgentCitation[]) {
      if (c.kind === 'document' && c.doc_id && c.doc_id !== id && !indexes.has(c.doc_id))
        indexes.set(c.doc_id, fragmentIndex(await this.documents.getAccessible(c.doc_id, context)));
    }
    const targets = originalTargets(id, delivery.result.markdown, brief, coverage, citations, claims, indexes);
    await this.db.transaction(async (manager) => {
      const payload = JSON.stringify({ brief, gaps, tracking: true } satisfies SavedReport);
      const inserted = await manager.query(
        'INSERT IGNORE INTO research_reports(doc_id,origin_run_id,payload) VALUES(?,?,?)',
        [id, runId, payload],
      );
      if (!inserted.affectedRows) return;
      for (const target of targets) await trackParagraph(manager, document, target);
    });
  }

  private async saved(id: string): Promise<SavedReport | undefined> {
    const [row] = await this.db.query<{ payload: SavedReport | string }>(
      'SELECT payload FROM research_reports WHERE doc_id=?',
      [id],
    );
    return row && json<SavedReport>(row.payload);
  }

  private async report(id: string, context: AccessContext) {
    const saved = await this.saved(id);
    if (saved?.tracking) return saved;
    if (saved) {
      await this.backfill(id, context, saved);
      return saved;
    }
    const run = await this.repository.findSavedResearchRun(id, context);
    if (!run) throw new NotFoundException('此文档没有可复用的研究记录');
    await this.register(id, run.run_id, context);
    return (await this.saved(id))!;
  }

  // Older reports may outlive the graph artifacts. Rebuild only from their
  // original verified delivery and adopted revisions, never from edited prose.
  private async backfill(id: string, context: AccessContext, saved: SavedReport) {
    const [row] = await this.db.query<{ origin_run_id: string }>(
      'SELECT origin_run_id FROM research_reports WHERE doc_id=?',
      [id],
    );
    if (!row) return;
    const targets: ReportTarget[] = [];
    try {
      const run = await this.repository.get(row.origin_run_id, context);
      const delivery = run.payload.delivery;
      if (
        delivery?.result.kind === 'document' &&
        delivery.result.document_id === id &&
        run.payload.research_coverage_key
      ) {
        const coverage = await this.repository.artifact<ResearchReview>(
          row.origin_run_id,
          run.payload.research_coverage_key,
        );
        const ids = delivery.result.citation_ids;
        if (coverage?.deliverable && coverage.candidate_version === delivery.candidate_version)
          targets.push(
            ...originalTargets(
              id,
              delivery.result.markdown,
              saved.brief,
              coverage,
              delivery.citations.filter((c: AgentCitation) => ids.includes(c.id)),
            ),
          );
      }
    } catch (error) {
      if (!(error instanceof HttpException && [403, 404, 410].includes(error.getStatus()))) throw error;
    }
    await this.db.transaction(async (manager) => {
      const document = await this.document(id, context, manager);
      const [current] = await manager.query('SELECT payload FROM research_reports WHERE doc_id=? FOR UPDATE', [id]);
      if (!current || json<SavedReport>(current.payload).tracking) return;
      const records: RevisionRow[] = await manager.query(
        'SELECT payload FROM research_report_revisions WHERE doc_id=? AND adopted_version IS NOT NULL ORDER BY adopted_version DESC',
        [id],
      );
      for (const record of records) {
        const target = adoptedTarget(id, json<Revision>(record.payload));
        if (target && locateReportGap(document, target.gap)) targets.push(target);
      }
      for (const target of targets) await trackParagraph(manager, document, target);
      await manager.query('UPDATE research_reports SET payload=? WHERE doc_id=?', [
        JSON.stringify({ ...saved, tracking: true }),
        id,
      ]);
    });
  }

  private async tracking(document: DocumentRecord, context: AccessContext) {
    const rows = await this.db.query<{
      target_id: string;
      payload: ReportTarget | string;
      state: string;
      report_version: number;
      revision_id: string | null;
      candidate: Revision | string | null;
      lease_id: string | null;
      source_id: string;
      checked_version: number;
    }>(
      `SELECT t.*,r.payload AS candidate,s.source_id,s.checked_version
      FROM research_report_targets t JOIN research_report_sources s ON t.target_id=s.target_id
      LEFT JOIN research_report_revisions r ON r.revision_id=t.revision_id AND r.doc_id=t.doc_id AND r.adopted_version IS NULL
      WHERE t.doc_id=? ORDER BY t.target_id`,
      [document.doc_id],
    );
    const versions = new Map<string, number>();
    const indexes: FragmentIndexes = new Map();
    const changed = new Set<string>();
    const inaccessible = new Set<string>();
    const privateSources = new Map<string, string>();
    for (const row of rows) {
      if (!versions.has(row.source_id)) {
        try {
          const source = await this.documents.getAccessible(row.source_id, context);
          versions.set(row.source_id, source.document_version);
          if (source.visibility === 'private' && source.owner_id === context.user_id && source.space_id === context.space_id)
            privateSources.set(row.source_id, source.title);
          indexes.set(row.source_id, fragmentIndex(source));
        } catch (error) {
          if (!(error instanceof HttpException && [403, 404, 410].includes(error.getStatus()))) throw error;
          versions.set(row.source_id, 0);
        }
      }
      const version = versions.get(row.source_id);
      if (!version) inaccessible.add(row.target_id);
      if (version !== row.checked_version) changed.add(row.target_id);
    }
    const targets = new Map(rows.map((row) => [row.target_id, row]));
    const updates = [];
    for (const [targetId, row] of targets) {
      const target = withProbe(json<ReportTarget>(row.payload));
      const { gap } = target;
      if (target.probe && !privateSources.has(target.probe)) inaccessible.add(targetId);
      const impact = !inaccessible.has(targetId) && target.claims?.length
        ? claimImpact(target, versions, indexes) : undefined;
      const hit = target.probe && impact ? impact.challenges.get(target.probe) : undefined;
      const info = { target_id: targetId, section: gap.section, question: gap.question,
        ...(target.probe ? { possible_exception: true,
          ...(!row.lease_id && ['failed','review'].includes(row.state) ? { ignore_token: contentHash([target.scan_cursor, versions.get(target.probe)]) } : {}),
          ...(hit ? { exception_title: privateSources.get(target.probe),
            exception_quote: indexes.get(target.probe)!.content.slice(hit.start, hit.end) } : {}) } : {}),
        ...(!inaccessible.has(targetId) && target.claims?.length ? {
          claim_count: target.claims.length, affected_count: upstreamChanged(target, versions, indexes)
            ? target.claims.length : impact!.affected.length,
        } : {}) };
      if (inaccessible.has(targetId)) {
        updates.push({ ...info, state: 'unavailable' });
      } else if (
        row.lease_id ||
        changed.has(targetId) ||
        row.state === 'retry' ||
        (row.state === 'ready' && document.document_version !== row.report_version)
      ) {
        const waiting = this.config.reportWatchSeconds && !row.lease_id && !changed.has(targetId) &&
          row.state === 'retry' && row.report_version === document.document_version && target.watch_attempts;
        updates.push({ ...info, state: this.config.reportWatchSeconds ? 'checking' : 'paused',
          ...(waiting ? { retry_attempt: target.watch_attempts } : {}) });
      } else if (row.state === 'ready' && row.candidate && row.revision_id) {
        const revision = json<Revision>(row.candidate);
        if (
          revision.snapshot === fingerprint(document) &&
          revision.target_id === targetId &&
          revision.citations.every((c) => versions.get(c.doc_id!) === c.version)
        ) {
          updates.push({ ...info, state: 'ready', candidate: preview(revision, row.revision_id, row.report_version) });
        } else updates.push({ ...info, state: 'review' });
      } else if (row.state !== 'current') {
        updates.push({ ...info, state: row.state === 'ready' ? 'expired' : row.state });
      }
    }
    return { tracked: targets.size, updates };
  }

  async discovery(id: string, enabled: boolean, context: AccessContext) {
    if (enabled && !this.config.reportWatchSeconds) throw new ConflictException('后台检查已关闭');
    await this.db.transaction(async manager => {
      await this.document(id, context, manager);
      const [row] = await manager.query('SELECT payload FROM research_reports WHERE doc_id=? FOR UPDATE', [id]);
      if (!row) throw new NotFoundException('研究报告不存在');
      if (!!json<SavedReport>(row.payload).discovery === enabled) return;
      if (enabled) {
        await manager.query(`UPDATE research_reports SET payload=JSON_SET(payload,'$.discovery',
          DATE_FORMAT(UTC_TIMESTAMP(6),'%Y%m%d%H%i%s%f')) WHERE doc_id=?`, [id]);
      } else {
        await manager.query("UPDATE research_reports SET payload=JSON_REMOVE(payload,'$.discovery') WHERE doc_id=?", [id]);
        const rows = await manager.query(`SELECT target_id,payload FROM research_report_targets
          WHERE doc_id=? AND JSON_EXTRACT(payload,'$.probe') IS NOT NULL FOR UPDATE`, [id]);
        for (const target of rows) {
          await clearProbe(manager, target.target_id, json<ReportTarget>(target.payload).probe!);
          await manager.query(`UPDATE research_report_targets SET lease_id=NULL,revision_id=NULL,
            state='current',next_check=UTC_TIMESTAMP(6) WHERE target_id=?`, [target.target_id]);
        }
      }
    });
  }

  async ignore(id: string, targetId: string, token: string, context: AccessContext) {
    await this.document(id, context);
    await this.db.transaction(async manager => {
      const [row] = await manager.query(`SELECT payload FROM research_report_targets
        WHERE target_id=? AND doc_id=? AND lease_id IS NULL AND state IN ('review','failed') FOR UPDATE`, [targetId, id]);
      const target = row && json<ReportTarget>(row.payload);
      if (!target?.probe) throw new ConflictException('检查状态已变化，请刷新');
      const [source] = await manager.query(`SELECT checked_version FROM research_report_sources
        WHERE target_id=? AND source_id=? FOR UPDATE`, [targetId, target.probe]);
      if (!source || token !== contentHash([target.scan_cursor, source.checked_version]))
        throw new ConflictException('资料版本已变化，请刷新');
      await clearProbe(manager, targetId, target.probe);
      await manager.query("UPDATE research_report_targets SET state='current',next_check=UTC_TIMESTAMP(6) WHERE target_id=?", [targetId]);
    });
  }

  async retry(id: string, targetId: string, context: AccessContext) {
    await this.document(id, context);
    if (!this.config.reportWatchSeconds) throw new ConflictException('后台检查已关闭');
    await this.db.query(
      `UPDATE research_report_targets t SET state='retry',next_check=UTC_TIMESTAMP(6),revision_id=NULL,
        payload=JSON_REMOVE(payload,'$.watch_attempts')
      WHERE doc_id=? AND target_id=? AND lease_id IS NULL AND (state IN ('review','failed')
        OR (state='ready' AND NOT EXISTS (SELECT 1 FROM research_report_revisions r WHERE r.revision_id=t.revision_id)))`,
      [id, targetId],
    );
  }

  async dismiss(id: string, revisionId: string, context: AccessContext) {
    await this.document(id, context);
    await this.db.transaction(async manager => {
      const [row] = await manager.query(`SELECT target_id,payload FROM research_report_targets
        WHERE doc_id=? AND revision_id=? AND state='ready' FOR UPDATE`, [id, revisionId]);
      if (!row) return;
      const probe = json<ReportTarget>(row.payload).probe;
      if (probe) await clearProbe(manager, row.target_id, probe);
      await manager.query("UPDATE research_report_targets SET state='current',revision_id=NULL,lease_id=NULL,next_check=UTC_TIMESTAMP(6) WHERE target_id=?", [row.target_id]);
    });
  }

  async get(id: string, context: AccessContext) {
    const document = await this.document(id, context);
    const report = await this.report(id, context);
    const rows = await this.db.query<{ question_id: string; answer: string; sources: number }>(
      `SELECT question_id, JSON_UNQUOTE(JSON_EXTRACT(payload,'$.answer')) AS answer,
       JSON_LENGTH(JSON_EXTRACT(payload,'$.citations')) AS sources
       FROM research_report_revisions WHERE doc_id=? AND adopted_version IS NOT NULL`,
      [id],
    );
    const tracking = await this.tracking(document, context);
    return {
      document_version: document.document_version,
      ...tracking,
      discovery_enabled: !!report.discovery,
      watch_enabled: !!this.config.reportWatchSeconds,
      gaps: report.gaps.map((gap) => {
        const { anchor: _anchor, heading: _heading, ...visible } = gap;
        const available = Boolean(locateReportGap(document, gap));
        const resolved =
          !available &&
          rows.some((row) => {
            if (row.question_id !== gap.id) return false;
            const sources = Array.from({ length: row.sources }, (_, index) => `来源 ${index + 1}`);
            return Boolean(locateReportGap(document, { ...gap, anchor: [row.answer, ...sources].join(' ') }));
          });
        return { ...visible, available, resolved };
      }),
    };
  }

  async propose(
    id: string,
    input: { question_id: string; source_ids: string[]; expected_version: number },
    context: AccessContext,
  ) {
    const document = await this.document(id, context);
    if (document.document_version !== input.expected_version) throw new ConflictException('请刷新报告，正文版本已变化');
    const report = await this.report(id, context);
    const gap = report.gaps.find((item) => item.id === input.question_id);
    const target = gap && locateReportGap(document, gap);
    if (!gap || !target || target.text.length > 6000) throw new ConflictException('缺口段落已修改或无法唯一定位');
    if (input.source_ids.includes(id)) throw new BadRequestException('请选择报告以外的新增资料');
    const result = await this.generate(document, report, gap, target.text, input.source_ids, context);
    if (!result) throw new UnprocessableEntityException('没有可采纳的修订');
    await this.db.transaction(manager => result.persist(manager));
    return result.preview;
  }

  async refreshParagraph(
    id: string,
    targetId: string,
    target: ReportTarget,
    version: number,
    versions: Map<string, number>,
    context: AccessContext,
  ) {
    const document = await this.document(id, context);
    const report = await this.saved(id);
    if (!report || document.document_version !== version) throw new ConflictException('报告已变化');
    if (target.probe && !report.discovery) throw new ConflictException('反例检索已关闭');
    if (target.sources.length > 3) throw new UnprocessableEntityException('核验资料超过三份，请人工复核');
    let dependencyChanged = false;
    if (target.upstream?.length) {
      const indexes: FragmentIndexes = new Map();
      for (const { id: sourceId } of target.upstream) {
        if (indexes.has(sourceId)) continue;
        const doc = await this.documents.getAccessible(sourceId, context);
        if (doc.document_version !== versions.get(sourceId)) throw new ConflictException('依赖资料已变化');
        indexes.set(sourceId, fragmentIndex(doc));
      }
      if (upstreamChanged(target, versions, indexes)) {
        dependencyChanged = true;
        // Re-evaluate dependent conclusions against the changed original sources, never generated upstream prose.
        const sources = new Map(target.sources.map(s => [s.id, s.version]));
        for (const ref of target.upstream) {
          if (versions.get(ref.id) !== ref.version) sources.set(ref.id, ref.version);
        }
        if (sources.size > 3) throw new UnprocessableEntityException('依赖资料超过自动复核范围');
        target = { ...target, sources: [...sources].map(([id, version]) => ({ id, version })) };
      }
    }
    const block = locateReportGap(document, target.gap);
    if (
      !block ||
      target.manualOnly ||
      block.text.length > 6000 ||
      !target.blockHash ||
      target.blockHash !== paragraphHash(document, block)
    )
      throw new UnprocessableEntityException('请人工复核段落');
    // An upstream-only edit was already checked against every inherited fragment above.
    if (!dependencyChanged && target.upstream?.some(s => versions.get(s.id) !== s.version) &&
      target.sources.every(s => versions.get(s.id) === s.version)) return null;
    return this.generate(
      document,
      report,
      target.gap,
      block.text,
      target.sources.map((s) => s.id),
      context,
      { targetId, target, versions, dependencyChanged },
    );
  }

  private async generate(
    document: DocumentRecord,
    report: SavedReport,
    gap: ReportGap,
    before: string,
    sourceIds: string[],
    context: AccessContext,
    watch?: { targetId: string; target: ReportTarget; versions: Map<string, number>; dependencyChanged: boolean },
  ) {
    const id = document.doc_id;
    const started = Date.now();
    const owner = JSON.stringify([context.space_id, context.user_id]);
    if (this.active.has(owner) || this.active.size >= this.config.agentMaxConcurrentRuns)
      throw new HttpException('已有报告修订正在核验，请稍后再试', 429);
    this.active.add(owner);
    try {
      const signal = AbortSignal.timeout(this.config.agentTimeoutSeconds * 1000);
      const sources = await Promise.all(sourceIds.map((sourceId) => this.documents.getAccessible(sourceId, context)));
      if (watch?.target.probe && sources.some(s => s.doc_id === watch.target.probe &&
        (s.owner_id !== context.user_id || s.space_id !== context.space_id || s.visibility !== 'private')))
        throw new UnprocessableEntityException('新增资料已超出授权范围');
      if (watch && sources.some((s) => watch.versions.get(s.doc_id) !== s.document_version))
        throw new ConflictException('来源已变化');
      const changes = watch?.target.sources.flatMap((ref, i) => {
        const source = sources[i]!;
        return ref.version === source.document_version
          ? []
          : [{ title: source.title, from: ref.version, to: source.document_version }];
      });
      const revisionId = randomUUID();
      const draft = await this.writer.write({
        revisionId,
        document,
        brief: report.brief,
        gap,
        before,
        sources,
        context,
        signal,
        target: watch?.target,
        dependencyChanged: watch?.dependencyChanged,
      });
      if (!draft) return null;
      await this.agent.validateGraphSources(draft.citations, [], context);
      const latest = await this.document(id, context);
      if (latest.document_version !== document.document_version || fingerprint(latest) !== fingerprint(document))
        throw new ConflictException('报告在核验期间已修改，请重新生成');
      const revision: Revision = {
        gap,
        snapshot: fingerprint(document),
        before,
        ...draft,
        ...(watch ? { target_id: watch.targetId, changes,
          upstream: watch.target.upstream?.map(s => ({ ...s, version: watch.versions.get(s.id)! })) } : {}),
        elapsed_ms: Date.now() - started,
      };
      // A background check publishes the revision and target in the same fenced transaction.
      return {
        preview: preview(revision, revisionId, document.document_version),
        persist: async (manager: EntityManager) => {
          await manager.query(
            'INSERT INTO research_report_revisions(revision_id,doc_id,question_id,base_version,payload) VALUES(?,?,?,?,?)',
            [revisionId, id, gap.id, document.document_version, JSON.stringify(revision)],
          );
        },
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('报告修订暂时无法完成，请稍后重试');
    } finally {
      this.active.delete(owner);
    }
  }

  async adopt(id: string, revisionId: string, context: AccessContext) {
    await this.document(id, context);
    const result = await this.db.transaction(async (manager) => {
      const [row]: RevisionRow[] = await manager.query(
        'SELECT base_version,adopted_version,question_id,payload FROM research_report_revisions WHERE doc_id=? AND revision_id=? FOR UPDATE',
        [id, revisionId],
      );
      if (!row) throw new NotFoundException('修订不存在或已过期');
      const revision = json<Revision>(row.payload);
      const ids = [...new Set([id, ...revision.citations.map((citation) => citation.doc_id!),
        ...(revision.upstream ?? []).map(s => s.id)])].sort();
      await manager.query(
        `SELECT doc_id FROM knowledge_documents WHERE doc_id IN (${ids.map(() => '?').join(',')}) ORDER BY doc_id FOR UPDATE`,
        ids,
      );
      const document = await this.document(id, context, manager);
      if (row.adopted_version === document.document_version) return { document, changed: false };
      if (
        row.adopted_version !== null ||
        document.document_version !== row.base_version ||
        fingerprint(document) !== revision.snapshot
      )
        throw new ConflictException('正文已变化，请重新生成修订');
      const sources = new Map<string, DocumentRecord>();
      for (const sourceId of ids) if (sourceId !== id)
        sources.set(sourceId, await this.documents.getAccessible(sourceId, context, manager));
      if (revision.citations.some(c => sources.get(c.doc_id!)?.document_version !== c.version) ||
        revision.upstream?.some(s => sources.get(s.id)?.document_version !== s.version))
        throw new ConflictException('新增资料版本已变化，请重新核验');
      let cursor: string | undefined;
      if (revision.target_id) {
        const [pending] = await manager.query(
          "SELECT target_id,payload FROM research_report_targets WHERE doc_id=? AND target_id=? AND state='ready' AND revision_id=? FOR UPDATE",
          [id, revision.target_id, revisionId],
        );
        if (!pending) throw new ConflictException('这份修订已失效，请重新检查');
        cursor = json<ReportTarget>(pending.payload)?.scan_cursor;
      }
      const target = locateReportGap(document, revision.gap);
      if (!target) throw new ConflictException('缺口段落已经变化');
      const updated = await this.documents.update(
        id,
        {
          ...applyReportGap(document, target, revision.answer, revision.citations),
          expected_version: row.base_version,
        },
        context,
        manager,
      );
      const accepted = adoptedTarget(id, revision);
      if (accepted && cursor) accepted.scan_cursor = cursor;
      if (accepted && revision.upstream) accepted.upstream = revision.upstream;
      if (accepted) await trackParagraph(manager, updated, accepted, revision.target_id);
      await manager.query('UPDATE research_report_revisions SET adopted_version=? WHERE revision_id=?', [
        updated.document_version,
        revisionId,
      ]);
      return { document: updated, changed: true };
    });
    if (result.changed && this.config.documentMemoryEnabled)
      await this.memoryJobs.enqueue(result.document, context).catch(() => undefined);
    return {
      document_version: result.document.document_version,
      editor_content: result.document.editor_content,
      content: result.document.content,
    };
  }
}
