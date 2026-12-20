import { parseMarkdown, walkMarkdown } from '../retrieval/markdown-structure.js';
import type { ResearchReview } from './research-writing.js';
import type { WorkerOutput } from './agent-runtime.types.js';

export function comparisonAxes(inputs: Record<string, string>) {
  const list = (text = '') => [...new Set(text.split(/[，,、；;\r\n]+/u).map(x => x.trim()).filter(Boolean))];
  const options = list(inputs.options);
  const dimensions = list(inputs.dimensions);
  const ambiguous = [options, dimensions].some(axis =>
    new Set(axis.map(label)).size !== axis.length || axis.some(item => !label(item)));
  return { options, dimensions, ambiguous };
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

export function resolveCellState(text: string, sourceCount: number): ComparisonCell['state'] {
  if (!text) return 'missing';
  if (/^(资料不足|未提供|数据缺失|暂无资料|证据不足)[。.]?$/u.test(text)) return 'insufficient';
  const affirmative = text.replace(/(?:无|不存在|未发现|没有|已消除|未见|不再有)(?:任何|明显)?(?:冲突|分歧|口径不一致?)/gu, '');
  const conflict = /冲突|分歧|口径不一/u.test(affirmative);
  if (sourceCount < (conflict ? 2 : 1)) return 'uncited';
  return conflict ? 'conflict' : 'cited';
}

// Structural checks only. The independent verifier still judges factual support.
export function checkComparison(inputs: Record<string, string>, candidate: WorkerOutput, review: ResearchReview) {
  const result = candidate.result;
  if (result.kind !== 'document' && result.kind !== 'answer') return review;
  const { options, dimensions, ambiguous } = comparisonAxes(inputs);
  if (ambiguous) return { ...review, deliverable: false, completeness: 'partial' as const, recovery: {
    action: 'clarify' as const, instruction: '请区分方案和维度名称', question: '请提供去除空格及大小写差异后仍可区分的名称。',
  } };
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
    const state = resolveCellState(plain, new Set(evidence.map(id => sources.get(id))).size);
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
