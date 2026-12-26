/** SQLite write operations. Each public method is one transaction.
 *
 * Ported from `legacy/python/src/qkb/ingest/storage.py` — same SQL, same
 * transaction boundaries, same hash algorithms (byte-compatible: same
 * content produces the same hash in both implementations). See that file's
 * docstrings for the "why" behind the sentinel-row mechanics; comments here
 * only note where the TS port diverges mechanically (BigInt binds, etc).
 */

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Chunk, ParsedNote } from "../types.js";
import { embeddingText, RESERVED_METADATA_KEY, renderFields } from "../types.js";
import { placeholders, rebuildVectorTable, vectorTableDimension } from "./schema.js";

/** The lowercase keys a `[[wikilink]]` can use to name this file: its file
 * name and its vault path, both without `.md`. */
export function linkKeys(filePath: string): { stem: string; path: string } {
  const path = (filePath.endsWith(".md") ? filePath.slice(0, -3) : filePath).toLowerCase();
  const slash = path.lastIndexOf("/");
  return { stem: slash === -1 ? path : path.slice(slash + 1), path };
}

export function contentHash(body: string): string {
  return createHash("sha256").update(body, "utf-8").digest("hex");
}

// Reserved key in the `metadata` KV table used to stash a hash of the
// frontmatter-derived fields for a document — see `metadataHash` below.
// Ported verbatim from storage.py's `_METADATA_HASH_KEY` (defined there as a
// module constant; here it's `RESERVED_METADATA_KEY` from `src/types.ts` so
// `src/ingest/parser.ts` can strip it without importing this module).
const _METADATA_HASH_KEY = RESERVED_METADATA_KEY;

// Sentinel key in the same `embedding_config` KV table marking "a --full
// re-embed is currently in progress / did not complete". See
// `markIngestInProgress`/`clearIngestInProgress`/`isIngestInProgress` below.
const _INGEST_IN_PROGRESS_KEY = "ingest_in_progress";

// Delimiters for metadata_hash serialization. Distinct ASCII control
// characters at each nesting level so no field/list/pair boundary is
// ambiguous (e.g. tags ["a,b"] and ["a","b"] must not collide). US = field
// separator, RS = list-item separator, GS = key/value separator.
const _FIELD_SEP = "\x1f";
const _ITEM_SEP = "\x1e";
const _KV_SEP = "\x1d";

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Stable hash over every non-body column `updateMetadataIfChanged` is
 * responsible for keeping in sync when the body is unchanged: title, type,
 * context, source, effectiveDate, createdAt, tags, extraMetadata, AND
 * filePath + vaultName. See storage.py's `metadata_hash` docstring for why
 * filePath/vaultName are folded in (rename detection) and body is excluded
 * (covered by `contentHash`). */
export function metadataHash(note: ParsedNote, vaultName = "Notes"): string {
  const parts = [
    note.title || "",
    note.type,
    [...(note.aliases ?? [])].sort(codepointCompare).join(_ITEM_SEP),
    note.effectiveDate,
    note.createdAt,
    note.filePath,
    vaultName,
    [...note.tags].sort(codepointCompare).join(_ITEM_SEP),
    Object.entries(note.extraMetadata)
      .sort(([a], [b]) => codepointCompare(a, b))
      .map(([k, v]) => `${k}${_KV_SEP}${v}`)
      .join(_ITEM_SEP),
  ];
  // Declared fields are a view over extraMetadata, but WHICH keys are
  // declared is config — a change there must still refresh the FTS `fields`
  // column. Only appended when non-empty so a vault without declared fields
  // keeps exactly the hashes it had before fields existed (no mass rewrite).
  const fieldsText = renderFields(note.fields ?? {});
  if (fieldsText) parts.push(fieldsText);
  // Same idea for which fields are sibling fields: they move to their own
  // FTS column, so flipping `siblings` must rewrite the row.
  if (note.siblingKeys?.length) parts.push(`siblings:${[...note.siblingKeys].sort().join(",")}`);
  return createHash("sha256").update(parts.join(_FIELD_SEP), "utf-8").digest("hex");
}

function pick(fields: Record<string, string>, keys: Set<string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter(([k]) => keys.has(k)));
}

function omit(fields: Record<string, string>, keys: Set<string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter(([k]) => !keys.has(k)));
}

