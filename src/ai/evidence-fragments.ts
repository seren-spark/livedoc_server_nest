import type { AgentCitation } from './document-agent.types.js';
import { contentHash } from './research-writing.js';

export type SourceDocument = { doc_id: string; document_version: number; content: string; title: string };
export type EvidenceFragment = {
  doc_id: string; version: number; start: number; end: number; hash: string;
  context: string; relative: number; citation: string;
};

// The containing paragraphs and heading path protect against a new qualifier around an unchanged quote.
function blocks(doc: SourceDocument) {
  const path: string[] = [];
  const result: { start: number; end: number; heading: string }[] = [];
  for (const match of doc.content.matchAll(/[^\r\n][\s\S]*?(?=\r?\n[ \t]*\r?\n|$)/gu)) {
    const text = match[0];
    for (const h of text.matchAll(/^(#{1,6})[ \t]+(.+)$/gmu)) {
      path.length = h[1]!.length - 1;
      path.push(h[2]!);
    }
    result.push({ start: match.index!, end: match.index! + text.length, heading: JSON.stringify(path) });
  }
  return result;
}

export function fragmentIndex(doc: SourceDocument) {
  let parsed: ReturnType<typeof blocks> | undefined;
  const ranges = () => parsed ??= blocks(doc);
  const locations = new Map<string, EvidenceFragment | undefined>();
  const context = (first: number, end: number) => {
    const paragraphs = ranges();
    const block = paragraphs[first]!;
    let last = first;
    while (last < paragraphs.length && paragraphs[last]!.end < end) last++;
    if (last === paragraphs.length) return;
    return contentHash([doc.title, block.heading, doc.content.slice(block.start, paragraphs[last]!.end)]);
  };
  function locate(ref: EvidenceFragment) {
    if (ref.doc_id !== doc.doc_id) return;
    const key = JSON.stringify([ref.hash, ref.context, ref.relative, ref.end - ref.start, ref.citation]);
    if (locations.has(key)) return locations.get(key);
    let found: EvidenceFragment | undefined;
    for (const [i, block] of ranges().entries()) {
      const start = block.start + ref.relative, end = start + ref.end - ref.start;
      if (start >= block.end || end > doc.content.length ||
        contentHash(doc.content.slice(start, end)) !== ref.hash || context(i, end) !== ref.context) continue;
      if (found) { found = undefined; break; }
      found = { ...ref, start, end, version: doc.document_version };
    }
    locations.set(key, found);
    return found;
  }
  function bind(c: AgentCitation, claim?: string) {
    if (c.kind !== 'document' || c.doc_id !== doc.doc_id || c.version !== doc.document_version) return;
    const body = c.source_content ?? c.snippet;
    if (!body?.trim() || (!c.source_content && c.end_offset! - c.start_offset! !== body.length)) return;
    // Narrow a large citation only for a verbatim, unique statement from the verified candidate.
    const text = claim && claim.length >= 6 && body.includes(claim) ? claim : body;
    if (text.length > 16000) return;
    const start = doc.content.indexOf(text);
    if (start < 0 || doc.content.indexOf(text, start + 1) >= 0) return;
    const end = start + text.length;
    const i = ranges().findIndex(b => start >= b.start && start < b.end);
    if (i < 0) return;
    const digest = context(i, end);
    if (!digest) return;
    return { doc_id: doc.doc_id, version: doc.document_version, start, end, hash: contentHash(text),
      context: digest, relative: start - ranges()[i]!.start, citation: c.id };
  }
  return { bind, locate, content: doc.content };
}
export type FragmentIndexes = Map<string, ReturnType<typeof fragmentIndex>>;
export function indexSources(docs: SourceDocument[]): FragmentIndexes {
  return new Map(docs.map(doc => [doc.doc_id, fragmentIndex(doc)]));
}
