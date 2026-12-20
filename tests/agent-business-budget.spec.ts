import { mkdtempSync, readFileSync, writeFileSync, rmSync, rmdirSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gradeBusinessCase } from '../scripts/agent-business-report.js';
import { summarizePortfolio } from '../scripts/research-portfolio.js';
import { reserveBusinessModelRequest } from '../scripts/agent-business-budget.js';

test('a delivered portfolio document must satisfy every evidence and requirement criterion', () => {
  const rubric = { requirements: [{ id: 'q1', criterion: '回答约束' }],
    claims: [{ id: 'c1', criterion: '来源支持结论' }], sources: [] };
  const grade = { requirements: { q1: true }, claims: { c1: true }, issues: [] };
  expect(gradeBusinessCase(grade, rubric).model_grade.passed).toBe(true);
  expect(gradeBusinessCase({ ...grade, claims: { c1: false } }, rubric).model_grade.passed).toBe(false);
  expect(gradeBusinessCase({ ...grade, issues: ['超出资料范围'] }, rubric).model_grade.passed).toBe(false);
  expect(() => gradeBusinessCase({ ...grade, claims: {} }, rubric)).toThrow();
});

test('charges unreported attempts once and separates judge cost from writing', () => {
  const portfolio_rubric = { requirements: [], claims: [], sources: [] };
  const summary = summarizePortfolio([
    { status: 'pass', portfolio_rubric, generation_duration_ms: 40, duration_ms: 80,
      attempts: [{ budget: { charged_tokens: 12, prompt_tokens: 8, completion_tokens: 4 } }], judge_usage: { prompt_tokens: 5 } },
    { status: 'fail', portfolio_rubric, duration_ms: 20,
      attempts: [{ budget: { charged_tokens: 100, estimated_requests: 1 } }] },
  ]);
  expect(summary).toMatchObject({ tokens_per_success: 112, measured_task_tokens: 12, estimated_requests: 1,
    judge_tokens: 5, elapsed_ms_per_success: 60 });
});

describe('real business evaluation request cap', () => {
  let directory: string;
  beforeEach(() => { mkdirSync('.cache', { recursive: true }); directory = mkdtempSync(resolve('.cache', 'agent-business-budget-')); });
  afterEach(() => {
    rmSync(join(directory, 'counter.json'), { force: true });
    rmSync(join(directory, 'counter.json.tmp'), { force: true });
    rmdirSync(directory);
  });

  test('allows exactly 100 reservations and refuses the next request before dispatch', () => {
    const path = join(directory, 'counter.json');
    writeFileSync(path, '{"requests":0}');
    let dispatched = 0;
    for (let index = 0; index < 100; index++) {
      reserveBusinessModelRequest(path);
      dispatched++;
    }
    expect(() => { reserveBusinessModelRequest(path); dispatched++; })
      .toThrow('100次模型请求上限');
    expect(dispatched).toBe(100);
    expect(JSON.parse(readFileSync(path, 'utf8')).requests).toBe(100);
  });

  test('isolates the second lane from unused first-lane capacity while retaining the hard cap', () => {
    const path = join(directory, 'counter.json');
    writeFileSync(path, '{"requests":94}');
    reserveBusinessModelRequest(path, 97);
    for (let i = 0; i < 3; i++) reserveBusinessModelRequest(path, 98);
    expect(() => reserveBusinessModelRequest(path, 98)).toThrow('本组');
    expect(JSON.parse(readFileSync(path, 'utf8')).requests).toBe(98);
  });

  test('uses persisted state and fails closed for an invalid counter', () => {
    const path = join(directory, 'counter.json');
    writeFileSync(path, '{"requests":99}');
    reserveBusinessModelRequest(path);
    expect(() => reserveBusinessModelRequest(path)).toThrow('100次模型请求上限');
    writeFileSync(path, '{"requests":-1}');
    expect(() => reserveBusinessModelRequest(path)).toThrow('调用计数无效');
    expect(JSON.parse(readFileSync(path, 'utf8')).requests).toBe(-1);
  });
});
