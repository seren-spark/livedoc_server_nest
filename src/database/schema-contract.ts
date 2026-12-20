import { CURRENT_SCHEMA_VERSION } from './migration-version.js';

export const REQUIRED_SCHEMA_COLUMNS = {
  research_report_targets: ['target_id','doc_id','payload','state','revision_id','report_version','lease_id','next_check'],
  github_source_cleanup: ['doc_id','through_version','attempts','next_attempt'],
  github_source_sync: ['source_id','lease_id','lease_until','state','revision','checked_at','error'],
  github_source_files: ['source_id','doc_id','path','blob_sha','active'],
  research_report_sources: ['target_id','source_id','checked_version'],
  research_reports: ['doc_id','origin_run_id','payload'],
  research_report_revisions: ['revision_id','doc_id','question_id','base_version','adopted_version','payload','created_at'],
  writing_skills: ['skill_id','owner_id','space_id','revision','definition','updated_at'],
  writing_preference_states: ['space_id','user_id','revision','items','updated_at'],
  writing_preference_inputs: ['space_id','user_id','input_key','content_hash','result','created_at'],
  conversation_constraint_states: ['scope_key','user_id','space_id','conversation_id','document_key','revision','items','expires_at'],
  conversation_constraint_inputs: ['scope_key','input_key','content_hash','snapshot','expires_at'],
  wiki_pages: ['wiki_id','space_id','owner_id','origin_run_id','revision','status','payload','created_at','updated_at'],
  agent_user_settings: ['space_id','user_id','revision','payload','updated_at'],
  note_category_trees: ['space_id','owner_id','tree_revision'],
  note_categories: ['category_id','space_id','owner_id','parent_id','name','sort_order','deleted_at','delete_batch_id','delete_reason'],
  note_templates: ['template_id','space_id','owner_id','name','description','markdown','instructions','revision'],
  agent_runs: ['run_id','request_id','user_id','space_id','conversation_id','mode','status','payload','created_at','completed_at','graph_version','revision','stage','execution_generation','lease_expires_at','pause_requested','last_seq','active_ms','budget','control','resumable_until','updated_at'],
  agent_graph_checkpoints: ['thread_id','ns_key','checkpoint_ns','checkpoint_id','parent_id','checkpoint_type','checkpoint','metadata_type','metadata'],
  agent_graph_writes: ['thread_id','ns_key','checkpoint_id','task_id','write_idx','task_path','channel','value_type','value'],
  agent_run_artifacts: ['run_id','artifact_key','payload','created_at'],
  agent_run_events: ['run_id','seq','event','payload','created_at'],
  agent_model_reservations: ['reservation_id','run_id','generation','estimated','settled','prompt_tokens','completion_tokens'],
  agent_tool_calls: ['call_id','run_id','step_id','tool_name','source','status','payload','started_at','completed_at'],
  article_reactions: ['article_id', 'user_id', 'kind', 'created_at'],
  article_comments: ['comment_id', 'article_id', 'user_id', 'content', 'created_at', 'parent_comment_id', 'deleted_at'],
  article_drafts: ['article_id', 'space_id', 'owner_id', 'state', 'draft_version', 'draft', 'published_draft_version',
    'published_metadata', 'published_at', 'last_published_at', 'created_at', 'updated_at'],
  schema_migrations: ['version', 'applied_at'],
  demo_users: ['user_id', 'username', 'email', 'password_hash', 'space_id', 'is_active'],
  demo_user_teams: ['user_id', 'team_id'],
  demo_sessions: ['token_hash', 'user_id', 'expires_at', 'created_at'],
  agent_admission_lock: ['id'],
  knowledge_documents: [
    'active_index_batch','category_id','deleted_at','delete_batch_id',
    'doc_id', 'space_id', 'title', 'content', 'visibility', 'source_type', 'tags',
    'team_id', 'owner_id', 'url', 'editor_content', 'source_import_id',
    'document_version', 'index_status', 'active_index_version',
    'latest_index_job_id', 'chunk_count', 'indexed_at', 'index_error',
    'created_at', 'updated_at',
  ],
  index_jobs: [
    'job_id', 'doc_id', 'document_version', 'generation', 'status', 'attempts',
    'max_attempts', 'requested_by', 'space_id', 'request_payload',
    'config_fingerprint', 'dedupe_key', 'worker_id', 'lease_expires_at',
    'next_run_at', 'error', 'created_at', 'started_at', 'finished_at', 'updated_at',
  ],
  document_imports: [
    'import_id', 'space_id', 'owner_id', 'visibility', 'team_id', 'tags', 'folder',
    'title', 'filename', 'mime_type', 'file_size', 'sha256', 'source_asset_id',
    'status', 'progress', 'stage', 'parsed_content', 'editor_content',
    'parser_version', 'error', 'document_id', 'latest_job_id', 'created_at', 'updated_at',
  ],
  document_assets: [
    'asset_id', 'space_id', 'owner_id', 'import_id', 'doc_id', 'kind', 'filename',
    'mime_type', 'byte_size', 'sha256', 'storage_key', 'page_number', 'ordinal',
    'width', 'height', 'ocr_text', 'description', 'analysis_status',
    'analysis_error', 'created_at',
  ],
  document_import_jobs: [
    'job_id', 'import_id', 'status', 'attempts', 'max_attempts', 'generation',
    'requested_by', 'space_id', 'config_fingerprint', 'worker_id',
    'lease_expires_at', 'next_run_at', 'error', 'created_at', 'started_at',
    'finished_at', 'updated_at',
  ],
  conversation_messages: [
    'message_id', 'conversation_id', 'user_id', 'space_id', 'role', 'content',
    'created_at', 'expires_at',
  ],
  conversation_turns: [
    'turn_id', 'conversation_id', 'user_id', 'space_id', 'doc_id',
    'user_content', 'assistant_content', 'created_at', 'expires_at',
  ],
  document_memory_profiles: [
    'doc_id', 'space_id', 'source_document_version', 'status',
    'glossary', 'style_tags', 'global_settings',
    'source_chunk_hashes', 'last_error', 'created_at', 'updated_at',
  ],
  document_memory_jobs: [
    'job_id', 'doc_id', 'document_version', 'generation', 'status', 'attempts',
    'max_attempts', 'requested_by', 'space_id', 'dedupe_key',
    'worker_id', 'lease_expires_at', 'next_run_at', 'error', 'created_at',
    'started_at', 'finished_at', 'updated_at',
  ],
  rag_traces: [
    'trace_id', 'user_id', 'space_id', 'entrypoint', 'query_text', 'mode',
    'tool_name', 'status', 'has_evidence', 'retrieval_ms', 'generation_ms',
    'citation_count', 'inserted', 'helpful_state', 'model_name',
    'collection_name', 'payload', 'error', 'created_at', 'completed_at',
  ],
  rag_feedback_events: [
    'event_id', 'trace_id', 'user_id', 'space_id', 'action', 'comment', 'created_at',
  ],
} as const;

