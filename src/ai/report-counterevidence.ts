import { tokenizeKeyword } from '../retrieval/text-utils.js';
import { contentHash } from './research-writing.js';
import type { TrackedClaim } from './research-report-tracking.js';

const limitation = /禁止|不得|不再|不支持|不允许|不能|无法|例外|除外|除非|仅限|只允许|废止|失效|取消|改为|调整为|变更为|缩短|延长|上限|下限|至少|最多|不超过|必须|仅适用|\b(?:not|never|except|deprecated|only|prohibited|instead)\b/iu;
const stop = new Set(['可以','支持','系统','允许','需要','使用','进行','已经','所有','以及','如果','目前','对于','其中','相关','提供','the','and','for','can','with','from','that','this']);
const terms = (text: string) => new Set(tokenizeKeyword(text).filter(t =>
  t.length > 1 && !stop.has(t) && !limitation.test(t) && !/^\d+$/u.test(t)));

export interface CounterHit {
  start: number;
  end: number;
  hash: string;
  score: number;
}

// Postings are local to one authorized report. A lexical match is a reason to review, never a verdict.
export function reverseMatch(claims: TrackedClaim[], content: string) {
  const postings = new Map<string, TrackedClaim[]>();
  const results = new Map<TrackedClaim, CounterHit[]>();
  for (const claim of claims) {
    for (const key of terms(claim.text)) {
      const bucket = postings.get(key) ?? [];
      bucket.push(claim);
      postings.set(key, bucket);
    }
  }
  if (!postings.size) return results;
  for (const match of content.matchAll(/[^\r\n。！？；]{1,600}[。！？；]?/gu)) {
    const text = match[0];
    if (!limitation.test(text) && !/\d/u.test(text)) continue;
    const scores = new Map<TrackedClaim, number>();
    for (const key of terms(text)) {
      for (const claim of postings.get(key) ?? [])
        scores.set(claim, (scores.get(claim) ?? 0) + 1);
    }
    for (const [claim, score] of scores) {
      const restriction = limitation.test(text);
      if (score < (restriction ? 1 : 2) || claim.text.includes(text.trim())) continue;
      if (!restriction) {
        const old = new Set(claim.text.match(/\d+(?:\.\d+)?/gu) ?? []);
        if (![...text.matchAll(/\d+(?:\.\d+)?/gu)].some(n => !old.has(n[0]))) continue;
      }
      const hits = results.get(claim) ?? [];
      hits.push({ start: match.index!, end: match.index! + text.length,
        hash: contentHash(text.trim()), score: score + Number(restriction) * 2 });
      hits.sort((a, b) => b.score - a.score || a.start - b.start);
      results.set(claim, hits.slice(0, 8));
    }
  }
  return results;
}
