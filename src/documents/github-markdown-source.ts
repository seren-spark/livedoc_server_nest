import { createHash } from 'node:crypto';
import { z } from 'zod';

export const GITHUB_DOCUMENT_PREFIX = 'ghsrc_';

const sourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
  user_id: z.string().min(1).max(128),
  space_id: z.string().min(1).max(128),
  owner: z.string().regex(/^[a-z0-9-]{1,39}$/iu),
  repo: z.string().regex(/^[a-z0-9_.-]{1,100}$/iu).refine(value => value !== '.' && value !== '..'),
  ref: z.string().min(1).max(200).refine(value => !/[\u0000-\u0020\u007f]/u.test(value) && value !== '.' && value !== '..'),
  token_env: z.string().regex(/^[A-Z][A-Z0-9_]+$/u),
}).strict();

export type GithubSource = z.infer<typeof sourceSchema>;
interface TreeFile { path: string; sha: string }
export interface GithubSnapshot { revision: string; files: TreeFile[] }

export class GithubSourceUnavailable extends Error {}
// A bad token or a misspelled branch also causes 401/404. Hide the source without erasing it.
export class GithubAccessUnconfirmed extends GithubSourceUnavailable {}
export class GithubRateLimited extends Error {}

export const SYNC_LIMITS = {
  sourceConcurrency: 3, downloadConcurrency: 8, requestMs: 55_000,
  pollMs: 60_000, leaseSeconds: 90, maxBackoffMs: 900_000,
  maxFiles: 250, maxFileBytes: 512 * 1024,
  maxAutoRepairs: 2, repairDelaySeconds: 120,
} as const;

// Wait for the entire batch. A fast timeout must not mask a slower access denial.
export async function readGithubBatch<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
  if (errors.length) {
    throw errors.find(error => error instanceof GithubSourceUnavailable && !(error instanceof GithubAccessUnconfirmed))
      ?? errors.find(error => error instanceof GithubAccessUnconfirmed)
      ?? errors.find(error => error instanceof GithubRateLimited)
      ?? errors[0];
  }
  return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
}

export async function syncSourcePool<T>(items: T[], run: (item: T) => Promise<void>, onError: (item: T) => void) {
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const item = items[index++]!;
      try { await run(item); } catch { onError(item); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_LIMITS.sourceConcurrency, items.length) }, worker));
}

export function parseGithubSources(value = '[]'): GithubSource[] {
  const sources = z.array(sourceSchema).parse(JSON.parse(value));
  if (new Set(sources.map(source => source.id)).size !== sources.length)
    throw new Error('GitHub Markdown source IDs must be unique');
  return sources;
}

export function githubDocumentId(source: GithubSource, path: string): string {
  return GITHUB_DOCUMENT_PREFIX + createHash('sha256').update(JSON.stringify([
    source.id, source.space_id, source.user_id, source.owner.toLowerCase(), source.repo.toLowerCase(), source.ref, path,
  ])).digest('hex');
}

const objectId = z.string().regex(/^[a-f0-9]{40,64}$/u);
const treeSchema = z.object({ sha: objectId, truncated: z.boolean(), tree: z.array(z.object({
  path: z.string(), sha: objectId, mode: z.string(), type: z.string(), size: z.number().optional(),
})) });

export class GithubMarkdownClient {
  constructor(private readonly request: typeof fetch = fetch) {}

  async snapshot(source: GithubSource, token: string, signal: AbortSignal): Promise<GithubSnapshot> {
    const value = await this.get(source, token, `git/trees/${encodeURIComponent(source.ref)}?recursive=1`, signal);
    const tree = treeSchema.parse(value);
    if (tree.truncated) throw new Error('GitHub Markdown tree is incomplete');
    const files = tree.tree.filter(file => file.type === 'blob' && ['100644', '100755'].includes(file.mode) &&
      /\.(md|markdown)$/iu.test(file.path));
    if (files.length > SYNC_LIMITS.maxFiles || files.some(file => file.path.length > 500 || (file.size ?? 0) > SYNC_LIMITS.maxFileBytes))
      throw new Error('GitHub Markdown source exceeds the supported size');
    return { revision: tree.sha, files: files.map(({ path, sha }) => ({ path, sha })) };
  }

  async read(source: GithubSource, token: string, sha: string, signal: AbortSignal) {
    const result = z.object({ sha: objectId, encoding: z.literal('base64'), content: z.string(),
      size: z.number().int().nonnegative().max(SYNC_LIMITS.maxFileBytes) }).parse(
      await this.get(source, token, `git/blobs/${encodeURIComponent(sha)}`, signal),
    );
    const bytes = Buffer.from(result.content, 'base64');
    if (result.sha !== sha || bytes.length !== result.size ||
      !/^[A-Za-z0-9+/=\r\n]*$/u.test(result.content)) throw new Error('Invalid GitHub Markdown blob');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  private async get(source: GithubSource, token: string, route: string, signal: AbortSignal) {
    const response = await this.request(`https://api.github.com/repos/${source.owner}/${source.repo}/${route}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error', signal,
    });
    if ([401, 404].includes(response.status)) throw new GithubAccessUnconfirmed();
    if (response.status === 451) throw new GithubSourceUnavailable();
    if (response.status === 403) {
      const message = await response.text();
      if (response.headers.get('x-ratelimit-remaining') !== '0' && !response.headers.has('retry-after') && !/rate limit|abuse/i.test(message))
        throw new GithubSourceUnavailable();
    }
    if (response.status === 403 || response.status === 429)
      throw new GithubRateLimited(`GitHub Markdown upstream returned HTTP ${response.status}`);
    if (!response.ok) throw new Error(`GitHub Markdown upstream returned HTTP ${response.status}`);
    return response.json() as Promise<unknown>;
  }
}
