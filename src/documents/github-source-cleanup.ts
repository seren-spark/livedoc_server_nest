import type { EntityManager } from 'typeorm';
import type { DatabaseService } from '../database/database.service.js';
import type { VectorStoreService } from '../retrieval/vector-store.service.js';

// Schedule physical cleanup in the transaction that hides the source. The outbox
// contains only identifiers, so a vector-store outage cannot retain readable text.
export async function retireGithubFiles(manager: EntityManager, sourceId: string, present: string[]) {
  const missing = present.length ? `AND f.doc_id NOT IN (${present.map(() => '?').join(',')})` : '';
  await manager.query(
    `INSERT INTO github_source_cleanup(doc_id,through_version,next_attempt)
     SELECT f.doc_id,d.document_version,UTC_TIMESTAMP(6)
     FROM github_source_files f JOIN knowledge_documents d ON d.doc_id=f.doc_id
     WHERE f.source_id=? AND (f.active=TRUE OR d.content<>'') ${missing}
     ON DUPLICATE KEY UPDATE through_version=GREATEST(through_version,VALUES(through_version)),
       attempts=0,next_attempt=UTC_TIMESTAMP(6)`, [sourceId, ...present],
  );
  await redactGithubJobs(manager, sourceId);
}

export async function redactGithubJobs(manager: EntityManager, sourceId?: string) {
  await manager.query(
    `UPDATE index_jobs j JOIN github_source_cleanup c ON j.doc_id=c.doc_id
     JOIN github_source_files f ON f.doc_id=j.doc_id
     SET j.request_payload=JSON_SET(j.request_payload,'$.content',''),j.error=NULL,
         j.dedupe_key=NULL,j.worker_id=NULL,j.lease_expires_at=NULL,
         j.status=IF(j.status IN ('queued','running','retry_wait'),'superseded',j.status)
     WHERE j.document_version<=c.through_version ${sourceId ? 'AND f.source_id=?' : ''}`,
    sourceId ? [sourceId] : [],
  );
}

export async function drainGithubCleanup(db: DatabaseService, vectors: VectorStoreService, warn: () => void) {
  const rows = await db.query<{ doc_id: string; through_version: number }>(
    'SELECT doc_id,through_version FROM github_source_cleanup WHERE next_attempt<=UTC_TIMESTAMP(6) ORDER BY next_attempt LIMIT 32',
  );
  for (const row of rows) {
    const key = [row.doc_id, row.through_version];
    try {
      await vectors.deleteThroughVersion(row.doc_id, row.through_version);
      await db.query('DELETE FROM github_source_cleanup WHERE doc_id=? AND through_version=?', key);
    } catch {
      warn();
      await db.query(
        `UPDATE github_source_cleanup SET next_attempt=TIMESTAMPADD(SECOND,LEAST(900,60*POW(2,LEAST(attempts,4))),UTC_TIMESTAMP(6)),
         attempts=attempts+1 WHERE doc_id=? AND through_version=?`, key,
      );
    }
  }
}
