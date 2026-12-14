// Capture the real SDK requests produced by controlled LiveDoc integration scenarios.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const mysql = process.argv.includes('--mysql');
if (mysql && !process.env.GRAPH_TEST_DATABASE_URL)
  throw new Error('Set GRAPH_TEST_DATABASE_URL for an isolated MySQL instance first');

const batches = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  batches.push({ url: req.url, body });
  res.writeHead(202, { 'Content-Type': 'application/json' });
  res.end('{}');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function verify(graph) {
  batches.length = 0;
  const args = graph
    ? ['scripts/run-graph-mysql-tests.mjs', '--testNamePattern', 'plan confirmation keeps run id']
    : [
        '--experimental-vm-modules',
        'node_modules/jest/bin/jest.js',
        '--silent',
        '--runInBand',
        '--runTestsByPath',
        'tests/agent-runtime.e2e.spec.ts',
        '--testNamePattern',
        'streams model waiting before the direct classifier',
      ];
  const child = spawn(process.execPath, args, {
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LIVEDOC_LANGSMITH_ENABLED: 'true',
      LIVEDOC_LANGSMITH_SAMPLE_RATE: '1',
      LANGSMITH_API_KEY: 'loopback-only-key',
      LANGSMITH_PROJECT: 'livedoc-test',
      LANGSMITH_WORKSPACE_ID: '',
      LANGSMITH_ENDPOINT: 'http://127.0.0.1:' + server.address().port,
      LLM_MODEL: 'controlled-model',
      LLM_PROVIDER: 'openai',
    },
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  const statuses = [],
    threads = new Set(),
    names = [];
  for (const { url, body } of batches) {
    assert.equal(url, '/runs/batch');
    if (
      /改写当前选区|这是什么|user_alice|editor_snapshot|loopback-only-key|controlled-test-model|controlled-graph-test/.test(
        body,
      )
    )
      throw new Error('Unexpected sensitive field in trace');
    const { post } = JSON.parse(body);
    const root = post[0];
    assert.equal(root.name, graph ? 'LiveDoc.Graph' : 'LiveDoc.Direct');
    statuses.push(root.extra.metadata.status);
    const ids = new Set();
    for (const r of post) {
      assert.equal(r.trace_id, root.id);
      assert.equal(r.session_name, 'livedoc-test');
      assert.deepEqual(r.inputs, {});
      assert.deepEqual(r.outputs, {});
      if (r !== root) assert.ok(ids.has(r.parent_run_id));
      ids.add(r.id);
      threads.add(r.extra.metadata.thread_id);
      names.push(r.name);
    }
  }
  assert.deepEqual(statuses, graph ? ['waiting_input', 'paused', 'awaiting_review'] : ['completed']);
  assert.equal(threads.size, 1);
  assert.ok(names.some((name) => name.startsWith('model.')));
  assert.ok(names.some((name) => name.startsWith('tool.')));
  if (graph) assert.equal(names.filter((name) => name === 'worker.prepare').length, 1);
  console.log(
    JSON.stringify({
      entry: graph ? 'graph' : 'direct',
      statuses,
      threads: threads.size,
      runs: names.length,
    }),
  );
}
try {
  await verify(false);
  if (mysql) await verify(true);
} finally {
  server.closeAllConnections();
  server.close();
}
