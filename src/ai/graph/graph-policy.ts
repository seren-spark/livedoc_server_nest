import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RESEARCH_EXECUTION } from '../research-execution.js';
import { QUESTION_BUDGET_VERSION } from '../research-budget.js';
import { RESEARCH_REPORT_FORMAT_VERSION, RESEARCH_WEB_SUMMARY_VERSION } from '../research-prompts.js';

export const V2_POLICY = Object.freeze({
  version: 'agent-v2-policy-1',
  verification: true,
  correction_limit: 1,
  skills: true,
  preferences: true,
  context: true,
});

export const RESEARCH_POLICY = Object.freeze({ ...V2_POLICY, version: 'agent-v2-research-1',
  research_writing: true, search_limit: 3, research_turn_limit: 8, prompt_version: 'research-writing-1' });

export const RESEARCH_RECOVERY_POLICY = Object.freeze({ ...RESEARCH_POLICY, version: 'agent-v2-research-2',
  correction_limit: 2, supplement_limit: 2, prompt_version: 'research-writing-2' });

export const RESEARCH_WEB_POLICY = Object.freeze({ ...RESEARCH_POLICY, web_summary_version: RESEARCH_WEB_SUMMARY_VERSION });
export const RESEARCH_RECOVERY_WEB_POLICY = Object.freeze({ ...RESEARCH_RECOVERY_POLICY, web_summary_version: RESEARCH_WEB_SUMMARY_VERSION });
export const RESEARCH_FORMAT_POLICY = Object.freeze({ ...RESEARCH_WEB_POLICY, report_format_version: RESEARCH_REPORT_FORMAT_VERSION });
export const RESEARCH_RECOVERY_FORMAT_POLICY = Object.freeze({ ...RESEARCH_RECOVERY_WEB_POLICY, report_format_version: RESEARCH_REPORT_FORMAT_VERSION });
export const RESEARCH_INCREMENTAL_POLICY = Object.freeze({ ...RESEARCH_FORMAT_POLICY, execution: RESEARCH_EXECUTION });
export const RESEARCH_RECOVERY_INCREMENTAL_POLICY = Object.freeze({ ...RESEARCH_RECOVERY_FORMAT_POLICY, execution: RESEARCH_EXECUTION });
export const RESEARCH_ADAPTIVE_POLICY = Object.freeze({ ...RESEARCH_INCREMENTAL_POLICY, budget_version: QUESTION_BUDGET_VERSION });
export const RESEARCH_RECOVERY_ADAPTIVE_POLICY = Object.freeze({ ...RESEARCH_RECOVERY_INCREMENTAL_POLICY, budget_version: QUESTION_BUDGET_VERSION });

const policies = [V2_POLICY, RESEARCH_POLICY, RESEARCH_RECOVERY_POLICY, RESEARCH_WEB_POLICY, RESEARCH_RECOVERY_WEB_POLICY,
  RESEARCH_FORMAT_POLICY, RESEARCH_RECOVERY_FORMAT_POLICY, RESEARCH_INCREMENTAL_POLICY, RESEARCH_RECOVERY_INCREMENTAL_POLICY,
  RESEARCH_ADAPTIVE_POLICY, RESEARCH_RECOVERY_ADAPTIVE_POLICY];

export function supportedPolicy(policy: any): boolean {
  return policies.some(candidate => isDeepStrictEqual(candidate, policy));
}

export function graphFingerprint(base: string, version: string, policy: unknown): string {
  if (version === 'v1') return base;
  const canonical = policies.find(candidate => isDeepStrictEqual(candidate, policy)) ?? policy;
  return createHash('sha256').update(JSON.stringify({ base, version, policy: canonical })).digest('hex').slice(0, 16);
}
