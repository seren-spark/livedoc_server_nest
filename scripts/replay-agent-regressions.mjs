import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const fixtures = {
  business: read('evals/agent-business-cases.json'),
  research: read('evals/agent-research-cases.json'),
};
const categories = ['unsupported_citation', 'ignored_constraint', 'wrong_selection', 'duplicate_after_resume'];
const records = read('evals/agent-regressions.json');
assert.equal(new Set(records.map(row => row.id)).size, records.length, 'Duplicate regression ID');
for (const row of records) {
  assert(/^[a-z0-9-]+$/u.test(row.id) && categories.includes(row.category));
  assert(fixtures[row.suite]?.some(fixture => fixture.id === row.fixture), `No controlled fixture for ${row.id}`);
  assert(row.provenance?.trim() && row.expected?.trim());
}

if (flag('--run-record')) {
  const run = read(flag('--run-record'));
  const category = flag('--category');
  assert(categories.includes(category), 'Choose a supported failure category');
  assert(typeof run.run_id === 'string' && run.run_id, 'Missing run identity');
  const feedback = run.payload?.feedback ?? {};
  const signals = {
    incorrect_answer: feedback.answer === 'incorrect',
    edit_conflicts: Object.values(feedback).filter(action => action === 'conflict').length,
    interrupted_or_failed: ['interrupted', 'failed', 'stopped'].includes(run.status),
  };
  assert(Object.values(signals).some(Boolean), 'Run has no recorded feedback, conflict or failure');
  console.log(JSON.stringify({
    run_hash: createHash('sha256').update(run.run_id).digest('hex'),
    category, signals, review: 'pending',
  }, null, 2));
} else if (flag('--failure-report')) {
  const report = read(flag('--failure-report'));
  const candidate = report.rows.find(row => row.case_id === flag('--case'));
  assert(candidate, 'Case not found in evaluation report');
  const category = flag('--category');
  assert(categories.includes(category), 'Choose a supported failure category');
  assert(['fail', 'blocked'].includes(candidate.status) || candidate.model_grade?.passed === false,
    'The selected row does not record a failure');
  // Copy only controlled IDs and outcome metadata. The reviewer supplies a minimal redacted fixture separately.
  console.log(JSON.stringify({
    case_id: /^[a-z0-9-]{1,128}$/u.test(candidate.case_id) ? candidate.case_id : null,
    dataset_hash: /^[a-f0-9]{64}$/u.test(report.dataset_hash) ? report.dataset_hash : null,
    status: candidate.status, category, review: 'pending',
  }, null, 2));
} else if (args.includes('--validate-only')) {
  console.log(JSON.stringify({ registered: records.length, categories: [...new Set(records.map(row => row.category))] }));
} else {
  for (const suite of Object.keys(fixtures)) {
    const cases = [...new Set(records.filter(row => row.suite === suite).map(row => row.fixture))];
    if (!cases.length) continue;
    const execution = spawnSync(process.execPath, ['--max-old-space-size=768', '--loader', 'ts-node/esm/transpile-only',
      'scripts/evaluate-agent-business.ts', ...(suite === 'research' ? ['--research'] : []),
      '--case', cases.join(',')], { stdio: 'inherit' });
    if (execution.error) throw execution.error;
    if (execution.status !== 0) process.exitCode = 1;
  }
}
