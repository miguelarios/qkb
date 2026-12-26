import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "../src/db/schema.js";
import { contentHash, metadataHash, Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import { chunkText } from "../src/ingest/chunker.js";
import type { ParsedNote } from "../src/types.js";
import { RESERVED_METADATA_KEY } from "../src/types.js";
import { type NoteOverrides, withProps } from "./helpers/note.js";

// Ports legacy/python/tests/test_storage.py — SQL/semantic parity with
// storage.py is what keeps the golden-query scores at 9/10 (see
// .superpowers/sdd/ts-task-7-brief.md).

const DIM = 8;

function makeNote(overrides: NoteOverrides = {}): ParsedNote {
  const base: ParsedNote = {
    id: "f47ac10b-58cc-4372-a567-0e02b2c3d401",
    type: "note",
    title: "Traefik Cert Renewal",
    effectiveDate: "2026-03-15",
    createdAt: "2026-03-15T10:00:00-06:00",
    tags: ["networking", "ssl"],
    extraMetadata: { status: "resolved" },
    body: "# Traefik\n\nRenewing certificates requires restarting the proxy container.",
    filePath: "02-Areas/Homelab/Traefik Cert Renewal.md",
  };
  return withProps(base, overrides, { context: "homelab-traefik", source: null });
}

/** Chunk + embed + upsert a note (test helper mirroring the pipeline) —
 * ports conftest.py's `ingest_one`. */
async function ingestOne(
  conn: Database.Database,
  provider: FakeProvider,
  note: ParsedNote,
): Promise<void> {
  const chunks = chunkText(note.body);
  const embeddings = await provider.embed(chunks.map((c) => c.text));
  new Storage(conn).upsert(note, contentHash(note.body), chunks, embeddings);
}

function count(conn: Database.Database, table: string): number {
  return (conn.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c;
}

describe("db/storage", () => {
  let conn: Database.Database;
  let provider: FakeProvider;

  beforeEach(() => {
    conn = connect(":memory:", DIM);
    provider = new FakeProvider(DIM);
  });

  afterEach(() => {
    conn.close();
  });

  it("upsert writes all tables", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);

    expect(count(conn, "documents")).toBe(1);
    expect(count(conn, "documents_fts")).toBe(1);
    expect(count(conn, "chunks")).toBeGreaterThanOrEqual(1);
    expect(count(conn, "chunks_vec")).toBeGreaterThanOrEqual(1);
    const tags = new Set(
      (conn.prepare("SELECT tag FROM tags").all() as { tag: string }[]).map((r) => r.tag),
    );
    expect(tags).toEqual(new Set(["networking", "ssl"]));
    const row = conn.prepare("SELECT value FROM metadata WHERE key='status'").get() as {
      value: string;
    };
    expect(row.value).toBe("resolved");
  });

  it("re-upsert replaces, not duplicates", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    await ingestOne(conn, provider, makeNote({ body: "# Traefik\n\nCompletely new body." }));

    expect(count(conn, "documents")).toBe(1);
    expect(count(conn, "documents_fts")).toBe(1);
    const orphans = (
      conn
        .prepare("SELECT COUNT(*) c FROM chunks_vec WHERE chunk_id NOT IN (SELECT id FROM chunks)")
        .get() as { c: number }
    ).c;
    expect(orphans).toBe(0);
  });

  it("delete removes everything", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    new Storage(conn).delete(note.id);

    for (const table of [
      "documents",
      "documents_fts",
      "chunks",
      "chunks_vec",
      "tags",
      "metadata",
    ]) {
      expect(count(conn, table), table).toBe(0);
    }
  });

  it("content hash roundtrips", async () => {
    const note = makeNote();
    const s = new Storage(conn);
    expect(s.getContentHash(note.id)).toBeNull();
    await ingestOne(conn, provider, note);
    expect(s.getContentHash(note.id)).toBe(contentHash(note.body));
  });

  it("checks embedding config", () => {
    const s = new Storage(conn);
    expect(s.checkEmbeddingConfig("fake-8d", 8)).toBe(true); // first call records
    expect(s.checkEmbeddingConfig("fake-8d", 8)).toBe(true); // same -> ok
    expect(s.checkEmbeddingConfig("other-model", 8)).toBe(false);
  });

  it("update_metadata_if_changed is a no-op when nothing changed", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    const beforeChanges = conn.prepare("SELECT total_changes() c").get() as { c: number };
    const beforeIndexedAt = (
      conn.prepare("SELECT indexed_at FROM documents WHERE id = ?").get(note.id) as {
        indexed_at: string;
      }
    ).indexed_at;

    const changed = s.updateMetadataIfChanged(note, contentHash(note.body));

    expect(changed).toBe(false);
    const afterChanges = conn.prepare("SELECT total_changes() c").get() as { c: number };
    expect(afterChanges.c).toBe(beforeChanges.c);
    const afterIndexedAt = (
      conn.prepare("SELECT indexed_at FROM documents WHERE id = ?").get(note.id) as {
        indexed_at: string;
      }
    ).indexed_at;
    expect(afterIndexedAt).toBe(beforeIndexedAt);
  });

  it("update_metadata_if_changed writes when metadata changed", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    const beforeChanges = (conn.prepare("SELECT total_changes() c").get() as { c: number }).c;
    const updated = makeNote({
      title: "Traefik Cert Renewal (updated)",
      tags: ["networking", "ssl", "renewed"],
    });

    const changed = s.updateMetadataIfChanged(updated, contentHash(updated.body));

    expect(changed).toBe(true);
    const afterChanges = (conn.prepare("SELECT total_changes() c").get() as { c: number }).c;
    expect(afterChanges).toBeGreaterThan(beforeChanges);
    const row = conn.prepare("SELECT title FROM documents WHERE id = ?").get(note.id) as {
      title: string;
    };
    expect(row.title).toBe("Traefik Cert Renewal (updated)");
    const tags = new Set(
      (
        conn.prepare("SELECT tag FROM tags WHERE document_id = ?").all(note.id) as {
          tag: string;
        }[]
      ).map((r) => r.tag),
    );
    expect(tags).toEqual(new Set(["networking", "ssl", "renewed"]));
    const ftsTitle = (
      conn.prepare("SELECT title FROM documents_fts WHERE doc_id = ?").get(note.id) as {
        title: string;
      }
    ).title;
    expect(ftsTitle).toBe("Traefik Cert Renewal (updated)");
  });

  it("metadata_hash distinguishes ambiguous tag splits", () => {
    const one = makeNote({ tags: ["a,b"] });
    const two = makeNote({ tags: ["a", "b"] });
    expect(metadataHash(one)).not.toBe(metadataHash(two));
  });

  it("metadata_hash distinguishes ambiguous extra_metadata splits", () => {
    const one = makeNote({ extraMetadata: { a: "b,c=d" } });
    const two = makeNote({ extraMetadata: { a: "b", c: "d" } });
    expect(metadataHash(one)).not.toBe(metadataHash(two));

    // Sanity check on the premise: confirm these two truly collide under a
    // naive comma/equals join, so the assertion above is a real regression
    // guard and not just two arbitrary distinct dicts.
    const naiveJoin = (m: Record<string, string>) =>
      Object.entries(m)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
    expect(naiveJoin(one.extraMetadata)).toBe(naiveJoin(two.extraMetadata));
  });

  it("update_metadata_if_changed applies an ambiguous tag edit", async () => {
    const note = makeNote({ tags: ["a", "b"] });
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    const edited = makeNote({ tags: ["a,b"] });

    const changed = s.updateMetadataIfChanged(edited, contentHash(edited.body));

    expect(changed).toBe(true);
    const tags = new Set(
      (
        conn.prepare("SELECT tag FROM tags WHERE document_id = ?").all(note.id) as {
          tag: string;
        }[]
      ).map((r) => r.tag),
    );
    expect(tags).toEqual(new Set(["a,b"]));
  });

  it("upsert filters the reserved metadata key directly", async () => {
    const note = makeNote({ extraMetadata: { [RESERVED_METADATA_KEY]: "injected-fake-hash" } });
    await expect(ingestOne(conn, provider, note)).resolves.not.toThrow();

    const stored = (
      conn
        .prepare("SELECT value FROM metadata WHERE document_id = ? AND key = ?")
        .get(note.id, RESERVED_METADATA_KEY) as { value: string }
    ).value;
    expect(stored).toBe(metadataHash(note));
    expect(stored).not.toBe("injected-fake-hash");
  });

  it("clear_content_hash forces the re-embed path", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    expect(s.getContentHash(note.id)).toBe(contentHash(note.body));

    s.clearContentHash(note.id);

    expect(s.getContentHash(note.id)).toBe("");
  });

  it("stats count documents and chunks", async () => {
    await ingestOne(conn, provider, makeNote());
    const st = new Storage(conn).stats();
    expect(st.documents).toBe(1);
    expect(st.chunks).toBeGreaterThanOrEqual(1);
  });

  it("fieldSummary: per declared field, how many notes carry it and its top values (list items counted separately)", async () => {
    await ingestOne(
      conn,
      provider,
      makeNote({
        id: "a1",
        filePath: "a.md",
        extraMetadata: { company: "Acme", people: "Alice Smith, Bob Jones" },
      }),
    );
    await ingestOne(
      conn,
      provider,
      makeNote({
        id: "b2",
        filePath: "b.md",
        extraMetadata: { company: "Acme", people: "Alice Smith" },
      }),
    );
    const rows = new Storage(conn).fieldSummary(
      { company: "Employer", people: "", missing: "x" },
      5,
      ["people"],
    );
    expect(rows).toEqual([
      {
        field: "company",
        description: "Employer",
        siblings: false,
        documents: 2,
        top_values: [{ value: "Acme", count: 2 }],
      },
      {
        field: "people",
        description: "",
        siblings: true,
        documents: 2,
        top_values: [
          { value: "Alice Smith", count: 2 },
          { value: "Bob Jones", count: 1 },
        ],
      },
      { field: "missing", description: "x", siblings: false, documents: 0, top_values: [] },
    ]);
  });

  it("all_metadata_hashes returns stored hashes", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);

    const hashes = s.allMetadataHashes();

    expect(hashes).toEqual({ [note.id]: metadataHash(note, "Notes") });
    expect(hashes[note.id]).toBe(s.getMetadataHash(note.id));
  });

  it("update_metadata_if_changed uses the precomputed hash without a SELECT", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    const metaHashes = s.allMetadataHashes();
    const beforeChanges = (conn.prepare("SELECT total_changes() c").get() as { c: number }).c;

    const spy = vi.spyOn(s, "getMetadataHash");
    const changed = s.updateMetadataIfChanged(
      note,
      contentHash(note.body),
      metaHashes[note.id] ?? null,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(changed).toBe(false);
    const afterChanges = (conn.prepare("SELECT total_changes() c").get() as { c: number }).c;
    expect(afterChanges).toBe(beforeChanges);
    spy.mockRestore();
  });

  it("stored_embedding_config roundtrips", () => {
    const s = new Storage(conn);
    expect(s.storedEmbeddingConfig()).toBeNull(); // fresh DB: nothing committed
    s.commitEmbeddingConfig("fake-8d", 8);
    expect(s.storedEmbeddingConfig()).toEqual(["fake-8d", 8]);
  });

  it("pending_chunks / write_vectors resume correctly", async () => {
    const note = makeNote();
    const chunks = chunkText(note.body);
    const s = new Storage(conn);
    // Structural-only upsert: no embeddings yet.
    s.upsert(note, contentHash(note.body), chunks, null);

    const pending = s.pendingChunks();
    expect(pending.length).toBe(chunks.length);
    expect(count(conn, "chunks_vec")).toBe(0);

    const embeddings = await provider.embed(pending.map(([, text]) => text));
    const rows = pending.map(([id, text], i): [number, string, number[]] => [
      id,
      text,
      embeddings[i] as number[],
    ]);
    expect(s.writeVectors(rows)).toBe(chunks.length);

    expect(s.pendingChunks()).toEqual([]);
    expect(count(conn, "chunks_vec")).toBe(chunks.length);
  });

  it("write_vectors skips chunks another connection embedded meanwhile", async () => {
    const chunks = [0, 1, 2].map((index) => ({ index, text: `text ${index}`, tokenCount: 1 }));
    const note = makeNote();
    const dir = mkdtempSync(join(tmpdir(), "qkb-embed-race-"));
    const conn = connect(join(dir, "t.db"), DIM);
    const otherConn = connect(join(dir, "t.db"), DIM);
    try {
      const s = new Storage(conn);
      s.upsert(note, contentHash(note.body), chunks, null);
      const other = new Storage(otherConn);
      // Both read the same work list before either writes.
      const embed = async (pending: [number, string][]) => {
        const vectors = await provider.embed(pending.map(([, text]) => text));
        return pending.map(([id, text], i): [number, string, number[]] => [
          id,
          text,
          vectors[i] as number[],
        ]);
      };
      const mine = await embed(s.pendingChunks());
      const theirs = await embed(other.pendingChunks());

      expect(other.writeVectors(theirs.slice(0, 2))).toBe(2);
      expect(s.writeVectors(mine)).toBe(1); // only the one still missing
      expect(other.writeVectors(theirs)).toBe(0);
      expect(s.pendingChunks()).toEqual([]);
      expect(count(conn, "chunks_vec")).toBe(3);
    } finally {
      otherConn.close();
      conn.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mark/clear/isIngestInProgress roundtrip", () => {
    const s = new Storage(conn);
    expect(s.isIngestInProgress()).toBe(false);
    s.markIngestInProgress();
    expect(s.isIngestInProgress()).toBe(true);
    s.clearIngestInProgress();
    expect(s.isIngestInProgress()).toBe(false);
  });

  it("indexed_paths maps file_path to id", async () => {
    const note = makeNote();
    await ingestOne(conn, provider, note);
    const s = new Storage(conn);
    expect(s.indexedPaths()).toEqual({ [note.filePath]: note.id });
  });

  it("looks up the vectors it deletes instead of reading the whole vector table", async () => {
    const chunks = [0, 1, 2].map((index) => ({ index, text: `text ${index}`, tokenCount: 1 }));
    const vectors = await provider.embed(chunks.map((c) => c.text));
    const s = new Storage(conn);
    const write = (n: ParsedNote) => s.upsert(n, contentHash(n.body), chunks, vectors);
    const [a, b, c] = ["a", "b", "c"].map((id) => makeNote({ id, filePath: `${id}.md` })) as [
      ParsedNote,
      ParsedNote,
      ParsedNote,
    ];
    for (const n of [a, b, c]) write(n);

    const spy = vi.spyOn(conn, "prepare");
    const fresh = new Storage(conn);
    fresh.upsert(a, contentHash("edited"), chunks, vectors);
    fresh.updateMetadataIfChanged({ ...b, fields: { author: "Alice Smith" } }, contentHash(b.body));
    fresh.delete("c");
    const deletes = spy.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.startsWith("DELETE FROM chunks_vec"));
    spy.mockRestore();

    const plan = (sql: string) =>
      conn
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array(sql.split("?").length - 1).fill(1n))
        .map((r) => (r as { detail: string }).detail);
    expect(deletes.length).toBeGreaterThan(0);
    const wholeTable = plan("DELETE FROM chunks_vec");
    for (const sql of deletes) expect(plan(sql)).not.toEqual(wholeTable);
    const left = conn
      .prepare("SELECT c.document_id FROM chunks_vec v JOIN chunks c ON c.id = v.chunk_id")
      .pluck();
    expect(left.all()).toEqual(["a", "a", "a"]);
    expect(count(conn, "chunks_vec")).toBe(3);
  });

  describe("finding a note's FTS row", () => {
    const chunk = { index: 0, text: "text", tokenCount: 1 };
    const note = (id: string, title = id) => makeNote({ id, title, filePath: `${id}.md` });
    const write = (s: Storage, n: ParsedNote) => s.upsert(n, contentHash(n.body), [chunk]);

    /** What an older qkb does to an existing note: it replaces the FTS row
     * and knows nothing of `documents.fts_rowid`. */
    function olderQkbRewrites(id: string): void {
      conn.prepare("DELETE FROM documents_fts WHERE doc_id = ?").run(id);
      conn
        .prepare("INSERT INTO documents_fts (title, body, doc_id) VALUES (?,?,?)")
        .run(id, id, id);
    }

    function ftsRows(): Record<string, string> {
      const rows = conn.prepare("SELECT doc_id, title FROM documents_fts ORDER BY rowid").all() as {
        doc_id: string;
        title: string;
      }[];
      expect(rows.length).toBe(new Set(rows.map((r) => r.doc_id)).size); // one row per note
      return Object.fromEntries(rows.map((r) => [r.doc_id, r.title]));
    }

    /** Notes whose `fts_rowid` is not their FTS row. */
    function wrongRowids(): string[] {
      const rows = conn
        .prepare(
          "SELECT id FROM documents WHERE fts_rowid IS NOT " +
            "(SELECT rowid FROM documents_fts WHERE doc_id = documents.id)",
        )
        .all() as { id: string }[];
      return rows.map((r) => r.id);
    }

    /** Runs `fn` with a fresh Storage and returns the FTS deletes it ran
     * that read the whole table instead of looking up a rowid. */
    function scanningDeletes(fn: (s: Storage) => void): string[] {
      const spy = vi.spyOn(conn, "prepare");
      fn(new Storage(conn));
      const deletes = spy.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => sql.startsWith("DELETE FROM documents_fts"));
      spy.mockRestore();
      return deletes.filter((sql) => {
        const plan = conn
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array(sql.split("?").length - 1).fill(1n)) as { detail: string }[];
        return !plan.some((r) => r.detail.includes("INDEX 0:="));
      });
    }

    it("never scans the FTS table to write or delete a note", () => {
      const scans = scanningDeletes((s) => {
        for (const id of ["a", "b", "c"]) write(s, note(id));
        write(s, note("a", "a2"));
        s.updateMetadataIfChanged(note("b", "b2"), contentHash(note("b").body));
        s.delete("c");
        s.delete("never-indexed");
      });
      expect(scans).toEqual([]);
      expect(ftsRows()).toEqual({ a: "a2", b: "b2" });
      expect(wrongRowids()).toEqual([]);
    });

    it("scans once for an index from before fts_rowid, then not again", () => {
      const dir = mkdtempSync(join(tmpdir(), "qkb-fts-rowid-"));
      conn.close();
      conn = connect(join(dir, "qkb.db"), DIM);
      try {
        for (const id of ["a", "b", "c"]) write(new Storage(conn), note(id));
        conn.exec("ALTER TABLE documents DROP COLUMN fts_rowid");
        conn.close();
        conn = connect(join(dir, "qkb.db"), DIM);
        expect(wrongRowids()).toEqual(["a", "b", "c"]); // opening alone writes nothing

        expect(scanningDeletes((s) => write(s, note("b", "b2")))).toHaveLength(1);
        expect(wrongRowids()).toEqual([]);
        const scans = scanningDeletes((s) => {
          write(s, note("a", "a2"));
          s.delete("c");
        });
        expect(scans).toEqual([]);
        expect(ftsRows()).toEqual({ a: "a2", b: "b2" });
      } finally {
        conn.close();
        rmSync(dir, { recursive: true, force: true });
        conn = connect(":memory:", DIM);
      }
    });

    it("does not delete another note's row when an older qkb left the rowid stale", () => {
      const s = new Storage(conn);
      for (const id of ["a", "b", "c"]) write(s, note(id));
      s.delete("b");
      // FTS5 reuses freed rowids: c moves to 2, a to 3, c to 4.
      for (const id of ["c", "a", "c"]) olderQkbRewrites(id);
      const hint = conn.prepare("SELECT fts_rowid r FROM documents WHERE id = 'c'").get() as {
        r: number;
      };
      const owner = conn
        .prepare("SELECT doc_id FROM documents_fts WHERE rowid = ?")
        .get(BigInt(hint.r));
      expect(owner).toEqual({ doc_id: "a" });

      write(s, note("c", "c2"));
      expect(ftsRows()).toEqual({ a: "a", c: "c2" });
      expect(wrongRowids()).toEqual([]);
      olderQkbRewrites("a");
      s.delete("a");
      expect(ftsRows()).toEqual({ c: "c2" });
    });

    it("a metadata update survives another process writing at the same time", () => {
      const dir = mkdtempSync(join(tmpdir(), "qkb-fts-lock-"));
      const db = connect(join(dir, "qkb.db"), DIM);
      const other = connect(join(dir, "qkb.db"), DIM);
      other.pragma("busy_timeout = 0");
      try {
        write(new Storage(db), note("a"));
        // The other process tries to commit right after this one's first read.
        const prepare = db.prepare.bind(db);
        const refused: unknown[] = [];
        vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
          if (sql.startsWith("DELETE FROM documents_fts")) {
            try {
              other.exec("INSERT INTO embedding_config (key, value) VALUES ('k', 'v')");
            } catch (e) {
              refused.push((e as { code: string }).code);
            }
          }
          return prepare(sql);
        });
        const changed = note("a", "a2");
        expect(new Storage(db).updateMetadataIfChanged(changed, contentHash(changed.body))).toBe(
          true,
        );
        expect(refused).toEqual(["SQLITE_BUSY"]);
      } finally {
        db.close();
        other.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps rowids across VACUUM", () => {
      const s = new Storage(conn);
      for (const id of ["a", "b", "c", "d"]) write(s, note(id));
      s.delete("a"); // a gap VACUUM would close if it renumbered
      s.delete("c");
      conn.exec("VACUUM");
      expect(wrongRowids()).toEqual([]);
      expect(scanningDeletes((st) => write(st, note("b", "b2")))).toEqual([]);
      expect(ftsRows()).toEqual({ b: "b2", d: "d" });
    });
  });
});
