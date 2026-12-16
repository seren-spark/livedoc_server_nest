import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { AgentCitation } from './document-agent.types.js';
import type { DocumentRecord } from '../documents/document.types.js';
import { contentHash } from './research-writing.js';
import { locateReportGap, textBlocks, type ReportGap } from './research-report-revision.js';
import type { ResearchBrief, ResearchReview } from './research-writing.js';

export interface ReportTarget {
  gap: ReportGap;
  sources: { id: string; version: number }[];
  original: string;
  manualOnly: boolean;
  blockHash?: string;
}

function targetFor(
  gap: ReportGap,
  original: string,
  refs: AgentCitation[],
  reportId: string,
  ambiguous = false,
): ReportTarget | undefined {
  const versions = new Map<string, number>();
  let manualOnly = ambiguous;
  for (const ref of refs) {
    if (ref.kind !== 'document' || !ref.doc_id || !ref.version || ref.doc_id === reportId) manualOnly = true;
    else versions.set(ref.doc_id, ref.version);
  }
  if (!versions.size) return;
  return {
    gap,
    original,
    sources: Array.from(versions, ([id, version]) => ({ id, version })),
    manualOnly: manualOnly || versions.size > 3,
  };
}

export function originalTargets(
  reportId: string,
  markdown: string,
  brief: ResearchBrief,
  coverage: ResearchReview,
  citations: AgentCitation[],
) {
  const targets: ReportTarget[] = [];
  for (const block of textBlocks(markdown)) {
    const items = coverage.items.filter((item) =>
      item.locations.some((loc) => loc.field === 'markdown' && loc.start < block.end && loc.end > block.start),
    );
    const item = items.find((value) => value.status === 'covered');
    if (!item) continue;
    const question = brief.questions.find((q) => q.id === item.question_id);
    if (!question) continue;
    const refs = citations.filter((c) => block.text.includes(`[${c.id}]`));
    const section = brief.sections.find((s) => question.section_ids.includes(s.id) && s.title === block.heading);
    let anchor = block.text,
      original = block.text;
    for (const [index, c] of citations.entries()) {
      anchor = anchor.replaceAll(`[${c.id}]`, `[${index + 1}]`);
      original = original.replaceAll(`[${c.id}]`, '');
    }
    const gap: ReportGap = {
      id: question.id,
      question: question.text,
      sectionId: section?.id ?? question.section_ids[0] ?? question.id,
      section: block.heading || section?.title || question.text,
      heading: block.heading,
      anchor,
      reason: item.reason,
    };
    const target = targetFor(gap, original.trim(), refs, reportId, items.length !== 1);
    if (target) targets.push(target);
  }
  return targets;
}

export function adoptedTarget(
  reportId: string,
  revision: { gap: ReportGap; answer: string; citations: AgentCitation[] },
) {
  const anchor = [revision.answer, ...revision.citations.map((_, i) => `来源 ${i + 1}`)]
    .join(' ')
    .replace(/\s+/gu, ' ');
  return targetFor({ ...revision.gap, anchor }, revision.answer, revision.citations, reportId);
}

// The visible text alone cannot detect a manually edited link or mark.
// Normalize object key order because MySQL JSON reorders keys on storage.
export function paragraphHash(
  document: Pick<DocumentRecord, 'content' | 'editor_content'>,
  block: NonNullable<ReturnType<typeof locateReportGap>>,
) {
  let node = document.editor_content as unknown as { content?: unknown[] };
  for (const index of block.path) node = node.content![index] as typeof node;
  const canonical = JSON.stringify(node, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
  return contentHash([document.content.slice(block.start, block.end), canonical]);
}

// Keep the last accepted versions in the target. The reverse index records the
// last inspected versions, which may include changes the user never accepted.
export async function trackParagraph(
  manager: EntityManager,
  document: DocumentRecord,
  target: ReportTarget,
  previousId?: string,
) {
  const reportId = document.doc_id,
    version = document.document_version;
  const block = locateReportGap(document, target.gap);
  if (block) target.blockHash = paragraphHash(document, block);
  if (previousId)
    await manager.query('DELETE FROM research_report_targets WHERE doc_id=? AND target_id=?', [reportId, previousId]);
  const id = randomUUID();
  await manager.query(
    'INSERT INTO research_report_targets(target_id,doc_id,payload,report_version,next_check) VALUES(?,?,?,?,UTC_TIMESTAMP(6))',
    [id, reportId, JSON.stringify(target), version],
  );
  for (const source of target.sources)
    await manager.query('INSERT INTO research_report_sources(target_id,source_id,checked_version) VALUES(?,?,?)', [
      id,
      source.id,
      source.version,
    ]);
}

export const parsePayload = <T>(value: T | string): T => (typeof value === 'string' ? (JSON.parse(value) as T) : value);
