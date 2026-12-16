import { parseMarkdown, type MarkdownNode } from '../retrieval/markdown-structure.js';
import type { DocumentRecord } from '../documents/document.types.js';
import type { AgentCitation } from './document-agent.types.js';
import type { ResearchBrief, ResearchReview } from './research-writing.js';

export interface ReportGap {
  id: string;
  question: string;
  section: string;
  sectionId: string;
  reason: string;
  anchor?: string;
  heading?: string;
}

interface EditorNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: EditorNode[];
  text?: string;
}

function nodeText(node: MarkdownNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join('');
}

function normalized(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function textBlocks(markdown: string) {
  const blocks: { start: number; end: number; text: string; heading: string }[] = [];
  let heading = '';
  function visit(node: MarkdownNode, nested: boolean) {
    if (node.type === 'heading') {
      heading = normalized(nodeText(node));
      return;
    }
    if (node.type === 'paragraph' || node.type === 'tableCell') {
      const start = (node.type === 'tableCell' ? node.children?.[0] : node)?.position?.start.offset;
      const end = (node.type === 'tableCell' ? node.children?.at(-1) : node)?.position?.end.offset;
      if (start !== undefined && end !== undefined && (!nested || !markdown.slice(start, end).includes('\n'))) {
        const text = normalized(nodeText(node));
        if (text) blocks.push({ start, end, text, heading });
      }
      return;
    }
    for (const child of node.children ?? []) visit(child, node.type !== 'root');
  }
  visit(parseMarkdown(markdown), false);
  return blocks;
}

export function reportGaps(markdown: string, brief: ResearchBrief, coverage: ResearchReview, citations: AgentCitation[]): ReportGap[] {
  const blocks = textBlocks(markdown);
  const hits = (start: number, end: number, item: ResearchReview['items'][number]) =>
    item.locations.some(location => location.field === 'markdown' && location.start < end && location.end > start);
  return coverage.items.filter(item => item.status !== 'covered' && item.gap_declared).flatMap(item => {
    const question = brief.questions.find(value => value.id === item.question_id);
    if (!question) return [];
    const candidates = blocks.filter(({ start, end }) => hits(start, end, item) &&
      !coverage.items.some(other => other !== item && hits(start, end, other)));
    const block = candidates.length === 1 ? candidates[0] : undefined;
    const section = brief.sections.find(value => question.section_ids.includes(value.id) && value.title === block?.heading)
      ?? brief.sections.find(value => question.section_ids.includes(value.id));
    let anchor = block?.text;
    citations.forEach((citation, index) => { anchor = anchor?.replaceAll(`[${citation.id}]`, `[${index + 1}]`); });
    return [{ id: question.id, question: question.text, sectionId: section?.id ?? question.id,
      section: block?.heading || section?.title || question.text, reason: item.reason, anchor, heading: block?.heading }];
  });
}

export function locateReportGap(document: Pick<DocumentRecord, 'content' | 'editor_content'>, gap: ReportGap) {
  if (!gap.anchor || !document.editor_content) return;
  const candidates = textBlocks(document.content).filter(block => block.text === gap.anchor);
  if (candidates.length !== 1 || (gap.heading !== undefined && candidates[0]!.heading !== gap.heading)) return;
  const editor = document.editor_content as unknown as EditorNode;
  const matches: number[][] = [];
  function text(node: EditorNode): string {
    return node.text ?? (node.content ?? []).map(text).join('');
  }
  function find(node: EditorNode, path: number[]) {
    if (node.type === 'paragraph' && normalized(text(node)) === gap.anchor) matches.push(path);
    for (const [index, child] of (node.content ?? []).entries()) find(child, [...path, index]);
  }
  find(editor, []);
  if (matches.length !== 1) return;
  return { ...candidates[0]!, path: matches[0]! };
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}\[\]()<>#+.!|~=$-]/gu, '\\$&').replace(/&(?!\s)/gu, '&amp;');
}

export function applyReportGap(document: Pick<DocumentRecord, 'content' | 'editor_content'>, target: NonNullable<ReturnType<typeof locateReportGap>>,
  answer: string, citations: AgentCitation[]) {
  const editor = structuredClone(document.editor_content) as unknown as EditorNode;
  let paragraph = editor;
  for (const index of target.path) paragraph = paragraph.content![index]!;
  const content: Array<EditorNode & { marks?: Array<{ type: string; attrs: { href: string } }> }> = [{ type: 'text', text: answer }];
  const links = citations.map((citation, index) => {
    const label = `来源 ${index + 1}`;
    const href = `/editor/draft?mode=knowledge&docId=${encodeURIComponent(citation.doc_id!)}`;
    content.push({ type: 'text', text: ' ' }, { type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] });
    return ` [${label}](${href})`;
  });
  paragraph.content = content;
  const previous = document.content.slice(target.start, target.end);
  const trailingSpace = previous.match(/[ \t]+$/u)?.[0] ?? '';
  return {
    content: document.content.slice(0, target.start) + escapeMarkdown(answer) + links.join('') + trailingSpace +
      document.content.slice(target.end),
    editor_content: editor as unknown as Record<string, unknown>,
  };
}
