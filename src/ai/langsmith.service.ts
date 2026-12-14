import { Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import { Client } from 'langsmith';
import type { RunCreate } from 'langsmith/schemas';
import { AppConfig } from '../config/app-config.js';
import type { LangSmithConfig } from '../config/langsmith-config.js';
import { projectAgentTrace, type AgentTrace } from './langsmith-trace.js';

const MAX_PENDING = 32;
const TIMEOUT_MS = 3000;

/** Best-effort export only. The local audit remains authoritative. */
@Injectable()
export class LangSmithService implements BeforeApplicationShutdown {
  private readonly settings?: LangSmithConfig;
  private readonly client?: Client;
  private readonly queue: RunCreate[][] = [];
  private readonly logger = new Logger(LangSmithService.name);
  private readonly stop = new AbortController();
  private sending?: Promise<void>;
  private closing = false;
  private nextWarning = 0;
  private sent = 0;
  private dropped = 0;

  constructor(config: AppConfig) {
    const settings = config.langSmith;
    if (!settings?.sampleRate) return;
    this.settings = settings;
    this.client = new Client({
      apiUrl: settings.endpoint,
      apiKey: settings.apiKey,
      workspaceId: settings.workspaceId,
      autoBatchTracing: false,
      manualFlushMode: true,
      omitTracedRuntimeInfo: true,
      hideInputs: true,
      hideOutputs: true,
      timeout_ms: TIMEOUT_MS,
      callerOptions: { maxRetries: 0 },
      fetchOptions: { redirect: 'error' },
      fetchImplementation: async (url, init) => {
        const response = await fetch(url, {
          ...init,
          signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
        });
        // Never parse remote error bodies or wait for SDK Retry-After on the export queue.
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('LangSmith export failed');
        }
        return response;
      },
    });
  }

  record(trace: AgentTrace) {
    if (!this.client || !this.settings || this.closing) return;
    try {
      if (this.queue.length >= MAX_PENDING) return this.drop();
      const runs = projectAgentTrace(trace, this.settings);
      if (!runs.length) return;
      this.queue.push(runs);
      this.sending ??= this.drain(this.client);
    } catch {
      this.drop();
    }
  }

  private async drain(client: Client) {
    while (this.queue.length) {
      const runCreates = this.queue.shift()!;
      try {
        await client.batchIngestRuns({ runCreates });
        this.sent++;
      } catch {
        this.drop();
      }
    }
    this.sending = undefined;
  }

  private drop() {
    this.dropped++;
    // SDK errors can contain response bodies or headers.
    if (Date.now() >= this.nextWarning) {
      this.nextWarning = Date.now() + 60_000;
      this.logger.warn('LangSmith export dropped a trace. Check endpoint, credentials and queue load.');
    }
  }

  stats() {
    return {
      enabled: Boolean(this.client),
      sent: this.sent,
      dropped: this.dropped,
      queued: this.queue.length,
    };
  }

  async flush() {
    await this.sending;
  }

  async beforeApplicationShutdown() {
    this.closing = true;
    if (!this.sending) return;
    const timer = setTimeout(() => {
      this.dropped += this.queue.length;
      this.queue.length = 0;
      this.stop.abort();
    }, TIMEOUT_MS);
    try {
      await this.flush();
    } finally {
      clearTimeout(timer);
    }
  }
}
