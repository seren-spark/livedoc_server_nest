import {
  ConflictException,
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { activeLease, admissionLimit, checkRequestRate, lockAdmission } from './agent-admission.js';
import { DatabaseService } from "../database/database.service.js";
import type { AccessContext } from "../common/types.js";
import type { WikiCaptureState } from "../wiki/wiki.types.js";
import { windowHours } from '../observability/observability.service.js';
import { summarizeAgentRuns, type AgentMetricRun } from './agent-metrics.js';
export interface AgentRunRecord {
  run_id: string;
  request_id: string;
  user_id: string;
  space_id: string;
  conversation_id: string;
  mode: string;
  status: string;
  payload: Record<string, any>;
  lease_expires_at_active?: boolean;
  created_at?: Date | string;
  completed_at?: Date | string | null;
}
@Injectable()
export class AgentAuditService {
  readonly runs = new Map<string, AgentRunRecord>();
  readonly calls = new Map<string, any>();
  private readonly activeRuns = new Set<string>();
  get distributedAdmission() { return this.db.metadataEnabled; }

  isActive(id: string) {
    return this.activeRuns.has(id);
  }
  constructor(private readonly db: DatabaseService) {}
  async begin(run: AgentRunRecord, maxConcurrent = 6, timeoutSeconds = 300) {
    run.created_at ??= new Date();
    if (
      !this.db.metadataEnabled && [...this.runs.values()].some(
        (r) =>
          r.request_id === run.request_id &&
          r.user_id === run.user_id &&
          r.space_id === run.space_id,
      )
    )
      throw new ConflictException("同一请求已经启动");
    if (this.db.metadataEnabled) {
      try {
        await this.db.transaction(async manager => {
          await lockAdmission(manager);
          const [duplicate] = await manager.query(
            'SELECT run_id FROM agent_runs WHERE request_id=? AND user_id=? AND space_id=?',
            [run.request_id, run.user_id, run.space_id]);
          if (duplicate) throw new ConflictException('同一请求已经启动');
          await checkRequestRate(manager, run.user_id, run.space_id);
          const [active] = await manager.query(
            `SELECT COUNT(*) AS total, SUM(user_id=? AND space_id=?) AS owned
             FROM agent_runs WHERE ${activeLease}`, [run.user_id, run.space_id]);
          if (Number(active.total) >= maxConcurrent || Number(active.owned)) throw admissionLimit();
          await manager.query(
            `INSERT INTO agent_runs(run_id,request_id,user_id,space_id,conversation_id,mode,status,payload,lease_expires_at,created_at)
             VALUES(?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(6),INTERVAL ? SECOND),UTC_TIMESTAMP(6))`,
            [run.run_id, run.request_id, run.user_id, run.space_id, run.conversation_id, run.mode,
             run.status, JSON.stringify(run.payload), timeoutSeconds]);
        });
      } catch (error: any) {
        if (error.code === "ER_DUP_ENTRY")
          throw new ConflictException("同一请求已经启动，请勿重复发送");
        // Falling back to a local slot here would bypass distributed admission.
        throw error;
      }
    }
    this.runs.set(run.run_id, run);
    this.activeRuns.add(run.run_id);
  }
  async update(run: AgentRunRecord) {
    if (run.payload.workflow_version) {
      const result = await this.db.source.query(
        "UPDATE agent_runs SET status=?,payload=JSON_MERGE_PATCH(payload,CAST(? AS JSON)),completed_at=IF(?='completed',UTC_TIMESTAMP(6),completed_at) WHERE run_id=? AND user_id=? AND space_id=? AND status IN ('awaiting_review','completed')",
        [
          run.status,
          JSON.stringify(run.payload),
          run.status,
          run.run_id,
          run.user_id,
          run.space_id,
        ],
      );
      if (!Number(result?.affectedRows))
        throw new ConflictException("任务状态已变化，请重新获取结果");
      return;
    }
    this.runs.set(run.run_id, run);
    if (
      [
        "awaiting_review",
        "completed",
        "needs_input",
        "failed",
        "stopped",
      ].includes(run.status)
    ) {
      this.activeRuns.delete(run.run_id);
      run.completed_at ??= new Date();
    }
    if (this.db.metadataEnabled) {
      await this.db.query(
        `UPDATE agent_runs SET status=?,payload=?,
         completed_at=IF(? IN ('awaiting_review','completed','needs_input','failed','stopped'),UTC_TIMESTAMP(6),NULL),
         lease_expires_at=IF(completed_at IS NULL,lease_expires_at,NULL) WHERE run_id=?`,
        [run.status, JSON.stringify(run.payload), run.status, run.run_id],
      );
      if (run.completed_at) this.runs.delete(run.run_id);
    }
  }
  async get(id: string, c: AccessContext): Promise<AgentRunRecord> {
    let run = this.runs.get(id);
    if (run?.payload.workflow_version) run = undefined;
    if (this.db.metadataEnabled) {
      const rows = await this.db.query<any>(
        "SELECT * FROM agent_runs WHERE run_id=? AND user_id=? AND space_id=?",
        [id, c.user_id, c.space_id],
      );
      if (rows[0])
        run = {
          ...rows[0],
          lease_expires_at_active: !!rows[0].lease_expires_at && new Date(rows[0].lease_expires_at).getTime() > Date.now(),
          payload:
            typeof rows[0].payload === "string"
              ? JSON.parse(rows[0].payload)
              : rows[0].payload,
        };
      else run = undefined;
    }
    if (!run || run.user_id !== c.user_id || run.space_id !== c.space_id)
      throw new NotFoundException("任务不存在");
    return run;
  }
  /** Serialize read/validate/write on the durable row. Only feedback is patched;
   * concurrent Wiki capture and Graph metadata stay intact. */
  async mutateFeedback(id: string, context: AccessContext, apply: (run: AgentRunRecord) => void) {
    if (!this.db.metadataEnabled) {
      const run = await this.get(id, context);
      apply(run);
      return run;
    }
    return this.db.transaction(async manager => {
      const [row] = await manager.query(
        'SELECT * FROM agent_runs WHERE run_id=? AND user_id=? AND space_id=? FOR UPDATE',
        [id, context.user_id, context.space_id]);
      if (!row) throw new NotFoundException('任务不存在');
      const run: AgentRunRecord = { ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload };
      apply(run);
      await manager.query(
        `UPDATE agent_runs SET status=?,payload=JSON_SET(payload,'$.feedback',CAST(? AS JSON)),
         completed_at=IF(?='completed',COALESCE(completed_at,UTC_TIMESTAMP(6)),completed_at)
         WHERE run_id=?`, [run.status, JSON.stringify(run.payload.feedback), run.status, id]);
      return run;
    });
  }
  async recordAnswerFeedback(id: string, context: AccessContext, action: 'helpful' | 'incorrect') {
    return this.mutateFeedback(id, context, run => {
      if (run.status !== 'completed' || (run.payload.feedback?.answer === 'incorrect' && action !== 'incorrect'))
        throw new ConflictException('回答状态已更新，请刷新后重试');
      run.payload.feedback = { ...run.payload.feedback, answer: action };
    });
  }
  async recordWikiCapture(
    id: string,
    context: AccessContext,
    state: WikiCaptureState,
  ) {
    const run = await this.get(id, context);
    if (run.status !== "completed") return;
    // Patch only this field: background work must never rewrite a root terminal state.
    if (this.db.metadataEnabled)
      await this.db.query(
        "UPDATE agent_runs SET payload=JSON_SET(payload,'$.wiki_capture',JSON_EXTRACT(?,'$')) WHERE run_id=? AND user_id=? AND space_id=? AND status='completed'",
        [JSON.stringify(state), id, context.user_id, context.space_id],
      );
    run.payload.wiki_capture = state;
  }
  async tool(
    runId: string,
    callId: string,
    name: string,
    source: string,
    status: string,
    payload: Record<string, unknown>,
    stepId?: string,
  ) {
    // Store identifiers/counts only; source text, prompts and credentials never enter tool audit.
    const row = {
      run_id: runId,
      call_id: callId,
      step_id: stepId ?? null,
      tool_name: name,
      source,
      status,
      payload,
    };
    this.calls.set(`${runId}:${callId}`, row);
    if (this.db.metadataEnabled)
      try {
        await this.db.query(
          `INSERT INTO agent_tool_calls(run_id,call_id,step_id,tool_name,source,status,payload) VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status),payload=VALUES(payload),completed_at=NOW(6)`,
          [
            runId,
            callId,
            stepId ?? null,
            name,
            source,
            status,
            JSON.stringify(payload),
          ],
        );
      } catch (error) {
        console.error("Agent tool audit unavailable", error);
      }
  }
  async list(id: string, c: AccessContext) {
    await this.get(id, c);
    if (this.db.metadataEnabled)
      return this.db.query<any>(
        "SELECT call_id,run_id,step_id,tool_name,source,status,payload,started_at,completed_at FROM agent_tool_calls WHERE run_id=? ORDER BY started_at,call_id",
        [id],
      );
    return [...this.calls.values()].filter((r) => r.run_id === id);
  }

  async metrics(context: AccessContext, window = '24h') {
    let hours: number;
    try { hours = windowHours(window); }
    catch { throw new BadRequestException('统计窗口支持 24h、7d 或 30d'); }
    const from = new Date(Date.now() - hours * 3600000);
    const limit = 500;
    let runs: AgentMetricRun[];
    if (this.db.metadataEnabled) {
      const rows = await this.db.query<any>(
        `SELECT run_id,request_id,user_id,space_id,conversation_id,mode,status,payload,budget,graph_version,
          created_at,completed_at,active_ms FROM agent_runs
          WHERE user_id=? AND space_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 501`,
        [context.user_id, context.space_id, from],
      );
      runs = rows.map((row) => ({ ...row,
        payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
        budget: typeof row.budget === 'string' ? JSON.parse(row.budget) : row.budget,
        active_ms: row.graph_version ? Number(row.active_ms) : undefined,
      }));
    } else {
      runs = [...this.runs.values()].filter((run) => run.user_id === context.user_id &&
        run.space_id === context.space_id && new Date(run.created_at ?? 0) >= from)
        .sort((a, b) => new Date(b.created_at!).getTime() - new Date(a.created_at!).getTime());
    }
    return { window, from_time: from, to_time: new Date(), sampled_run_limit: limit,
      truncated: runs.length > limit, ...summarizeAgentRuns(runs.slice(0, limit)) };
  }
}
