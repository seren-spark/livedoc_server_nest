export interface LangSmithConfig {
  endpoint: string;
  apiKey: string;
  project: string;
  workspaceId?: string;
  sampleRate: number;
}

export function langSmithConfig(env: NodeJS.ProcessEnv): LangSmithConfig | undefined {
  // A global LangChain tracer can export raw graph state, including resume commands,
  // independently of the per-run projection and sampling below.
  for (const key of [
    'LANGSMITH_TRACING',
    'LANGSMITH_TRACING_V2',
    'LANGCHAIN_TRACING',
    'LANGCHAIN_TRACING_V2',
  ]) {
    if (env[key]?.trim().toLowerCase() === 'true')
      throw new Error('Disable global ' + key + ' and use LIVEDOC_LANGSMITH_ENABLED for sanitized traces');
  }
  if (env.LIVEDOC_LANGSMITH_ENABLED?.trim().toLowerCase() !== 'true') return;
  const apiKey = env.LANGSMITH_API_KEY?.trim();
  if (!apiKey) throw new Error('LIVEDOC_LANGSMITH_ENABLED requires LANGSMITH_API_KEY');
  const project = env.LANGSMITH_PROJECT?.trim() || 'livedoc';
  const sampleRate = Number(env.LIVEDOC_LANGSMITH_SAMPLE_RATE ?? 1);
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1)
    throw new Error('LIVEDOC_LANGSMITH_SAMPLE_RATE must be between 0 and 1');
  const raw = env.LANGSMITH_ENDPOINT?.trim() || 'https://api.smith.langchain.com';
  const endpoint = URL.canParse(raw) ? new URL(raw) : undefined;
  if (
    !endpoint ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)))
  ) {
    throw new Error(
      'LANGSMITH_ENDPOINT must use HTTPS (HTTP allowed on loopback only), without credentials, query or fragment',
    );
  }
  return {
    apiKey,
    project,
    sampleRate,
    endpoint: endpoint.href.replace(/\/+$/, ''),
    workspaceId: env.LANGSMITH_WORKSPACE_ID?.trim() || undefined,
  };
}