/** A declared field's usage, for `qkb fields` / the MCP `status` tool. */
export interface FieldRow {
  field: string;
  description: string;
  /** Notes carrying the field. */
  /** Notes sharing a value of this field are related (`siblings = true`). */
  siblings: boolean;
  documents: number;
  /** Most common values, most frequent first. */
  top_values: { value: string; count: number }[];
}

export interface Stats {
  documents: number;
  chunks: number;
  vectors: number | null;
  dim: number | null;
  lastIndexedAt: string | null;
}

// Distinguishes "caller did not pass storedMetadataHash" (fall back to the
// per-doc SELECT) from "caller passed a batched value, which may legitimately
// be null" in updateMetadataIfChanged — mirrors storage.py's `_NOT_GIVEN`.
const _NOT_GIVEN: unique symbol = Symbol("NOT_GIVEN");

export class Storage {
  private readonly conn: Database.Database;
  private readonly vaultName: string;
  private readonly statements = new Map<string, Database.Statement>();

  constructor(conn: Database.Database, vaultName = "Notes") {
    this.conn = conn;
    this.vaultName = vaultName;
  }

  /** `conn.prepare`, keeping the statement for reuse. For the fixed SQL that
   * runs once or more per written note; preparing it each time costs more
   * than running it. */
  private prepare(sql: string): Database.Statement {
    let stmt = this.statements.get(sql);
    if (stmt === undefined) {
      stmt = this.conn.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  getContentHash(docId: string): string | null {
    const row = this.prepare("SELECT content_hash FROM documents WHERE id = ?").get(docId) as
      | { content_hash: string }
      | undefined;
    return row ? row.content_hash : null;
  }

  getMetadataHash(docId: string): string | null {
    const row = this.conn
      .prepare("SELECT value FROM metadata WHERE document_id = ? AND key = ?")
      .get(docId, _METADATA_HASH_KEY) as { value: string } | undefined;
    return row ? row.value : null;
  }

  /** Map of document_id -> stored metadata_hash for every indexed document.
   * Batches the per-unchanged-doc point SELECT `updateMetadataIfChanged`
   * would otherwise run once per document — mirrors `indexedPaths()`. */
  allMetadataHashes(): Record<string, string> {
    const rows = this.conn
      .prepare("SELECT document_id, value FROM metadata WHERE key = ?")
      .all(_METADATA_HASH_KEY) as { document_id: string; value: string }[];
    const result: Record<string, string> = {};
    for (const r of rows) {
      result[r.document_id] = r.value;
    }
    return result;
  }

  /** Ids of documents with a chunk that has no line span yet — indexed
   * before line numbers were stored (#15). One query, for the ingest loop. */
  docsMissingLines(): Set<string> {
    const rows = this.conn
      .prepare("SELECT DISTINCT document_id FROM chunks WHERE start_line IS NULL")
      .all() as { document_id: string }[];
    return new Set(rows.map((r) => r.document_id));
  }

  /** Keeps line numbers right for a note whose body did not change (#15):
   * a frontmatter edit can move the body within the file, and an index from
   * before line numbers were stored has none on its chunks. Chunk spans are
   * backfilled only where re-chunking reproduces the stored text exactly, so
   * nothing is re-embedded. Writes nothing when everything is already right. */
  syncLocations(note: ParsedNote, missingLines: boolean, rechunk: () => Chunk[]): void {
    this.prepare("UPDATE documents SET body_line = ? WHERE id = ? AND body_line IS NOT ?").run(
      note.bodyLine ?? null,
      note.id,
      note.bodyLine ?? null,
    );
    if (!missingLines) return;
    const stored = new Map(
      (
        this.prepare("SELECT chunk_index, chunk_text FROM chunks WHERE document_id = ?").all(
          note.id,
        ) as { chunk_index: number; chunk_text: string }[]
      ).map((r) => [r.chunk_index, r.chunk_text]),
    );
    const update = this.prepare(
      "UPDATE chunks SET start_line = ?, end_line = ? WHERE document_id = ? AND chunk_index = ?",
    );
    this.conn.transaction(() => {
      for (const c of rechunk()) {
        if (stored.get(c.index) === c.text && c.startLine !== undefined) {
          update.run(c.startLine, c.endLine ?? null, note.id, c.index);
        }
      }
    })();
  }

  /** Map of vault-relative file_path -> document id for the documents
   * indexed from this Storage's vault (paths are only unique per vault). */
  indexedPaths(): Record<string, string> {
    const rows = this.conn
      .prepare("SELECT id, file_path FROM documents WHERE vault_name = ?")
      .all(this.vaultName) as {
      id: string;
      file_path: string;
    }[];
    const result: Record<string, string> = {};
    for (const r of rows) {
      result[r.file_path] = r.id;
    }
    return result;
  }

  private writeDocRow(note: ParsedNote, chash: string, ftsRowid: bigint): void {
    this.prepare(
      `INSERT INTO documents
           (id, type, effective_date, created_at,
            file_path, content_hash, title, vault_name, fields_text, stem_key, path_key,
            body_line, fts_rowid)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             type=excluded.type,
             effective_date=excluded.effective_date, created_at=excluded.created_at,
             file_path=excluded.file_path, content_hash=excluded.content_hash,
             title=excluded.title, vault_name=excluded.vault_name,
             fields_text=excluded.fields_text,
             stem_key=excluded.stem_key, path_key=excluded.path_key,
             body_line=excluded.body_line, fts_rowid=excluded.fts_rowid,
             indexed_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')`,
    ).run(
      note.id,
      note.type,
      note.effectiveDate,
      note.createdAt,
      note.filePath,
      chash,
      note.title,
      this.vaultName,
      renderFields(note.fields ?? {}),
      linkKeys(note.filePath).stem,
      linkKeys(note.filePath).path,
      note.bodyLine ?? null,
      ftsRowid,
    );
  }

  /** Delete a document's FTS row. `doc_id` is UNINDEXED, so finding the row
   * by it reads the whole table; `documents.fts_rowid` says where it is.
   *
   * That column is only a hint: it is NULL on an index from before it
   * existed, and an older qkb rewrites FTS rows without updating it, after
   * which the rowid can belong to another note. Hence the `doc_id` check,
   * and on a miss the full scan plus one pass that corrects the column for
   * every document, so the next notes don't scan again.
   *
   * Call before the `documents` row is written or deleted. FTS rows are only
   * ever written and removed in the same transaction as their `documents`
   * row, so a document without one has nothing to delete. */
  private deleteFtsRow(docId: string): void {
    const doc = this.prepare("SELECT fts_rowid FROM documents WHERE id = ?").get(docId) as
      | { fts_rowid: number | null }
      | undefined;
    if (doc === undefined) return;
    if (doc.fts_rowid !== null) {
      // BigInt: a plain number binds as REAL, which virtual tables don't
      // reliably take as a rowid.
      const { changes } = this.prepare(
        "DELETE FROM documents_fts WHERE rowid = ? AND doc_id = ?",
      ).run(BigInt(doc.fts_rowid), docId);
      if (changes > 0) return;
    }
    this.prepare("DELETE FROM documents_fts WHERE doc_id = ?").run(docId);
    this.prepare(
      "UPDATE documents SET fts_rowid = f.rowid FROM documents_fts f " +
        "WHERE f.doc_id = documents.id AND documents.fts_rowid IS NOT f.rowid",
    ).run();
  }

  /** Replace a document's FTS row; returns the new row's rowid for
   * `writeDocRow`, which must run after this. */
  private writeFtsRow(note: ParsedNote): bigint {
    const siblings = new Set(note.siblingKeys ?? []);
    this.deleteFtsRow(note.id);
    const { lastInsertRowid } = this.prepare(
      "INSERT INTO documents_fts " +
        "(title, aliases, headings, tags, sibling_fields, fields, body, type, doc_id) " +
        "VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(
      note.title,
      (note.aliases ?? []).join("\n"),
      (note.headings ?? []).join("\n"),
      note.tags.join(" "),
      renderFields(pick(note.fields ?? {}, siblings)),
      renderFields(omit(note.fields ?? {}, siblings)),
      note.body,
      note.type,
      note.id,
    );
    return BigInt(lastInsertRowid);
  }

  private writeTagsAndMetadata(note: ParsedNote, mhash: string): void {
    this.prepare("DELETE FROM tags WHERE document_id = ?").run(note.id);
    const insertTag = this.prepare("INSERT INTO tags (document_id, tag) VALUES (?,?)");
    for (const t of new Set(note.tags)) {
      insertTag.run(note.id, t);
    }
    this.prepare("DELETE FROM aliases WHERE document_id = ?").run(note.id);
    const insertAlias = this.prepare("INSERT INTO aliases (document_id, alias) VALUES (?,?)");
    for (const a of new Set(note.aliases ?? [])) {
      insertAlias.run(note.id, a);
    }
    this.prepare("DELETE FROM links WHERE document_id = ?").run(note.id);
    const insertLink = this.prepare(
      "INSERT INTO links (document_id, target, position) VALUES (?,?,?)",
    );
    [...new Set((note.links ?? []).map((t) => t.toLowerCase()))].forEach((l, i) => {
      insertLink.run(note.id, l, i);
    });
    this.prepare("DELETE FROM metadata WHERE document_id = ?").run(note.id);
    // Drop any user frontmatter key colliding with our reserved hash key —
    // see storage.py's `_write_tags_and_metadata` for why (PK collision would
    // abort the whole ingest run). The parser also strips it defensively;
    // this is the belt-and-suspenders half.
    const insertMeta = this.prepare(
      "INSERT INTO metadata (document_id, key, value) VALUES (?,?,?)",
    );
    for (const [k, v] of Object.entries(note.extraMetadata)) {
      if (k !== _METADATA_HASH_KEY) {
        insertMeta.run(note.id, k, v);
      }
    }
    insertMeta.run(note.id, _METADATA_HASH_KEY, mhash);
  }

  /** Write the document, FTS row, tags/metadata, and chunks in one
   * transaction. When `embeddings` is omitted/null the chunks are stored
   * WITHOUT vectors — the structural-only `qkb ingest` pass, so keyword/BM25
   * search works immediately and `qkb embed` fills vectors in later. When
   * given, vectors are written inline (one per chunk).
   *
   * With `reuseVectors` (and no `embeddings`), a chunk whose embedded text is
   * unchanged keeps its id, and with it the vector it already has (see
   * `storedChunks`), so an edit re-embeds only the chunks it touched. */
  upsert(
    note: ParsedNote,
    chash: string,
    chunks: Chunk[],
    embeddings?: number[][] | null,
    reuseVectors = false,
  ): void {
    const vecs: (number[] | null)[] = embeddings != null ? [...embeddings] : chunks.map(() => null);
    if (vecs.length !== chunks.length) {
      throw new Error(
        `upsert: chunks (${chunks.length}) and embeddings (${vecs.length}) length mismatch`,
      );
    }
    const tx = this.conn.transaction(() => {
      const stored =
        reuseVectors && embeddings == null ? this.storedChunks(note) : new Map<string, number[]>();
      // The nth chunk with a given text takes over the nth stored one.
      const uses = new Map<string, number>();
      const ids = chunks.map(({ text }) => {
        const n = uses.get(text) ?? 0;
        uses.set(text, n + 1);
        return stored.get(text)?.[n] ?? null;
      });
      this.deleteChunks(note.id, new Set(ids));
      this.writeDocRow(note, chash, this.writeFtsRow(note));
      this.writeTagsAndMetadata(note, metadataHash(note, this.vaultName));
      const insertChunk = this.prepare(
        "INSERT INTO chunks (id, document_id, chunk_index, chunk_text, token_count, start_line, end_line) " +
          "VALUES (?,?,?,?,?,?,?)",
      );
      const insertVec = this.prepare("INSERT INTO chunks_vec (chunk_id, embedding) VALUES (?,?)");
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i] as Chunk;
        const vec = vecs[i] as number[] | null;
        const cur = insertChunk.run(
          ids[i], // null: a new id
          note.id,
          chunk.index,
          chunk.text,
          chunk.tokenCount,
          chunk.startLine ?? null,
          chunk.endLine ?? null,
        );
        if (vec !== null) {
          // CRITICAL: chunk_id must bind as BigInt — chunks_vec is a vec0
          // virtual table's INTEGER PRIMARY KEY, which rejects a plain
          // number bind (better-sqlite3 binds it as REAL). See
          // src/db/schema.ts connect() docstring.
          insertVec.run(BigInt(cur.lastInsertRowid as number), new Float32Array(vec));
        } else if (ids[i] === null) {
          // One more copy of a text the note already had: copy its vector.
          const twin = stored.get(chunk.text)?.[0];
          if (twin !== undefined) {
            this.conn
              .prepare(
                "INSERT INTO chunks_vec (chunk_id, embedding) " +
                  "SELECT ?, embedding FROM chunks_vec WHERE chunk_id = ?",
              )
              .run(BigInt(cur.lastInsertRowid), BigInt(twin));
          }
        }
      }
    });
    // Takes the write lock up front: the transaction reads before it writes,
    // and SQLite fails such a transaction at once, without waiting out
    // busy_timeout, if another process committed in between.
    tx.immediate();
  }

