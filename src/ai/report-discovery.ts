import type { EntityManager } from 'typeorm';
import { reverseMatch } from './report-counterevidence.js';
import { parsePayload, type ReportTarget } from './research-report-tracking.js';

// The cursor belongs to each paragraph so a pending preview cannot lose later updates.
// Process one document against one report per transaction, without calling the model.
const position = "CONCAT(DATE_FORMAT(k.updated_at,'%Y%m%d%H%i%s%f'),HEX(k.doc_id))";
const candidates = `FROM research_reports r
  JOIN knowledge_documents d ON d.doc_id=r.doc_id
  JOIN research_report_targets t ON t.doc_id=r.doc_id
  JOIN knowledge_documents k ON k.space_id=d.space_id AND k.owner_id=d.owner_id
  WHERE d.deleted_at IS NULL AND d.visibility='private'
    AND JSON_EXTRACT(r.payload,'$.discovery') IS NOT NULL
    AND t.state='current' AND t.lease_id IS NULL AND JSON_LENGTH(t.payload,'$.claims')>0
    AND JSON_EXTRACT(t.payload,'$.probe') IS NULL
    AND k.deleted_at IS NULL AND k.visibility='private' AND LEFT(k.doc_id,6)<>'ghsrc_'
    AND NOT EXISTS (SELECT 1 FROM research_reports other WHERE other.doc_id=k.doc_id)
    AND NOT EXISTS (SELECT 1 FROM article_drafts a WHERE a.article_id=k.doc_id)
    AND NOT EXISTS (SELECT 1 FROM research_report_sources s WHERE s.target_id=t.target_id AND s.source_id=k.doc_id)
    AND NOT EXISTS (SELECT 1 FROM research_report_sources prior LEFT JOIN knowledge_documents ref
      ON ref.doc_id=prior.source_id AND ref.deleted_at IS NULL
      WHERE prior.target_id=t.target_id AND prior.checked_version<>COALESCE(ref.document_version,0))
    AND CAST(${position} AS BINARY) > CAST(GREATEST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discovery')),
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.payload,'$.scan_cursor')),'')) AS BINARY)`;

export async function discoverCounterevidence(manager: EntityManager) {
  const [pair] = await manager.query(`SELECT r.doc_id,k.doc_id AS source_id ${candidates}
    ORDER BY k.updated_at,HEX(k.doc_id),r.doc_id LIMIT 1`);
  if (!pair) return false;
  const rows: { target_id: string; payload: ReportTarget | string; cursor_value: string }[] =
    await manager.query(`SELECT t.target_id,t.payload,${position} AS cursor_value ${candidates}
      AND r.doc_id=? AND k.doc_id=? ORDER BY t.target_id LIMIT 64 FOR UPDATE SKIP LOCKED`,
    [pair.doc_id, pair.source_id]);
  if (!rows.length) return false;
  const [source] = await manager.query('SELECT content FROM knowledge_documents WHERE doc_id=? FOR UPDATE', [pair.source_id]);
  const targets = rows.map(row => parsePayload<ReportTarget>(row.payload));
  const hits = reverseMatch(targets.flatMap(t => t.claims ?? []), source.content);
  for (const [i, row] of rows.entries()) {
    const target = targets[i]!;
    target.scan_cursor = row.cursor_value;
    if (target.claims?.some(claim => hits.has(claim))) {
      target.probe = pair.source_id;
      await manager.query('INSERT INTO research_report_sources(target_id,source_id,checked_version) VALUES(?,?,0)',
        [row.target_id, pair.source_id]);
    }
    await manager.query('UPDATE research_report_targets SET payload=? WHERE target_id=?',
      [JSON.stringify(target), row.target_id]);
  }
  return true;
}
