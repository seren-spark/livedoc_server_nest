import { parseMarkdown, walkMarkdown } from '../retrieval/markdown-structure.js';
import type { ResearchReview } from './research-writing.js';
import type { WorkerOutput } from './agent-runtime.types.js';

export function comparisonAxes(inputs: Record<string, string>) {
  const list = (text = '') => [...new Set(text.split(/[，,、；;\r\n]+/u).map(x => x.trim()).filter(Boolean))];
  return { options: list(inputs.options), dimensions: list(inputs.dimensions) };
}

export type ComparisonCell = { option: string; dimension: string; evidence: string[];
  state: 'cited' | 'missing' | 'uncited' | 'conflict' | 'insufficient' };

const label = (x: string) => x.trim().replace(/^(?:\*\*|__)(.+)(?:\*\*|__)$/u, '$1').replace(/\s+/gu, '').toLowerCase();
function tables(text: string) {
  const result: string[][][] = [];
  walkMarkdown(parseMarkdown(text), node => {
    if (node.type !== 'table') return;
    const grid = (node.children ?? []).map(row => (row.children ?? []).map(cell => {
      const start = cell.children?.[0]?.position?.start.offset;
      const end = cell.children?.at(-1)?.position?.end.offset;
      return start === undefined || end === undefined ? '' : text.slice(start, end).trim();
    }));
    if (grid.length > 1) result.push(grid);
  });
  return result;
}

// Structural checks only. The independent verifier still judges factual support.
export function checkComparison(inputs: Record<string, string>, candidate: WorkerOutput, review: ResearchReview) {
  const result = candidate.result;
  if (result.kind !== 'document' && result.kind !== 'answer') return review;
  const { options, dimensions } = comparisonAxes(inputs);
  const grid = tables(result.kind === 'document' ? result.markdown : result.answer);
  const ids = new Set(result.citation_ids);
  const summaries = new Set(candidate.citations.filter(c => c.evidence_kind === 'search_summary' ||
    c.evidence_kind === 'tool_output' || (c.kind === 'web' && c.evidence_kind !== 'source')).map(c => c.id));
  const sources = new Map(candidate.citations.map(c => [c.id, c.doc_id ?? c.url ?? c.import_id ?? c.reference_id ?? c.id]));
  const observed = new Set(candidate.evidence.filter(([id, text]) => text.trim() && !summaries.has(id)).map(([id]) => id));
  const cells: ComparisonCell[] = [];
  for (const dimension of dimensions) for (const option of options) {
    const matches: string[] = [];
    for (const [heading, ...rows] of grid) {
      for (const [column, key] of [[option, dimension], [dimension, option]] as const) {
        for (const [index, title] of heading!.entries()) {
          if (!index || label(title) !== label(column)) continue;
          for (const row of rows) if (label(row[0] ?? '') === label(key)) matches.push(row[index] ?? '');
        }
      }
    }
    const value = matches.length === 1 ? matches[0]! : '';
    const evidence = [...new Set([...value.matchAll(/\[([^\]\n]+)\]/gu)].map(m => m[1]!)
      .filter(id => ids.has(id) && observed.has(id) && sources.has(id)))];
    const plain = value.replace(/\[[^\]]+\]/gu, '').replace(/[*_~\s]/gu, '');
    const conflict = /冲突|分歧|口径不一/u.test(plain);
    const state = !plain ? 'missing' : /^(资料不足|未提供|数据缺失|暂无资料|证据不足)[。.]?$/u.test(plain)
      ? 'insufficient' : new Set(evidence.map(id => sources.get(id))).size < (conflict ? 2 : 1) ? 'uncited' : conflict ? 'conflict' : 'cited';
    cells.push({ option, dimension, state, evidence });
  }
  const partial = cells.some(cell => cell.state !== 'cited');
  const checked = { ...review, comparison: cells, completeness: partial ? 'partial' as const : review.completeness };
  return enforceComparison(checked);
}

// A targeted search/clarification takes precedence. Recheck the matrix if that
// search is later denied by the user's instruction, budget or stalled evidence.
export function enforceComparison(review: ResearchReview): ResearchReview {
  const missing = review.comparison?.filter(cell => cell.state === 'missing' || cell.state === 'uncited');
  if (!missing?.length || ['research', 'clarify'].includes(review.recovery.action)) return review;
  const instruction = '修订对照表。按原名列全方案与维度，各格使用已有原文 [citation_id]，冲突列出双方依据，缺资料只写“资料不足”。待修复：' +
    missing.map(c => c.option + ' / ' + c.dimension).join('；').slice(0, 3600);
  return { ...review, deliverable: false, recovery: { action: 'repair',
    instruction: [instruction, review.recovery.instruction].filter(Boolean).join('\n').slice(0, 8000) } };
}