  /** Ids of the note's stored chunks whose vectors still fit, by chunk text,
   * in chunk order. What is embedded is `embeddingText(fields_text,
   * chunk_text)`, so none fit once the note's declared fields changed. None
   * are trusted either while an inline `--full` re-embed is unfinished: the
   * index then mixes vectors from before and after it. */
  private storedChunks(note: ParsedNote): Map<string, number[]> {
    const rows = this.conn
      .prepare(
        "SELECT c.id AS id, c.chunk_text AS text FROM chunks c " +
          "JOIN documents d ON d.id = c.document_id " +
          "WHERE c.document_id = ? AND d.fields_text = ? ORDER BY c.chunk_index",
      )
      .all(note.id, renderFields(note.fields ?? {})) as { id: number; text: string }[];
    const byText = new Map<string, number[]>();
    if (rows.length === 0 || this.isIngestInProgress()) return byText;
    for (const { id, text } of rows) {
      const ids = byText.get(text);
      if (ids) ids.push(id);
      else byText.set(text, [id]);
    }
    return byText;
  }

  /** (chunk_id, text to embed) for chunks that don't have a vector yet —
   * the work queue for `qkb embed`. The text carries the note's declared
   * fields as a header (see `embeddingText`). */
  pendingChunks(): [number, string][] {
    return this.pendingChunkRows().map((r) => [r.id, embeddingText(r.fieldsText, r.chunkText)]);
  }

