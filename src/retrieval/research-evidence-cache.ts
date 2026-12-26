import { createHash } from 'node:crypto';
import type { AccessContext, KnowledgeScope } from '../common/types.js';
import type { SearchHit } from './vector-store.service.js';
import { cosineSimilarity } from './text-utils.js';

type Candidates = { vector: number[]; dense: SearchHit[]; keyword: SearchHit[] };
type Entry = Candidates & { scope: string; query: string; expires: number; bytes: number; supported: Set<string> };
type Request = {
  scope: string; query: string; embed: () => Promise<number[]>;
  dense: (vector: number[]) => Promise<SearchHit[]>; keyword: () => Promise<SearchHit[]>;
  valid: (hits: SearchHit[]) => Promise<boolean>;
};

function actor(context: AccessContext) {
  return createHash('sha256').update(JSON.stringify([context.space_id, context.user_id, [...context.team_ids].sort()])).digest('hex');
}

export function evidenceScope(context: AccessContext, scope: KnowledgeScope, fingerprint: string, limit: number) {
  return actor(context) + ':' + createHash('sha256').update(JSON.stringify([
    scope.private, scope.public, scope.team, [...scope.document_ids].sort(), fingerprint, limit])).digest('hex');
}

const citationId = ({ payload: p }: SearchHit) => `kb-${p.doc_id}:${p.document_version}:${p.chunk_id}`;

// Versions, named identifiers, quoted literals and negative constraints must agree even at high cosine similarity.
function constraints(query: string) {
  return JSON.stringify((query.match(/["“][^"”]+["”]|[a-zA-Z0-9_.+#-]+|不|无|非|未|禁止|排除|之前|之后|以上|以下|最新|旧版|大于|小于|[<>=]/gu) ?? []).sort());
}

/** Process-local candidate cache. Never cache a final response or bypass authorization on a hit. */
export class ResearchEvidenceCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Candidates>>();
  private bytes = 0;

  markSupported(context: AccessContext, ids: Set<string>) {
    const prefix = actor(context) + ':';
    for (const entry of this.entries.values()) {
      if (!entry.scope.startsWith(prefix)) continue;
      for (const hit of entry.dense) {
        const id = citationId(hit);
        if (ids.has(id)) entry.supported.add(id);
      }
    }
  }

  private remove(key: string) {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  async retrieve(r: Request): Promise<Candidates & { reuse: 'miss' | 'exact' | 'shared' | 'semantic' }> {
    const key = JSON.stringify([r.scope, r.query]);
    for (const [k, e] of this.entries) if (e.expires <= Date.now()) this.remove(k);
    const same = this.pending.get(key);
    if (same) {
      const result = await same;
      if (await r.valid([...result.dense, ...result.keyword])) return { ...structuredClone(result), reuse: 'shared' };
    }
    const exact = this.entries.get(key);
    if (exact) {
      if (await r.valid([...exact.dense, ...exact.keyword])) {
        if (this.entries.get(key) === exact) {
          this.entries.delete(key);
          this.entries.set(key, exact);
        }
        return { ...structuredClone({ vector: exact.vector, dense: exact.dense, keyword: exact.keyword }), reuse: 'exact' };
      }
      this.remove(key);
    }

    let reuse: 'miss' | 'semantic' = 'miss';
    const load = async () => {
      const vector = await r.embed();
      let best: Entry | undefined;
      let score = 0.96;
      for (const e of this.entries.values()) {
        if (e.scope !== r.scope || !e.supported.size || e.expires <= Date.now() || e.vector.length !== vector.length ||
          constraints(e.query) !== constraints(r.query)) continue;
        const similarity = cosineSimilarity(vector, e.vector);
        if (similarity >= score) { best = e; score = similarity; }
      }
      const matches = best?.dense.filter(hit => best!.supported.has(citationId(hit)));
      const cached = matches?.length && await r.valid(matches) ? matches : undefined;
      let [dense, keyword] = await Promise.all([
        cached ? structuredClone(cached) : r.dense(vector), r.keyword(),
      ]);
      // If the new wording finds no keyword evidence, run full recall for possible new facets.
      if (cached && !keyword.length) dense = await r.dense(vector);
      else if (cached) reuse = 'semantic';
      const result = { vector, dense, keyword };
      // Never chain approximate matches or keep empty/oversized result sets.
      if (!cached && (dense.length || keyword.length) && await r.valid([...dense, ...keyword])) {
        const bytes = Buffer.byteLength(JSON.stringify(result)) + Buffer.byteLength(key);
        if (bytes <= 1024 * 1024) {
          this.remove(key);
          while (this.entries.size >= 128 || this.bytes + bytes > 16 * 1024 * 1024)
            this.remove(this.entries.keys().next().value!);
          this.entries.set(key, { ...structuredClone(result), scope: r.scope, query: r.query,
            bytes, expires: Date.now() + 300000, supported: new Set() });
          this.bytes += bytes;
        }
      }
      return result;
    };
    const flight = load();
    this.pending.set(key, flight);
    try {
      const result = await flight;
      return { ...result, reuse };
    } finally {
      if (this.pending.get(key) === flight) this.pending.delete(key);
    }
  }
}
