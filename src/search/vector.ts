/** Chunk-level vector search, deduplicated to documents (DESIGN.md §8.1 tier
 * 2). Ported from `legacy/python/src/qkb/search/vector.py` — same KNN SQL,
 * same filter pre-restriction, same dedup semantics. Ranking/dedup parity here feeds directly into Task 13's RRF
 * fusion, so this must be a port, not a reinterpretation.
 */

import type Database from "better-sqlite3";
import type { EmbeddingProvider } from "../embed/types.js";
import { buildFilterClause, type Filters } from "./filters.js";

/** Largest `k` sqlite-vec accepts in one KNN query; it throws above this. */
const MAX_K = 4096;

/**
 * Chunk-level KNN vector search, deduplicated to one best-scoring row per
 * document. Returns `[docId, score, chunkText]` tuples ordered by score
 * descending (best first), capped at `limit`. `score` is `1 - distance`
 * (cosine distance from `chunks_vec`), so higher is better — matching every
 * other ranking signal in this codebase.
 *
 * When `filters` restrict the search, the KNN candidate set is restricted to
 * filter-passing chunks BEFORE the vector search runs (`chunk_id IN (...)`),
 * rather than running an unrestricted global top-k search and discarding
 * non-matching rows afterward. The old global-then-filter approach could
 * return zero results even when filter-passing matches exist outside the
 * global top-k (review finding 5; DESIGN.md §8.5 promises the candidate set
 * is restricted before search). No fudge-factor multiplier on `k` is needed:
 * since the pool is already restricted to filter-passing chunks, every row
 * returned already qualifies.
 *
 * `k` sizes a pool of CHUNKS while the results are the best chunk per
 * DOCUMENT, so a few long documents can crowd the pool and starve the
 * document-level result set (review finding 3). A pool that falls short of
 * `limit` documents is therefore followed by a scan that skips the documents
 * already found, asking for as many chunks as sqlite-vec allows when the pool
 * was crowded. That scan is enough unless over 4,096 more chunks of fewer
 * than `limit` documents crowd it too; each further scan gets past another
 * 4,096.
 * vec0 orders tied distances the same way whatever `k` is, so appending the
 * scans gives the ranking one unlimited scan would. The first pool must also
 * be at least as large as the requested output `limit`, or a large `limit`
 * gets silently truncated to a smaller fixed candidate count (review finding
 * 6).
 *
 * Partial-index-safe: works correctly with a partially-embedded index (fewer
 * vectors in `chunks_vec` than rows in `chunks`) — a scan that returns fewer
 * than `k` rows has seen everything searchable, and an empty vector index
 * returns `[]` without erroring.
 *
 * Ported from `vector.py`'s `search_vector`.
 */
export async function searchVector(
  conn: Database.Database,
  query: string,
  filters: Filters,
  limit: number,
  candidates: number,
  provider: EmbeddingProvider,
): Promise<[string, number, string][]> {
  const qvec = await provider.embedQuery(query);
  const [clause, params] = buildFilterClause(filters);
  const hasFilters = clause !== "1=1";
  const qvecBytes = new Float32Array(qvec);

  // One read transaction, so that a commit by another connection between two
  // scans cannot mix two versions of the index in one ranking.
  return conn.transaction((): [string, number, string][] => {
    let wanted = limit;
    // Unfiltered, a larger pool costs next to nothing and usually saves the
    // second scan; filtered, vec0 slows down with `k`, so start small.
    let k = Math.min(Math.max(candidates, hasFilters ? limit : limit * 4), MAX_K);
    if (hasFilters) {
      const { docs } = conn
        .prepare(
          "SELECT COUNT(DISTINCT c.document_id) AS docs " +
            `FROM chunks c JOIN documents d ON d.id = c.document_id WHERE ${clause}`,
        )
        .get(...params) as { docs: number };
      if (docs === 0) {
        return [];
      }
      if (docs <= limit) {
        // Every matching document is a result, so ask for all their chunks now.
        wanted = docs;
        k = MAX_K;
      }
    }

    const scan = (restrict: string, restrictParams: unknown[]) =>
      // LEFT JOIN: a vector without a chunk row still counts towards `k`.
      conn
        .prepare(`
      WITH knn AS (
          SELECT chunk_id, distance
          FROM chunks_vec
          WHERE embedding MATCH ? AND k = ? ${restrict}
      )
      SELECT c.document_id AS doc_id,
             1.0 - knn.distance AS score,
             c.chunk_text AS chunk_text
      FROM knn
      LEFT JOIN chunks c ON c.id = knn.chunk_id
      ORDER BY knn.distance ASC
    `)
        .all(qvecBytes, k, ...restrictParams) as {
        doc_id: string | null;
        score: number;
        chunk_text: string;
      }[];
    const eligible =
      "AND chunk_id IN (" +
      "SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id " +
      `WHERE ${clause}`;

    const out: [string, number, string][] = [];
    const seen = new Set<string>();
    let rows = hasFilters ? scan(`${eligible})`, params) : scan("", []);
    while (true) {
      const before = out.length;
      for (const r of rows) {
        // already best-first; keep best chunk per document
        if (r.doc_id === null || seen.has(r.doc_id)) {
          continue;
        }
        seen.add(r.doc_id);
        out.push([r.doc_id, r.score, r.chunk_text]);
        if (out.length >= wanted) {
          break;
        }
      }
      if (out.length >= wanted || rows.length < k) {
        break;
      }
      // Mostly distinct documents: another pool this size will do. Otherwise long
      // documents are crowding it, so get past as many of their chunks as possible.
      if ((out.length - before) * 2 < rows.length) {
        k = MAX_K;
      }
      rows = scan(`${eligible} AND c.document_id NOT IN (SELECT value FROM json_each(?)))`, [
        ...params,
        JSON.stringify([...seen]),
      ]);
    }
    return out.slice(0, limit);
  })();
}