  /** The chunks without a vector, with the parts their embedded text is
   * built from kept apart — for matching them against another database
   * (`qkb ingest --import-from`). */
  pendingChunkRows(): { id: number; documentId: string; chunkText: string; fieldsText: string }[] {
    return this.conn
      .prepare(
        "SELECT c.id AS id, c.document_id AS documentId, c.chunk_text AS chunkText, " +
          "d.fields_text AS fieldsText " +
          "FROM chunks c JOIN documents d ON d.id = c.document_id " +
          "WHERE c.id NOT IN (SELECT chunk_id FROM chunks_vec) ORDER BY c.id",
      )
      .all() as { id: number; documentId: string; chunkText: string; fieldsText: string }[];
  }

  /** Insert vectors, given as (chunk_id, embedded text, vector), in one
   * transaction. Each call commits, so an interrupted `qkb embed` keeps the
   * vectors it already wrote and a re-run resumes from `pendingChunks()`.
   *
   * Another process may have re-ingested the note while the model was busy. A
   * chunk that is gone, or whose text to embed is no longer the one given, is
   * skipped and so stays pending. (Ids are AUTOINCREMENT: a deleted chunk's id
   * never comes back for other content.) It may also have embedded the same
   * chunk: the vector already there is kept. Returns the number written. */
  writeVectors(rows: [number, string, number[]][]): number {
    if (rows.length === 0) {
      return 0;
    }
    const current = this.conn.prepare(
      "SELECT c.chunk_text AS chunkText, d.fields_text AS fieldsText " +
        "FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ? " +
        "AND NOT EXISTS (SELECT 1 FROM chunks_vec v WHERE v.chunk_id = c.id)",
    );
    const insertVec = this.conn.prepare(
      "INSERT INTO chunks_vec (chunk_id, embedding) VALUES (?,?)",
    );
    const tx = this.conn.transaction(() => {
      let written = 0;
      for (const [cid, text, vec] of rows) {
        const now = current.get(cid) as { chunkText: string; fieldsText: string } | undefined;
        if (now === undefined || embeddingText(now.fieldsText, now.chunkText) !== text) continue;
        insertVec.run(BigInt(cid), new Float32Array(vec));
        written++;
      }
      return written;
    });
    return tx.immediate(); // reads before it writes, like upsert()
  }

