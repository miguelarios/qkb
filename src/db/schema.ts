/** SQLite connection + schema. Single source of DDL truth (DESIGN.md §6). */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { nativeBinding } from "./native.js";

/** Bump when the table layout changes. An index built with another version
 * is reset on open (see `resetIfOutdated`): everything in it is derived from
 * the vault, so the next ingest + embed rebuilds it. */
export const SCHEMA_VERSION = 2;

/** Tokenizer of `documents_fts`. bm25.ts asks it for the terms of a query, so
 * both must stay the same. */
export const FTS_TOKENIZER = "porter unicode61";

// v2 (#33–#36): every note with an `id` is indexed; `context`/`source` are
// ordinary declared fields rather than columns; aliases and headings rank as
// their own FTS columns; wikilinks are stored as edges.
//
// FTS column order is the bm25() weight order — see FTS_COLUMNS.
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
    id             TEXT PRIMARY KEY,
    type           TEXT NOT NULL,
    effective_date TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    file_path      TEXT NOT NULL,
    content_hash   TEXT NOT NULL,
    title          TEXT,
    vault_name     TEXT NOT NULL DEFAULT 'Notes',
    indexed_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    fields_text    TEXT NOT NULL DEFAULT '',
    stem_key       TEXT NOT NULL DEFAULT '',  -- lower(file name without .md), for [[links]]
    path_key       TEXT NOT NULL DEFAULT '',  -- lower(vault path without .md), for [[dir/Note]]
    body_line      INTEGER,                   -- file line the body starts on (#15)
    fts_rowid      INTEGER                    -- its documents_fts row; a hint, see Storage.deleteFtsRow
);
CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
    title, aliases, headings, tags, sibling_fields, fields, body, type, doc_id UNINDEXED,
    tokenize='${FTS_TOKENIZER}'
);
CREATE TABLE IF NOT EXISTS chunks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id   TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index   INTEGER NOT NULL,
    chunk_text    TEXT NOT NULL,
    chunk_source  TEXT NOT NULL DEFAULT 'body',
    token_count   INTEGER,
    start_line    INTEGER,  -- 1-based line span within the body (#15)
    end_line      INTEGER,
    UNIQUE(document_id, chunk_index)
);
CREATE TABLE IF NOT EXISTS tags (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    tag         TEXT NOT NULL,
    PRIMARY KEY (document_id, tag)
);
CREATE TABLE IF NOT EXISTS aliases (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    alias       TEXT NOT NULL,
    PRIMARY KEY (document_id, alias)
);
CREATE TABLE IF NOT EXISTS links (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    target      TEXT NOT NULL,  -- lowercased link target, resolved at read time
    position    INTEGER NOT NULL DEFAULT 0,  -- order of first appearance in the note
    PRIMARY KEY (document_id, target)
);
CREATE TABLE IF NOT EXISTS metadata (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    value       TEXT NOT NULL,
    PRIMARY KEY (document_id, key)
);
CREATE TABLE IF NOT EXISTS embedding_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- What the last read of each note gave, so that a later pass can skip it from
-- its stat alone (#44, src/ingest/file-state.ts). Only a cache: any row may be
-- missing or out of date. No foreign key, so other qkb versions can ignore it.
CREATE TABLE IF NOT EXISTS file_sync_state (
    vault_name    TEXT NOT NULL,
    file_path     TEXT NOT NULL,
    signature     TEXT NOT NULL,     -- device, inode, size, mtime and ctime (ns)
    settings      TEXT NOT NULL,     -- hash of the qkb version and config it was parsed with
    document_id   TEXT,              -- NULL: the note has no id
    content_hash  TEXT,
    metadata_hash TEXT,
    body_line     INTEGER,
    seen_at       INTEGER NOT NULL,  -- ms; first time this signature was seen
    read_at       INTEGER NOT NULL,  -- ms; last time the note was read
    PRIMARY KEY (vault_name, file_path)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(type);
CREATE INDEX IF NOT EXISTS idx_documents_effective_date ON documents(effective_date);
CREATE INDEX IF NOT EXISTS idx_documents_vault ON documents(vault_name);
CREATE INDEX IF NOT EXISTS idx_documents_title ON documents(lower(title));
CREATE INDEX IF NOT EXISTS idx_documents_stem ON documents(stem_key);
CREATE INDEX IF NOT EXISTS idx_documents_path ON documents(path_key);
CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id);
CREATE INDEX IF NOT EXISTS idx_metadata_key ON metadata(key, value);
CREATE INDEX IF NOT EXISTS idx_aliases_alias ON aliases(lower(alias));
CREATE INDEX IF NOT EXISTS idx_links_target ON links(target);
`;

/** Columns added after a schema version shipped. They are nullable and
 * derived, so they are added in place rather than resetting the index (which
 * would force a full re-embed); ingest fills them in for existing notes. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["documents", "body_line", "INTEGER"],
  ["documents", "fts_rowid", "INTEGER"],
  ["chunks", "start_line", "INTEGER"],
  ["chunks", "end_line", "INTEGER"],
];

function missingColumns(db: Database.Database): typeof ADDED_COLUMNS {
  return ADDED_COLUMNS.filter(
    ([table, column]) =>
      !(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
        (c) => c.name === column,
      ),
  );
}

/** Add `ADDED_COLUMNS` to an index created before them. Re-checked under
 * the write lock so two processes opening the index at once don't both
 * ALTER. */
function addMissingColumns(db: Database.Database): void {
  if (missingColumns(db).length === 0) return;
  db.transaction(() => {
    for (const [table, column, type] of missingColumns(db)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }).immediate();
}

/** Every table qkb has ever created — dropped on a schema reset. */
const ALL_TABLES = [
  "documents_fts",
  "chunks_vec",
  "links",
  "aliases",
  "tags",
  "metadata",
  "chunks",
  "context_descriptions",
  "embedding_config",
  "file_sync_state",
  "documents",
  "meta",
];

/** FTS5 columns in declaration order, i.e. bm25() weight order (doc_id is
 * UNINDEXED and gets weight 0). */
export const FTS_COLUMNS = [
  "title",
  "aliases",
  "headings",
  "tags",
  "sibling_fields",
  "fields",
  "body",
  "type",
] as const;

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table','view')")
      .get(name) !== undefined
  );
}

function storedSchemaVersion(db: Database.Database): number | null {
  if (!tableExists(db, "documents")) return null; // fresh database
  if (!tableExists(db, "meta")) return 1; // v0.5.x and earlier
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  return row ? Number(row.value) : 1;
}

/**
 * Reset an index built with another schema version. Nothing is lost that the
 * vault can't rebuild: the next `qkb ingest` + `qkb embed` (or watch mode)
 * refills it. Runs under an immediate write lock and re-checks inside it, so
 * two processes opening an old index at once reset it only once.
 */
function resetIfOutdated(db: Database.Database): void {
  const before = storedSchemaVersion(db);
  if (before === null || before === SCHEMA_VERSION) return;
  let reset = false;
  db.transaction(() => {
    if (storedSchemaVersion(db) === SCHEMA_VERSION) return;
    for (const t of ALL_TABLES) db.exec(`DROP TABLE IF EXISTS ${t}`);
    reset = true;
  }).immediate();
  if (reset) {
    console.error(
      `qkb: the index format changed (v${before} → v${SCHEMA_VERSION}); the index was reset.\n` +
        "     Run `qkb ingest && qkb embed` to rebuild it (watch mode does this on its own).",
    );
  }
}

/**
 * Build a `?,?,...` SQL IN-list placeholder string for `n` parameters.
 *
 * Shared helper for the several call sites that each need a dynamic IN-list
 * (results, filters/tags, storage's chunk deletes) — ported from db.py.
 */
export function placeholders(n: number): string {
  return Array(n).fill("?").join(",");
}

function createVectorTable(db: Database.Database, embeddingDim: number): void {
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(" +
      `chunk_id INTEGER PRIMARY KEY, embedding float[${embeddingDim}] distance_metric=cosine)`,
  );
}

/**
 * Drop and recreate `chunks_vec` at the given dimension.
 *
 * `chunks_vec` keeps whatever dimension it was first created with; a `vec0`
 * virtual table can't be altered in place. Used by a `--full` re-embed when
 * the configured embedding model/dimension changes, so the first insert at
 * the new dimension doesn't crash with a raw sqlite-vec error. All existing
 * vectors are discarded — the caller must re-embed every document afterward.
 */
export function rebuildVectorTable(db: Database.Database, embeddingDim: number): void {
  db.exec("DROP TABLE IF EXISTS chunks_vec");
  createVectorTable(db, embeddingDim);
}

/**
 * Return the dimension `chunks_vec` was created at, or null if it doesn't exist.
 *
 * Read authoritatively from the stored DDL rather than tracked state: a vec0
 * virtual table can't be altered in place, so whatever dimension is baked
 * into its `CREATE VIRTUAL TABLE` statement is the dimension inserts must
 * match. Used by `ingest_vault`'s `--full` path to decide whether a rebuild
 * is actually needed — only DROP/recreate when the dimension changed, so a
 * concurrent reader doesn't see an empty index for the whole run when the
 * dimension is unchanged.
 */
export function vectorTableDimension(db: Database.Database): number | null {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_vec'")
    .get() as { sql: string | null } | undefined;
  if (row === undefined || row.sql === null) {
    return null;
  }
  const match = row.sql.match(/float\[(\d+)\]/);
  if (match === null || match[1] === undefined) {
    return null;
  }
  return Number(match[1]);
}

/**
 * Open (creating if needed) the qkb SQLite database and ensure the schema
 * and vector table exist.
 *
 * Integer handling: this module does not enable `defaultSafeIntegers`, so
 * reads come back as plain JS `number` (chunk ids, dimensions) everywhere,
 * including from `chunks_vec`. Writing `chunk_id` into `chunks_vec` is the
 * one exception — as a vec0 virtual-table INTEGER PRIMARY KEY, it rejects a
 * plain `number` bound by better-sqlite3 (bound as REAL) and requires a
 * BigInt (e.g. `1n`) on insert; ordinary `documents`/`chunks` tables accept
 * plain numbers for INTEGER columns either way. Callers inserting into
 * `chunks_vec` must bind `chunk_id` as BigInt.
 */
export function connect(dbPath: string, embeddingDim: number): Database.Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  // nativeBinding() is undefined unless the installed addon does not fit
  // this Node; see ./native.ts.
  const db = new Database(dbPath, { nativeBinding: nativeBinding() });
  sqliteVec.load(db);
  db.pragma("foreign_keys = ON");
  // A long-running server reads while `qkb ingest`/`embed` (or the server's
  // own watch loop, on a second connection) writes. WAL lets readers and the
  // one writer proceed concurrently; busy_timeout makes a second writer wait
  // for the lock instead of failing at once with "database is locked".
  db.pragma("busy_timeout = 5000");
  if (dbPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  resetIfOutdated(db);
  db.exec(SCHEMA_SQL);
  addMissingColumns(db);
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION));
  createVectorTable(db, embeddingDim);
  return db;
}