export const REQUIRED_SCHEMA_INDEXES = {
  research_report_targets: ['ix_report_targets_check'],
  research_report_sources: ['ix_report_sources_reverse'],
  conversation_constraint_states: ['PRIMARY','ix_constraint_document','ix_constraint_expiry'],
  conversation_constraint_inputs: ['PRIMARY','ix_constraint_input_expiry'],
  wiki_pages: ['PRIMARY','ux_wiki_origin','ix_wiki_owner'],
  note_category_trees: ['PRIMARY'],
  note_categories: ['PRIMARY','ix_categories_owner'],
  note_templates: ['PRIMARY','ix_templates_owner'],
  agent_admission_lock: ['PRIMARY'],
  agent_runs: ['PRIMARY','ux_agent_request','ix_agent_owner','ix_agent_active_lease'],
  agent_tool_calls: ['PRIMARY','ix_agent_tools'],
  article_reactions: ['PRIMARY', 'ix_reactions_user'],
  article_comments: ['PRIMARY', 'ix_comments_article', 'ix_comments_parent'],
  article_drafts: ['PRIMARY', 'ix_articles_owner', 'ix_articles_published'],
  knowledge_documents: ['PRIMARY', 'ix_documents_space', 'ix_documents_source_import'],
  index_jobs: ['PRIMARY', 'ix_jobs_claim', 'ix_jobs_document', 'ux_jobs_dedupe_key'],
  document_imports: ['PRIMARY', 'ix_imports_owner', 'ix_imports_status'],
  document_assets: ['PRIMARY', 'ux_assets_storage_key', 'ix_assets_import', 'ix_assets_document'],
  document_import_jobs: ['PRIMARY', 'ix_import_jobs_claim', 'ix_import_jobs_import'],
  conversation_turns: ['PRIMARY', 'ix_turns_scope', 'ix_turns_expiry', 'ix_turns_document'],
  document_memory_profiles: ['PRIMARY', 'ix_memory_profiles_scope'],
  document_memory_jobs: ['PRIMARY', 'ix_memory_jobs_claim', 'ix_memory_jobs_document', 'ux_memory_jobs_dedupe'],
  rag_traces: ['PRIMARY', 'ix_traces_scope', 'ix_traces_owner'],
  rag_feedback_events: ['PRIMARY', 'ix_feedback_trace', 'ix_feedback_scope'],
} as const;