  /** Refresh the documents row, FTS metadata columns, tags, and metadata for
   * a document whose body is known unchanged (caller already matched
   * `contentHash`) — but ONLY if the frontmatter-derived metadata actually
   * changed since the last ingest.
   *
   * `storedMetadataHash`, if given, is the caller's already-fetched value
   * (e.g. from `allMetadataHashes()`), so this method skips its own per-doc
   * `getMetadataHash` SELECT. Omit it (the default) to fall back to the old
   * per-doc SELECT.
   *
   * Returns true if a write happened (indexed_at legitimately advances),
   * false if this was a true no-op: no transaction opened, nothing written,
   * indexed_at untouched. */
  updateMetadataIfChanged(
    note: ParsedNote,
    chash: string,
    storedMetadataHash: string | null | typeof _NOT_GIVEN = _NOT_GIVEN,
  ): boolean {
    const mhash = metadataHash(note, this.vaultName);
    const stored =
      storedMetadataHash === _NOT_GIVEN ? this.getMetadataHash(note.id) : storedMetadataHash;
    if (stored === mhash) {
      return false;
    }
    const oldFields = this.prepare("SELECT fields_text FROM documents WHERE id = ?").get(note.id) as
      | { fields_text: string }
      | undefined;
    const fieldsChanged =
      oldFields !== undefined && oldFields.fields_text !== renderFields(note.fields ?? {});
    const tx = this.conn.transaction(() => {
      if (fieldsChanged) {
        // Declared fields are part of every chunk's embedded text, so their
        // vectors are now stale: drop them and let the next embed pass
        // (`qkb embed` / watch mode) recompute just this note's chunks.
        this.dropVectors(note.id);
      }
      this.writeDocRow(note, chash, this.writeFtsRow(note));
      this.writeTagsAndMetadata(note, mhash);
    });
    // Takes the write lock up front: the transaction reads before it writes,
    // and SQLite fails such a transaction at once, without waiting out
    // busy_timeout, if another process committed in between.
    tx.immediate();
    return true;
  }

