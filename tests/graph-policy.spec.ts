import { describe, expect, test } from '@jest/globals';
import { graphFingerprint, RESEARCH_POLICY, RESEARCH_RECOVERY_POLICY, RESEARCH_RECOVERY_WEB_POLICY, RESEARCH_WEB_POLICY,
  RESEARCH_FORMAT_POLICY, RESEARCH_RECOVERY_FORMAT_POLICY, supportedPolicy, V2_POLICY,
  RESEARCH_INCREMENTAL_POLICY, RESEARCH_RECOVERY_INCREMENTAL_POLICY } from '../src/ai/graph/graph-policy.js';

test('new research runs pin execution settings and retain serial policy fingerprints', () => {
  for (const [before, after] of [[RESEARCH_FORMAT_POLICY, RESEARCH_INCREMENTAL_POLICY],
    [RESEARCH_RECOVERY_FORMAT_POLICY, RESEARCH_RECOVERY_INCREMENTAL_POLICY]] as const) {
    expect(supportedPolicy(before)).toBe(true);
    expect(supportedPolicy(JSON.parse(JSON.stringify(after)))).toBe(true);
    expect(supportedPolicy({ ...after, execution: { ...after.execution, chapters: 6 } })).toBe(false);
    expect(graphFingerprint('base', 'v2', before)).not.toBe(graphFingerprint('base', 'v2', after));
  }
});

describe('persisted graph policy compatibility', () => {
  test('v1 retains its existing base fingerprint', () => {
    expect(graphFingerprint('original', 'v1', undefined)).toBe('original');
  });

  test('v2 binds the saved policy and underlying configuration independently', () => {
    const fingerprint = graphFingerprint('original', 'v2', V2_POLICY);
    expect(graphFingerprint('original', 'v2', { ...V2_POLICY })).toBe(fingerprint);
    expect(graphFingerprint('changed', 'v2', V2_POLICY)).not.toBe(fingerprint);
    expect(graphFingerprint('original', 'v2', { ...V2_POLICY, correction_limit: 2 })).not.toBe(fingerprint);
  });

  test('both saved research strategies are resumable and the new fingerprint canonicalizes key order', () => {
    const reordered = Object.fromEntries(Object.entries(RESEARCH_RECOVERY_POLICY).reverse());
    expect(supportedPolicy(RESEARCH_POLICY)).toBe(true);
    expect(supportedPolicy(reordered)).toBe(true);
    expect(supportedPolicy({ ...reordered, supplement_limit: 3 })).toBe(false);
    const updated = graphFingerprint('original', 'v2', RESEARCH_RECOVERY_POLICY);
    expect(graphFingerprint('original', 'v2', reordered)).toBe(updated);
    expect(graphFingerprint('original', 'v2', RESEARCH_POLICY)).not.toBe(updated);
  });

  test('versions web navigation independently and still accepts the saved original policies', () => {
    for (const [before, after] of [[RESEARCH_POLICY, RESEARCH_WEB_POLICY], [RESEARCH_RECOVERY_POLICY, RESEARCH_RECOVERY_WEB_POLICY]]) {
      expect(supportedPolicy(before)).toBe(true);
      expect(supportedPolicy(after)).toBe(true);
      expect(supportedPolicy({ ...after, web_summary_version: 'unknown' })).toBe(false);
      expect(graphFingerprint('original', 'v2', before)).not.toBe(graphFingerprint('original', 'v2', after));
      expect(after?.version).toBe(before?.version);
    }
  });

  test('keeps saved web policies and independently versions report formatting on new runs', () => {
    for (const [oldPolicy, newPolicy] of [[RESEARCH_WEB_POLICY, RESEARCH_FORMAT_POLICY], [RESEARCH_RECOVERY_WEB_POLICY, RESEARCH_RECOVERY_FORMAT_POLICY]]) {
      expect(supportedPolicy(oldPolicy)).toBe(true);
      expect(supportedPolicy(newPolicy)).toBe(true);
      expect(supportedPolicy({ ...newPolicy, report_format_version: 'unknown' })).toBe(false);
      expect(graphFingerprint('original', 'v2', oldPolicy)).not.toBe(graphFingerprint('original', 'v2', newPolicy));
    }
  });
});