export type SchemaContractProblem = {
  kind: 'version' | 'table' | 'column' | 'index';
  table?: string;
  name: string;
};

type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export async function inspectSchemaContract(query: Query): Promise<SchemaContractProblem[]> {
  const problems: SchemaContractProblem[] = [];
  const versions = await query<{ version: string }>(
    'SELECT version FROM schema_migrations WHERE version=?',
    [CURRENT_SCHEMA_VERSION],
  ).catch(() => []);
  if (!versions.length) problems.push({ kind: 'version', name: CURRENT_SCHEMA_VERSION });

  const columns = await query<{ table_name: string; column_name: string }>(
    `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()`,
  );
  const columnsByTable = new Map<string, Set<string>>();
  for (const row of columns) {
    const table = String(row.table_name);
    const names = columnsByTable.get(table) ?? new Set<string>();
    names.add(String(row.column_name));
    columnsByTable.set(table, names);
  }
  for (const [table, required] of Object.entries(REQUIRED_SCHEMA_COLUMNS)) {
    const actual = columnsByTable.get(table);
    if (!actual) {
      problems.push({ kind: 'table', table, name: table });
      continue;
    }
    for (const column of required) {
      if (!actual.has(column)) problems.push({ kind: 'column', table, name: column });
    }
  }

  const indexes = await query<{ table_name: string; index_name: string }>(
    `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()`,
  );
  const indexesByTable = new Map<string, Set<string>>();
  for (const row of indexes) {
    const table = String(row.table_name);
    const names = indexesByTable.get(table) ?? new Set<string>();
    names.add(String(row.index_name));
    indexesByTable.set(table, names);
  }
  for (const [table, required] of Object.entries(REQUIRED_SCHEMA_INDEXES)) {
    const actual = indexesByTable.get(table) ?? new Set<string>();
    for (const index of required) {
      if (!actual.has(index)) problems.push({ kind: 'index', table, name: index });
    }
  }
  return problems;
}

export function formatSchemaProblems(problems: SchemaContractProblem[]): string {
  return problems
    .map((problem) => problem.kind === 'version'
      ? `migration:${problem.name}`
      : `${problem.kind}:${problem.table}.${problem.name}`)
    .join(', ');
}