  /** Delete the vectors of a note's chunks and return how many chunks it has.
   * One statement per chunk: `chunk_id IN (?,?)` makes vec0 read the whole
   * table, `chunk_id = ?` is a lookup. */
  private dropVectors(docId: string, keep: Set<number | null> = new Set()): number {
    const ids = this.prepare("SELECT id FROM chunks WHERE document_id = ?").all(docId) as {
      id: number;
    }[];
    const drop = this.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?");
    // BigInt binds — see the note in upsert() above.
    for (const { id } of ids) if (!keep.has(id)) drop.run(BigInt(id));
    return ids.length;
  }

  /** Document ids indexed from vaults NOT in `vaultNames` — left behind when
   * a vault is removed from (or renamed in) the config. */
  orphanedVaultDocs(vaultNames: string[]): string[] {
    const rows = this.conn
      .prepare(
        `SELECT id FROM documents WHERE vault_name NOT IN (${placeholders(vaultNames.length)})`,
      )
      .all(...vaultNames) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** Document count per vault, for `qkb status`. */
  vaultCounts(): { vault: string; documents: number }[] {
    return this.conn
      .prepare(
        "SELECT vault_name AS vault, COUNT(*) AS documents FROM documents " +
          "GROUP BY vault_name ORDER BY vault_name",
      )
      .all() as { vault: string; documents: number }[];
  }

  /** Delete a document's chunks and their vectors, except the vectors of
   * `keepVectors`: chunk ids the caller is about to insert again. */
  private deleteChunks(docId: string, keepVectors: Set<number | null> = new Set()): void {
    if (this.dropVectors(docId, keepVectors) > 0) {
      this.prepare("DELETE FROM chunks WHERE document_id = ?").run(docId);
    }
  }

  /** Blank out `documents.content_hash` for `docId`. Empty string satisfies
   * the NOT NULL column and can never equal a real 64-hex-char sha256 hash,
   * so the next successful parse of this doc is guaranteed to miss the
   * hash-unchanged fast path and go through the full chunk/embed/upsert
   * path instead. */
  clearContentHash(docId: string): void {
    const tx = this.conn.transaction(() => {
      this.conn.prepare("UPDATE documents SET content_hash = '' WHERE id = ?").run(docId);
    });
    tx();
  }

  delete(docId: string): void {
    const tx = this.conn.transaction(() => {
      this.deleteChunks(docId);
      this.deleteFtsRow(docId);
      this.prepare("DELETE FROM documents WHERE id = ?").run(docId);
    });
    tx();
  }

  /** (model_name, dim) the existing index was embedded with, or null if no
   * embedding config has been committed yet (fresh DB). Read-only — used by
   * `qkb status` to surface config-vs-index model mismatches. */
  storedEmbeddingConfig(): [string, number] | null {
    const rows = this.conn.prepare("SELECT * FROM embedding_config").all() as {
      key: string;
      value: string;
    }[];
    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }
    if (!("model_name" in map)) {
      return null;
    }
    return [map.model_name as string, Number(map.embedding_dim)];
  }

