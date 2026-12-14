import { describe, expect, test, jest, afterEach } from '@jest/globals';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Logger } from '@nestjs/common';
import { langSmithConfig } from '../src/config/langsmith-config.js';
import type { AppConfig } from '../src/config/app-config.js';
import { LangSmithService } from '../src/ai/langsmith.service.js';
import { projectAgentTrace, type AgentTrace } from '../src/ai/langsmith-trace.js';
import { recordModelUsage, type AgentSpan } from '../src/ai/agent-execution.js';

const secret = 'PRIVATE_DOCUMENT';
const options = {
  project: 'test-project',
  apiKey: 'fake-test-key',
  endpoint: 'http://127.0.0.1:1',
  workspaceId: 'test-workspace',
  sampleRate: 1,
};
const service = (endpoint: string) =>
  new LangSmithService({ langSmith: { ...options, endpoint } } as AppConfig);
const span = (kind: AgentSpan['kind'], name: string, parent = 'local-id'): AgentSpan => ({
  span_id: name,
  parent_span_id: parent,
  kind,
  name,
  status: 'success',
  started_at: new Date().toISOString(),
  duration_ms: 5,
  task_id: secret,
  attributes: { prompt: secret, call_id: secret },
});
const trace = (): AgentTrace => ({
  started: Date.now() - 30,
  runId: 'local-id',
  mode: 'ask',
  status: 'completed',
  spans: [
    span('worker', 'prepare'),
    {
      ...span('model', 'main', 'prepare'),
      attributes: {
        model: 'gpt-4.1-mini',
        provider: 'openai',
        attempt: 2,
        prompt_tokens: 42,
        completion_tokens: 7,
        prompt: secret,
        model_profile: secret,
      },
    },
    { ...span('tool', secret, 'prepare'), status: 'error', error_code: secret },
  ],
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('LangSmith opt-in', () => {
  test('off by default even with an API key, validates opt-in, blocks global tracing', () => {
    expect(langSmithConfig({ LANGSMITH_API_KEY: 'ignored' })).toBeUndefined();
    const env = { LIVEDOC_LANGSMITH_ENABLED: 'true', LANGSMITH_API_KEY: 'key' };
    expect(langSmithConfig(env)).toMatchObject({
      endpoint: 'https://api.smith.langchain.com',
      sampleRate: 1,
    });
    expect(() => langSmithConfig({ ...env, LANGSMITH_API_KEY: '' })).toThrow('LANGSMITH_API_KEY');
    expect(() => langSmithConfig({ ...env, LIVEDOC_LANGSMITH_SAMPLE_RATE: 'NaN' })).toThrow('SAMPLE_RATE');
    for (const endpoint of [
      'http://example.org',
      'https://user:pass@example.org',
      'not a URL',
      'https://example.org/?q=secret',
    ])
      expect(() => langSmithConfig({ ...env, LANGSMITH_ENDPOINT: endpoint })).toThrow('LANGSMITH_ENDPOINT');
    for (const flag of [
      'LANGSMITH_TRACING',
      'LANGSMITH_TRACING_V2',
      'LANGCHAIN_TRACING',
      'LANGCHAIN_TRACING_V2',
    ])
      expect(() => langSmithConfig({ [flag]: 'true' })).toThrow('global');
  });

  test('disabled and zero sampling send nothing', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    for (const settings of [undefined, { ...options, sampleRate: 0 }]) {
      const exporter = new LangSmithService({ langSmith: settings } as AppConfig);
      exporter.record(trace());
      await exporter.flush();
      expect(exporter.stats().enabled).toBe(false);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  test('each resume gets a new root, a stable thread and only its new spans', () => {
    const input = { ...trace(), generation: 1, graphVersion: 'v2', status: 'paused' };
    const first = projectAgentTrace(input, options);
    const second = projectAgentTrace({ ...input, generation: 2, offset: 2, status: 'completed' }, options);
    expect(second).toHaveLength(2);
    expect(first[0]!.id).not.toBe(second[0]!.id);
    const thread = first[0]!.extra!.metadata.thread_id;
    expect(
      second.every((r) => r.extra!.metadata.thread_id === thread && r.extra!.metadata.generation === 2),
    ).toBe(true);
    expect(second[1]!.parent_run_id).toBe(second[0]!.id);
    expect(projectAgentTrace({ ...input, runId: 'another' }, options)[0]!.extra!.metadata.thread_id).not.toBe(
      thread,
    );
    const partial = { ...options, sampleRate: 0.5 };
    expect(Boolean(projectAgentTrace(input, partial).length)).toBe(
      Boolean(projectAgentTrace({ ...input, generation: 2 }, partial).length),
    );
    expect(
      projectAgentTrace({ ...input, spans: Array(300).fill(input.spans[0]) }, options)[0]!.extra!.metadata
        .omitted_spans,
    ).toBe(44);
  });

  test('does not pass through private model URLs, MCP namespaces or raw errors', () => {
    const model = span('model', 'main');
    model.attributes.model = 'https://private-host/model';
    model.attributes.provider = 'private-host.example.org';
    const tool = span('tool', 'mcp__' + secret);
    const result = projectAgentTrace(
      { ...trace(), mode: secret, status: 'failed', errorCode: secret, spans: [model, tool] },
      options,
    );
    expect(result[0]?.error).toBe('AGENT_FAILED');
    expect(result[2]?.name).toBe('tool.mcp');
    expect(JSON.stringify(result)).not.toContain('private-host');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test('unknown usage stays unknown and measured zero remains valid', () => {
    const model = span('model', 'main');
    recordModelUsage(model, {});
    const usage = () =>
      projectAgentTrace({ ...trace(), spans: [model] }, options)[1]!.extra!.metadata.usage_metadata;
    expect(usage()).toBeUndefined();
    recordModelUsage(model, { prompt_tokens: 0, completion_tokens: 0 });
    expect(usage()).toEqual({ input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  });
});

describe('SDK wire transport', () => {
  test('sends only allowlisted fields to loopback, links children and survives a failed batch', async () => {
    const received: { url?: string; key?: string; workspace?: string; body: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push({
        url: req.url,
        key: String(req.headers['x-api-key']),
        workspace: String(req.headers['x-tenant-id']),
        body,
      });
      res.writeHead(received.length === 1 ? 429 : 202, {
        'Retry-After': '500',
        'Content-Type': 'application/json',
      });
      res.end(received.length === 1 ? secret : '{}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('loopback unavailable');
    const logger = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const exporter = service('http://127.0.0.1:' + address.port);
    try {
      exporter.record(trace());
      exporter.record(trace());
      await exporter.beforeApplicationShutdown();
      expect(exporter.stats()).toEqual({ enabled: true, sent: 1, dropped: 1, queued: 0 });
      expect(received).toHaveLength(2);
      const request = received[1]!;
      expect(request).toMatchObject({
        url: '/runs/batch',
        key: options.apiKey,
        workspace: options.workspaceId,
      });
      for (const value of [secret, options.apiKey, 'local-id', 'model_profile', 'call_id', 'prompt_tokens'])
        expect(request.body).not.toContain(value);
      expect(JSON.stringify(logger.mock.calls)).not.toContain(secret);
      const { post } = JSON.parse(request.body);
      expect(post).toHaveLength(4);
      const [root, worker, llm, tool] = post;
      expect(root).toMatchObject({
        name: 'LiveDoc.Direct',
        session_name: options.project,
        trace_id: root.id,
      });
      expect(worker.parent_run_id).toBe(root.id);
      expect(llm).toMatchObject({
        run_type: 'llm',
        parent_run_id: worker.id,
        extra: {
          metadata: {
            ls_model_name: 'gpt-4.1-mini',
            ls_provider: 'openai',
            attempt: 2,
            usage_metadata: { input_tokens: 42, output_tokens: 7, total_tokens: 49 },
          },
        },
      });
      expect(tool).toMatchObject({
        name: 'tool.other',
        run_type: 'tool',
        error: 'AGENT_FAILED',
        parent_run_id: worker.id,
      });
      expect(llm.dotted_order.startsWith(worker.dotted_order + '.')).toBe(true);
      for (const r of post) {
        expect(r.inputs).toEqual({});
        expect(r.outputs).toEqual({});
        expect(r.trace_id).toBe(root.id);
        expect(r.extra.metadata.thread_id).toBe(root.extra.metadata.thread_id);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);
  test('a hung request is aborted and the next trace can still ship', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (_url, init) => {
        const signal = init!.signal!;
        await once(signal, 'abort');
        throw signal.reason;
      })
      .mockResolvedValueOnce(new Response('{}'));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const exporter = service(options.endpoint);
    exporter.record(trace());
    exporter.record(trace());
    await exporter.flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(exporter.stats()).toMatchObject({ sent: 1, dropped: 1, queued: 0 });
  }, 10000);

  test('a stalled export never blocks admission and queue size stays bounded', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await pending;
      return new Response('{}');
    });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const exporter = service(options.endpoint);
    for (let i = 0; i < 40; i++) exporter.record(trace());
    expect(exporter.stats()).toMatchObject({ sent: 0, queued: 32, dropped: 7 });
    release();
    await exporter.flush();
    expect(exporter.stats()).toMatchObject({ sent: 33, queued: 0, dropped: 7 });
  });
});
