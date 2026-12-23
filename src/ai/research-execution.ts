import { AgentExecutionError } from './agent-execution.js';
import type { WorkerEnvironment } from './agent-runtime.types.js';

export const RESEARCH_EXECUTION = Object.freeze({
  version: 'research-incremental-1',
  chapters: 3,
  verification: 2,
});

/** Preserve input order. Stop admitting work at the first error and wait for in-flight writes to settle. */
export async function mapResearchTasks<T, R>(items: readonly T[], width: number, signal: AbortSignal | undefined,
  task: (item: T, index: number, beforeDispatch: () => void) => Promise<R>): Promise<R[]> {
  if (!Number.isSafeInteger(width) || width < 1 || width > RESEARCH_EXECUTION.chapters)
    throw new Error('研究并发数无效');
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const beforeDispatch = () => {
    signal?.throwIfAborted();
    if (failure) throw failure.error;
  };
  const worker = async () => {
    while (!failure && !signal?.aborted && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]!, index, beforeDispatch);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  signal?.throwIfAborted();
  if (failure) throw failure.error;
  return results;
}

type Reserve = NonNullable<WorkerEnvironment['ledger']>['reserve'];

/** Retry only a refused reservation, never a dispatched model request. The DB is the budget authority. */
export function coordinateReservations(reserve: Reserve, signal: AbortSignal): Reserve {
  const outstanding = new Set<Promise<void>>();
  return async (...args) => {
    for (;;) {
      signal.throwIfAborted();
      const siblings = [...outstanding];
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      outstanding.add(done);
      const finish = () => { outstanding.delete(done); release(); };
      try {
        const settle = await reserve(...args);
        return async actual => {
          try { await settle(actual); } finally { finish(); }
        };
      } catch (error) {
        finish();
        if (!(error instanceof AgentExecutionError) || error.code !== 'AGENT_BUDGET_EXCEEDED' || !siblings.length)
          throw error;
        await Promise.all(siblings);
      }
    }
  };
}