  checkEmbeddingConfig(modelName: string, dim: number): boolean {
    const rows = this.conn.prepare("SELECT * FROM embedding_config").all() as {
      key: string;
      value: string;
    }[];
    if (rows.length === 0) {
      // Nothing committed yet (fresh DB) — this is the first-ever ingest for
      // this index, so there is no prior model to mix vectors with.
      this.commitEmbeddingConfig(modelName, dim);
      return true;
    }
    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }
    return map.model_name === modelName && map.embedding_dim === String(dim);
  }

  /** Record model_name/dim as the current, committed embedding config.
   * Overwrites any prior rows (including the ingest-in-progress sentinel —
   * see `clearIngestInProgress`). Callers driving a `--full` re-embed must
   * only call this once re-embedding has completed successfully. */
  commitEmbeddingConfig(modelName: string, dim: number): void {
    const tx = this.conn.transaction(() => {
      this.conn.prepare("DELETE FROM embedding_config").run();
      const insert = this.conn.prepare("INSERT INTO embedding_config (key, value) VALUES (?,?)");
      insert.run("model_name", modelName);
      insert.run("embedding_dim", String(dim));
    });
    tx();
  }

  /** Drop and recreate the chunks_vec vector index at `embeddingDim`. Used at
   * the start of a `--full` re-embed so a model/dimension change doesn't
   * crash on the first insert at the new dimension. */
  rebuildVectorIndex(embeddingDim: number): void {
    rebuildVectorTable(this.conn, embeddingDim);
  }

  /** Set the `ingest_in_progress` sentinel in `embedding_config`. Called at
   * the START of a `--full` re-embed so an interruption partway through is
   * detectable on the next plain ingest. */
  markIngestInProgress(): void {
    const tx = this.conn.transaction(() => {
      this.conn
        .prepare(
          "INSERT INTO embedding_config (key, value) VALUES (?, '1') " +
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(_INGEST_IN_PROGRESS_KEY);
    });
    tx();
  }

  /** Clear the `ingest_in_progress` sentinel. Called at the very end of a
   * `--full` re-embed, right after `commitEmbeddingConfig`. */
  clearIngestInProgress(): void {
    const tx = this.conn.transaction(() => {
      this.conn.prepare("DELETE FROM embedding_config WHERE key = ?").run(_INGEST_IN_PROGRESS_KEY);
    });
    tx();
  }

  isIngestInProgress(): boolean {
    const row = this.conn
      .prepare("SELECT value FROM embedding_config WHERE key = ?")
      .get(_INGEST_IN_PROGRESS_KEY) as { value: string } | undefined;
    return row !== undefined && row.value === "1";
  }

  /** Usage of each declared field: how many notes carry it and its most
   * common values (list values count per item). */
  fieldSummary(fields: Record<string, string>, topN = 5, siblingFields: string[] = []): FieldRow[] {
    const rows: FieldRow[] = [];
    const values = this.conn.prepare("SELECT value FROM metadata WHERE key = ?");
    for (const [field, description] of Object.entries(fields)) {
      const counts = new Map<string, number>();
      let documents = 0;
      for (const r of values.all(field) as { value: string }[]) {
        documents++;
        for (const v of r.value.split(", ")) {
          const t = v.trim();
          if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
        }
      }
      const top_values = [...counts.entries()]
        .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
        .slice(0, topN)
        .map(([value, count]) => ({ value, count }));
      rows.push({
        field,
        description,
        siblings: siblingFields.includes(field),
        documents,
        top_values,
      });
    }
    return rows;
  }

  stats(): Stats {
    const documents = (
      this.conn.prepare("SELECT COUNT(*) c FROM documents").get() as {
        c: number;
      }
    ).c;
    const chunks = (this.conn.prepare("SELECT COUNT(*) c FROM chunks").get() as { c: number }).c;
    let vectors: number | null;
    try {
      vectors = (this.conn.prepare("SELECT COUNT(*) c FROM chunks_vec").get() as { c: number }).c;
    } catch {
      vectors = null;
    }
    const last = this.conn.prepare("SELECT MAX(indexed_at) m FROM documents").get() as {
      m: string | null;
    };
    return {
      documents,
      chunks,
      vectors,
      dim: vectorTableDimension(this.conn),
      lastIndexedAt: last.m,
    };
  }
}
