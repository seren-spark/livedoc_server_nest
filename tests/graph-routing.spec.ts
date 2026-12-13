import { describe, expect, test } from '@jest/globals';
import {
  afterPreparation,
  afterPlanning,
  afterConstraints,
  afterBatch,
  afterRecovery,
} from '../src/ai/graph/graph-routing.js';

const plan = { goal: '总结资料', outline: [], constraints: [], steps: [] };
const pending = { plan, needsApproval: true, approved: false, needsPlan: true };

describe('graph routing without a model or checkpoint store', () => {
  test('preparation distinguishes direct composition, planning and approval', () => {
    expect(afterPreparation({ ...pending, plan: null, needsPlan: false }, false)).toBe('compose');
    expect(afterPreparation({ ...pending, plan: null }, true)).toBe('make_plan');
    expect(afterPreparation(pending, true)).toBe('review_plan');
    expect(afterPreparation({ ...pending, approved: true }, true)).toBe('research_brief');
    expect(afterPreparation({ ...pending, approved: true }, false)).toBe('decide_next');
  });
  test('a newly generated research plan goes through the brief before review', () => {
    expect(afterPlanning(pending, true)).toBe('research_brief');
    expect(afterPlanning(pending, false)).toBe('review_plan');
    expect(afterPlanning({ ...pending, approved: true }, false)).toBe('decide_next');
  });
  test('explicit continuation takes priority over old questions on resume', () => {
    expect(afterConstraints({ constraintNext: 'make_plan', questions: { a: true } }, true)).toBe('make_plan');
    expect(afterConstraints({ constraintNext: 'decide_next' }, true)).toBe('research_brief');
    expect(afterConstraints({ constraintNext: 'decide_next' }, false)).toBe('decide_next');
  });
  test('older checkpoints without constraintNext still have a continuation', () => {
    expect(afterConstraints({ ...pending, questions: { a: true } }, true)).toBe('clarify');
    expect(afterConstraints(pending, true)).toBe('make_plan');
    expect(afterConstraints({ plan, questions: { a: null } }, true)).toBe('research_brief');
    expect(afterConstraints({}, false)).toBe('compose');
  });
  test('a pending question preempts a completed recovery search', () => {
    const supplement = { step_id: 'extra' };
    const outputs = { extra: 'artifact' };
    expect(afterBatch({ questions: { a: { question: '哪一年？', choices: [] } }, outputs }, supplement)).toBe(
      'clarify',
    );
    expect(afterBatch({ questions: { a: null }, outputs }, supplement)).toBe('compose');
    expect(afterBatch({ questions: {}, outputs: {} }, supplement)).toBe('decide_next');
    expect(afterBatch({ questions: {}, outputs })).toBe('decide_next');
  });
  test('repair never skips verification and reruns respect the plan', () => {
    for (const action of ['repair', 'none'] as const) {
      expect(afterRecovery(action, true, true)).toBe('review_candidate');
      expect(afterRecovery(action, false, false)).toBe('verify_evidence');
    }
    expect(afterRecovery('rerun', true, true)).toBe('decide_next');
    expect(afterRecovery('research', true, false)).toBe('compose');
  });
});
