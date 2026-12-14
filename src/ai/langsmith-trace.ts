import { createHmac, randomUUID } from 'node:crypto';
import type { RunCreate } from 'langsmith/schemas';
import type { LangSmithConfig } from '../config/langsmith-config.js';
import type { AgentSpan } from './agent-execution.js';

export interface AgentTrace {
  runId: string;
  mode: string;
  started: number;
  status: string;
  spans: readonly AgentSpan[];
  offset?: number;
  generation?: number;
  graphVersion?: string;
  errorCode?: string;
}

// Tool names may come from a model. A syntactically valid name is not necessarily safe.
const names = new Set([
  'prepare',
  'make_plan',
  'review_plan',
  'decide_next',
  'execute_step',
  'after_batch',
  'clarify',
  'update_constraints',
  'compose',
  'review_candidate',
  'deliver',
  'research_brief',
  'verify_evidence',
  'recover_candidate',
  'primary',
  'reader',
  'researcher',
  'supervisor',
  'classifier',
  'main',
  'plan',
  'critic',
  'writer',
  'coverage',
  'research_compressor',
  'context_compaction',
  'web_summary',
  'native_web_search',
  'wiki_coverage',
  'writing_preferences',
  'conversation_constraints',
  'evidence_verification',
  'evidence_repair',
  'research_coverage',
  'research_repair',
  'research_section',
  'research_integrate',
  'read_current_document',
  'read_reference',
  'read_knowledge_document',
  'read_task_evidence',
  'search_knowledge_base',
  'list_templates',
  'read_template',
  'list_categories',
  'propose_document_edits',
  'propose_new_document',
  'submit_plan',
  'finish_answer',
  'request_clarification',
]);
const statuses = new Set([
  'completed',
  'awaiting_review',
  'needs_input',
  'paused',
  'waiting_input',
  'interrupted',
  'stopped',
  'failed',
]);
const errors = new Set([
  'AGENT_TIMEOUT',
  'AGENT_STOPPED',
  'AGENT_INTERRUPTED',
  'AGENT_BUDGET_EXCEEDED',
  'AGENT_LEASE_LOST',
  'ACCESS_DENIED',
  'SOURCE_UNAVAILABLE',
  'SOURCE_CHANGED',
  'UPSTREAM_RATE_LIMIT',
  'UPSTREAM_UNAVAILABLE',
  'UPSTREAM_NETWORK',
  'UPSTREAM_NETWORK_DENIED',
  'INVALID_INPUT',
  'WORKFLOW_CHANGED',
]);
const safeError = (code?: string) => (code && errors.has(code) ? code : 'AGENT_FAILED');
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// Only deployment model identifiers, never profile URLs, arbitrary attributes or call arguments.
function modelMetadata(a: AgentSpan['attributes']) {
  const { model, provider, prompt_tokens: input, completion_tokens: output } = a;
  const result: Record<string, unknown> = {};
  if (
    typeof model === 'string' &&
    /^[a-z0-9][a-z0-9_.:/-]{0,119}$/i.test(model) &&
    !model.includes('://') &&
    !/^sk-/i.test(model)
  )
    result.ls_model_name = model;
  if (typeof provider === 'string' && /^[a-z0-9_-]{1,40}$/i.test(provider) && !/^sk-/i.test(provider))
    result.ls_provider = provider;
  if (count(a.attempt)) result.attempt = a.attempt;
  if (count(input) && count(output))
    result.usage_metadata = { input_tokens: input, output_tokens: output, total_tokens: input + output };
  return result;
}

function order(start: number, id: string) {
  return new Date(start).toISOString().replace(/[-:.]/g, '').replace('Z', '000Z') + id;
}

const MAX_SPANS = 256;

/** Construct new wire objects. Do not extend or serialize the original spans or Agent payload. */
export function projectAgentTrace(trace: AgentTrace, config: LangSmithConfig): RunCreate[] {
  const digest = createHmac('sha256', config.apiKey).update('livedoc:run:').update(trace.runId).digest();
  if (digest.readUInt32BE() / 0x100000000 >= config.sampleRate) return [];
  const graph = trace.generation !== undefined;
  const shared = {
    thread_id: digest.toString('hex'),
    mode: ['ask', 'plan', 'agent', 'edit'].includes(trace.mode) ? trace.mode : 'other',
    ...(graph
      ? { generation: trace.generation, graph_version: trace.graphVersion === 'v2' ? 'v2' : 'v1' }
      : {}),
  };
  const offset = trace.offset ?? 0;
  const current = trace.spans.slice(offset, offset + MAX_SPANS);
  const omitted = Math.max(0, trace.spans.length - offset - current.length);
  const status = statuses.has(trace.status) ? trace.status : 'failed';
  const end = Date.now();
  const traceId = randomUUID();
  const root = { id: traceId, order: order(trace.started, traceId) };
  const common = { session_name: config.project, trace_id: root.id, inputs: {}, outputs: {} };
  const runs: RunCreate[] = [
    {
      ...common,
      id: root.id,
      dotted_order: root.order,
      run_type: 'chain',
      name: graph ? 'LiveDoc.Graph' : 'LiveDoc.Direct',
      start_time: trace.started,
      end_time: end,
      extra: { metadata: { ...shared, status, omitted_spans: omitted } },
      ...(status === 'failed' || trace.errorCode ? { error: safeError(trace.errorCode) } : {}),
    },
  ];
  // startAgentSpan appends the parent before its children, including parallel workers.
  const parents = new Map<string, typeof root>();
  for (const span of current) {
    const parent = parents.get(span.parent_span_id) ?? root;
    const id = randomUUID();
    const start = Date.parse(span.started_at);
    const dotted = parent.order + '.' + order(start, id);
    parents.set(span.span_id, { id, order: dotted });
    const kind = span.kind;
    const name = names.has(span.name) ? span.name : span.name.startsWith('mcp__') ? 'mcp' : 'other';
    const state = span.status === 'running' ? 'interrupted' : span.status;
    runs.push({
      ...common,
      id,
      parent_run_id: parent.id,
      dotted_order: dotted,
      run_type: kind === 'model' ? 'llm' : kind === 'tool' ? 'tool' : 'chain',
      name: kind + '.' + name,
      start_time: start,
      end_time: span.duration_ms === undefined ? end : start + span.duration_ms,
      extra: {
        metadata: { ...shared, status: state, ...(kind === 'model' ? modelMetadata(span.attributes) : {}) },
      },
      ...(state === 'error' ? { error: safeError(span.error_code) } : {}),
    });
  }
  return runs;
}
