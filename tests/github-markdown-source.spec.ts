import { describe, expect, jest, test } from '@jest/globals';
import { readGithubBatch, GithubRateLimited, GithubAccessUnconfirmed, GithubMarkdownClient, GithubSourceUnavailable, githubDocumentId, parseGithubSources, syncSourcePool } from '../src/documents/github-markdown-source.js';

test.each([true, false])('permission denial dominates network failures regardless of arrival order: %s', async first => {
  const denied = new GithubSourceUnavailable();
  const errors = [new Error('timeout'), new GithubRateLimited(), new GithubAccessUnconfirmed()];
  for (const other of errors) {
    const immediate = first ? denied : other;
    const delayed = first ? other : denied;
    const pending = Promise.resolve().then(() => { throw delayed; });
    await expect(readGithubBatch([Promise.reject(immediate), pending])).rejects.toBe(denied);
  }
});

const source = {
  id: 'test', owner: 'livedoc-test', repo: 'fixtures', ref: 'work/docs', user_id: 'alice', space_id: 'space_a',
  token_env: 'GITHUB_FIXTURE_TOKEN',
};
const sha = 'c'.repeat(40);
const signal = new AbortController().signal;

describe('GitHub Markdown source', () => {
  test('bounds parallelism and keeps processing after a source fails', async () => {
    let running = 0, peak = 0;
    const failed: number[] = [], done: number[] = [];
    await syncSourcePool([1, 2, 3, 4, 5], async id => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      if (id === 2) throw new Error();
      done.push(id);
    }, id => failed.push(id));
    expect(peak).toBe(3);
    expect(failed).toEqual([2]);
    expect(done.sort()).toEqual([1, 3, 4, 5]);
  });

  test('reads a ref tree and addresses ordinary Markdown files by immutable blob SHA', async () => {
    const request = jest.fn<typeof fetch>();
    request.mockResolvedValueOnce(Response.json({
      sha, truncated: false,
      tree: [
        { path: 'docs/guide.md', type: 'blob', mode: '100644', sha, size: 4 },
        { path: 'notes.MARKDOWN', type: 'blob', mode: '100755', sha },
        { path: 'link.md', type: 'blob', mode: '120000', sha },
        { path: 'bin', type: 'tree', mode: '040000', sha },
      ],
    }));
    const bytes = Buffer.from('说明');
    request.mockResolvedValueOnce(Response.json({ sha, encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }));
    const client = new GithubMarkdownClient(request);
    await expect(client.snapshot(source, 'fixture-token', signal)).resolves.toEqual({
      revision: sha, files: [{ path: 'docs/guide.md', sha }, { path: 'notes.MARKDOWN', sha }],
    });
    await expect(client.read(source, 'fixture-token', sha, signal)).resolves.toBe('说明');
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/livedoc-test/fixtures/git/trees/work%2Fdocs?recursive=1',
      `https://api.github.com/repos/livedoc-test/fixtures/git/blobs/${sha}`,
    ]);
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error', headers: { Authorization: 'Bearer fixture-token' }, signal,
    });
  });

  test('distinguishes explicit loss of access from rate limits and incomplete snapshots', async () => {
    const request = jest.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('not visible', { status: 404 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }))
      .mockResolvedValueOnce(Response.json({ sha, truncated: true, tree: [] }));
    const client = new GithubMarkdownClient(request);
    await expect(client.snapshot(source, 'fixture-token', signal)).rejects.toBeInstanceOf(GithubAccessUnconfirmed);
    const denied = new GithubMarkdownClient(async () => new Response('denied', { status: 403 }));
    await expect(denied.snapshot(source, 'fixture-token', signal)).rejects.toHaveProperty('constructor', GithubSourceUnavailable);
    await expect(client.snapshot(source, 'fixture-token', signal)).rejects.toThrow('HTTP 403');
    await expect(client.snapshot(source, 'fixture-token', signal)).rejects.toThrow('incomplete');
  });

  test('isolates document identities by account, space, repository and path', () => {
    const id = githubDocumentId(source, 'guide.md');
    expect(githubDocumentId({ ...source, owner: 'LIVEDOC-TEST' }, 'guide.md')).toBe(id);
    expect(githubDocumentId({ ...source, user_id: 'bob' }, 'guide.md')).not.toBe(id);
    expect(githubDocumentId({ ...source, space_id: 'space_b' }, 'guide.md')).not.toBe(id);
    expect(githubDocumentId({ ...source, repo: 'another' }, 'guide.md')).not.toBe(id);
    expect(githubDocumentId(source, 'other.md')).not.toBe(id);
    expect(() => parseGithubSources(JSON.stringify([source, source]))).toThrow('unique');
  });
});
