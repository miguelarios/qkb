import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FTS_WEIGHTS } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { contentHash, Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import { chunkText } from "../src/ingest/chunker.js";
import { firstMatchLine, LARGE_BODY_BYTES, sanitizeQuery, searchBm25 } from "../src/search/bm25.js";
import { Filters } from "../src/search/filters.js";
import type { ParsedNote } from "../src/types.js";
import { type NoteOverrides, withProps } from "./helpers/note.js";

// Ports legacy/python/tests/test_bm25.py — weighted bm25(documents_fts,
// 5,3,2,1,0.5), FTS5 MATCH query escaping, filter application, candidate
// cap. Ranking parity here feeds directly into Task 13's RRF fusion, so the
// SQL and weights must be identical to bm25.py, not just "close enough".

const DIM = 8;
const W = { ...DEFAULT_FTS_WEIGHTS };

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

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

/** Ports test_bm25.py's `seed` helper. */
async function seed(conn: Database.Database, provider: FakeProvider): Promise<void> {
  await ingestOne(
    conn,
    provider,
    makeNote({
      id: ID_A,
      title: "Traefik Cert Renewal",
      context: "homelab-traefik",
      body: "Renewing certificates requires restarting the proxy.",
    }),
  );
  await ingestOne(
    conn,
    provider,
    makeNote({
      id: ID_B,
      title: "Grocery List",
      context: "personal",
      tags: ["errands"],
      filePath: "00-Inbox/Grocery List.md",
      body: "Milk, eggs, bread. Also look at traefik dashboard sometime.",
    }),
  );
}

describe("search/bm25", () => {
  describe("sanitizeQuery", () => {
    it("wraps each word token in double quotes, dropping punctuation/operators", () => {
      expect(sanitizeQuery('traefik AND "cert')).toBe('"traefik" "AND" "cert"');
    });

    it("returns empty string when no word tokens are present", () => {
      expect(sanitizeQuery("!!!")).toBe("");
    });

    // Fix round 1 (reviewer flag): verify tokenization is byte-identical to
    // CPython's `re.findall(r"\w+", query, flags=re.UNICODE)` for exactly the
    // character classes the reviewer named — combining marks (Mn/Mc) and
    // connector punctuation (Pc) — plus NFD-normalized text. Expected values
    // below are the literal output of `python3 -c "import re; ..."` probes
    // against CPython 3.14 (see ts-task-11-report.md "Fix round 1" for the
    // full probe transcript), not hand-derived — CPython's `\w` does NOT
    // extend to Mn/Mc or to Pc characters other than ASCII `_`, so it
    // excludes combining marks and connector punctuation exactly as
    // `[\p{L}\p{N}_]+` does.
    it("NFD-decomposed accents: combining mark (Mn) breaks the run, is dropped", () => {
      // "café" as NFD: c,a,f,e + COMBINING ACUTE ACCENT (U+0301, category Mn).
      // Python: re.findall(r"\w+", "café") == ["cafe"] (accent dropped,
      // "cafe" NOT split at the combining mark's position since it simply
      // isn't part of any run).
      const nfdCafe = "café".normalize("NFD");
      expect(sanitizeQuery(nfdCafe)).toBe('"cafe"');
    });

    it("Devanagari word: Mc/Mn matras and virama break the run into single-letter tokens", () => {
      // "हिन्दी" (Devanagari "Hindi"): Lo,Mc,Lo,Mn,Lo,Mc. Python:
      // re.findall(r"\w+", "हिन्दी") == ["ह", "न", "द"] — the three Lo
      // (letter) codepoints each isolated by a following Mc/Mn character.
      expect(sanitizeQuery("हिन्दी")).toBe('"ह" "न" "द"');
    });

    it("connector punctuation other than ASCII underscore (Pc, U+203F) splits the run", () => {
      // U+203F UNDERTIE is category Pc but is NOT \w in CPython. Python:
      // re.findall(r"\w+", "a‿b") == ["a", "b"].
      expect(sanitizeQuery("a‿b")).toBe('"a" "b"');
    });

    it("ASCII underscore (also Pc) does NOT split the run", () => {
      // Python: re.findall(r"\w+", "a_b") == ["a_b"] — underscore is \w by
      // the explicit `|| ch == '_'` in CPython's word-char test, not because
      // it's Pc (other Pc chars, per the case above, are excluded).
      expect(sanitizeQuery("a_b")).toBe('"a_b"');
    });
  });

  describe("searchBm25", () => {
    let conn: Database.Database;
    let provider: FakeProvider;

    beforeEach(() => {
      conn = connect(":memory:", DIM);
      provider = new FakeProvider(DIM);
    });

    afterEach(() => {
      conn.close();
    });

    it("title match outranks body mention", async () => {
      await seed(conn, provider);
      const results = searchBm25(conn, "traefik", new Filters(), 10, W);
      expect(results.map((r) => r[0])[0]).toBe(ID_A); // title hit ranks first
      expect(results).toHaveLength(2); // body mention still found
      expect(results[0]?.[1]).toBeGreaterThan(results[1]?.[1] as number); // higher score = better
    });

    it("filters restrict results", async () => {
      await seed(conn, provider);
      const results = searchBm25(conn, "traefik", new Filters({ context: "personal" }), 10, W);
      expect(results.map((r) => r[0])).toEqual([ID_B]);
    });

    it("empty query returns nothing", async () => {
      await seed(conn, provider);
      expect(searchBm25(conn, "???", new Filters(), 10, W)).toEqual([]);
    });

    it("partial date_from filter restricts real search results (deferred from Task 10)", async () => {
      await ingestOne(
        conn,
        provider,
        makeNote({
          id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          title: "Old Traefik Note",
          context: "homelab-traefik",
          effectiveDate: "2025-06-01",
          filePath: "02-Areas/Homelab/Old Traefik Note.md",
          body: "Renewing certificates requires restarting the proxy.",
        }),
      );
      await ingestOne(
        conn,
        provider,
        makeNote({
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          title: "New Traefik Note",
          context: "homelab-traefik",
          effectiveDate: "2026-03-15",
          filePath: "02-Areas/Homelab/New Traefik Note.md",
          body: "Renewing certificates requires restarting the proxy.",
        }),
      );
      const results = searchBm25(conn, "traefik", new Filters({ dateFrom: "2026" }), 10, W);
      expect(results.map((r) => r[0])).toEqual(["dddddddd-dddd-4ddd-8ddd-dddddddddddd"]);
    });

    it("respects the candidate/limit cap", async () => {
      for (let i = 0; i < 5; i++) {
        const id = `11111111-1111-4111-8111-11111111111${i}`;
        await ingestOne(
          conn,
          provider,
          makeNote({
            id,
            title: `Traefik Note ${i}`,
            filePath: `02-Areas/Homelab/Traefik Note ${i}.md`,
            body: "Renewing certificates requires restarting the proxy.",
          }),
        );
      }
      const results = searchBm25(conn, "traefik", new Filters(), 3, W);
      expect(results).toHaveLength(3);
    });

    describe("snippets", () => {
      const add = (id: string, title: string, body: string) =>
        ingestOne(conn, provider, makeNote({ id, title, body, filePath: `${id}.md` }));
      const snippets = (query: string, limit = 10) =>
        new Map(searchBm25(conn, query, new Filters(), limit, W).map(([id, , s]) => [id, s]));
      /** What FTS5's snippet() gives for one note, asked for on its own. */
      const native = (query: string, id: string) =>
        conn
          .prepare(
            `SELECT snippet(documents_fts, 6, '\u0001', '\u0002', '…', 12)
             FROM documents_fts WHERE documents_fts MATCH ? AND doc_id = ?`,
          )
          .pluck()
          .get(sanitizeQuery(query), id);
      const filler = (chars: number) =>
        "Plain words about nothing much.\n".repeat(Math.ceil(chars / 32));

      it("ranks before building snippets, not in one query", async () => {
        await seed(conn, provider);
        const prepare = vi.spyOn(conn, "prepare");
        searchBm25(conn, "traefik", new Filters(), 1, W);
        const ranked = prepare.mock.calls.map(([sql]) => sql).filter((s) => s.includes("bm25("));
        expect(ranked).toHaveLength(1);
        expect(ranked[0]).not.toContain("snippet(");
      });

      it("gives each note its own snippet", async () => {
        await add("n1", "One", "The alpha proxy is first.");
        await add("n2", "Two", "The beta proxy is second.");
        await add("n3", "Three", "The gamma proxy is third.");
        const got = snippets("proxy");
        expect(got.get("n1")).toBe("The alpha \u0001proxy\u0002 is first.");
        expect(got.get("n2")).toBe("The beta \u0001proxy\u0002 is second.");
        expect(got.get("n3")).toBe("The gamma \u0001proxy\u0002 is third.");
      });

      it("matches FTS5's snippet() up to the large-note limit", async () => {
        const body = `${filler(LARGE_BODY_BYTES)}`.slice(0, LARGE_BODY_BYTES - 40);
        await add("n1", "One", `${body}\nthe proxy and foo_bar`);
        for (const q of ["proxy", "foo_bar proxy", "words"]) {
          expect(snippets(q).get("n1")).toBe(native(q, "n1"));
        }
      });

      it("runs snippet() on a large note only when it has few hits", async () => {
        await add("n1", "One", `${filler(LARGE_BODY_BYTES)}the proxy`);
        const prepare = vi.spyOn(conn, "prepare");
        const used = (query: string) => {
          prepare.mockClear();
          const got = snippets(query).get("n1");
          expect(got).toBe(native(query, "n1"));
          const sql = prepare.mock.calls.map(([q]) => q).slice(0, -1); // not native()'s
          return {
            snippet: sql.some((q) => q.startsWith("SELECT snippet(")),
            body: sql.some((q) => q.startsWith("SELECT body")),
          };
        };
        expect(used("proxy")).toEqual({ snippet: true, body: false });
        // "plain" is in every line.
        expect(used("plain")).toEqual({ snippet: false, body: true });
        expect(used("plain proxy")).toEqual({ snippet: false, body: true });
      });

      it("marks real hits in a large note, wherever they are", async () => {
        const text = filler(LARGE_BODY_BYTES);
        const lines = {
          stem: "She was running\nto the station",
          phrase: "set foo_bar here",
          accent: "au café du coin",
          cjk: "会议记录。服务器备份",
          emoji: "🎉 party 🎉 time",
        };
        await add("n1", "One", `${text}${Object.values(lines).join(`\n${text}`)}\n${text}`);
        const marked = (q: string) => snippets(q).get("n1") ?? "";
        expect(marked("runs")).toContain("\u0001running\u0002");
        expect(firstMatchLine(marked("runs"))).toContain("She was running");
        expect(marked("foo_bar")).toContain("set \u0001foo_bar\u0002 here");
        expect(marked("CAFE")).toContain("\u0001café\u0002");
        expect(marked("服务器备份")).toContain("\u0001服务器备份\u0002");
        expect(marked("party")).toContain("🎉 \u0001party\u0002 🎉");
        for (const q of ["runs", "foo_bar", "party"]) {
          expect(marked(q)).toMatch(/^….*…$/s); // cut on both sides
        }
      });

      it("prefers the part of a large note with the most query words", async () => {
        const text = filler(LARGE_BODY_BYTES);
        await add("n1", "One", `proxy\n${text}backup of the proxy server\n${text}server`);
        expect(snippets("proxy backup server").get("n1")).toContain(
          "\u0001backup\u0002 of the \u0001proxy\u0002 \u0001server\u0002",
        );
      });

      it("counts query words, not spellings, when choosing a passage", async () => {
        const text = filler(LARGE_BODY_BYTES);
        const passages = [
          "run running runs in the park",
          "the server was running fine",
          "cafe café cafés here",
          "cafe menu",
        ];
        await add("n1", "One", `${text}\n${passages.join(`\n${text}\n`)}\n${text}`);
        expect(snippets("running server").get("n1")).toContain(
          "the \u0001server\u0002 was \u0001running\u0002 fine",
        );
        expect(snippets("cafe menu").get("n1")).toContain("\u0001cafe\u0002 \u0001menu\u0002");
      });

      it("gives FTS5's own snippet for a large note with many hits", async () => {
        // Just over the limit: FTS5's own snippet(), to compare with, is slow.
        const text = "Plain words about nothing much, in lines of a certain length.\n".repeat(48);
        const passages = [
          "The server was running. It runs: a foo_bar, foo-bar baz.",
          "One proxy, then another proxy and the backup server",
          "Backup plan. The proxy is behind the server, see http://example.com/a.b?c=d here",
          "Café menus\u00a0and cafe\u0301 menu？会议记录。服务器 备份，会议！",
          "हिन्दी में लिखा 🎉 party 🎉 time. 🧠 🤖 robot 🥳 dance",
          "foo_bar_foo bar foo_bar_baz: bar baz_foo",
        ];
        const body = Array.from({ length: 24 }, (_, i) => passages[i % 6] + text).join("\n");
        await add("n1", "One", `Start plain. ${body}\nlast proxy`);
        const queries = [
          ...["proxy", "server", "running server", "foo_bar", "foo foo_bar baz", "cafe menu"],
          ...["proxy backup server", "proxy proxy backup", "会议 备份", "हिन्दी", "party time"],
          ...["last proxy", "a b c d", "plain plain", "start", "robot", "🤖 dance"],
          ...[
            "bar foo_bar",
            "foo_bar bar",
            "foo_bar bar_foo",
            "foo_bar_foo foo",
            "bar_baz baz foo",
          ],
        ];
        for (const q of queries) {
          // On their own most have few hits; with "plain" they all have many.
          for (const query of [q, `${q} plain`]) {
            expect(snippets(query).get("n1"), query).toBe(native(query, "n1"));
          }
        }
      });

      it("opens with the first words when a large note matches only by title", async () => {
        await add("n1", "Traefik", filler(2 * LARGE_BODY_BYTES));
        expect(snippets("traefik").get("n1")).toBe(native("traefik", "n1"));
      });

      it("reads snippets from the index state it ranked", async () => {
        const dir = mkdtempSync(join(tmpdir(), "qkb-bm25-"));
        const reader = connect(join(dir, "index.db"), DIM);
        const writer = connect(join(dir, "index.db"), DIM);
        try {
          await ingestOne(reader, provider, makeNote({ id: ID_A, body: "The proxy." }));
          const prepare = reader.prepare.bind(reader);
          vi.spyOn(reader, "prepare").mockImplementation((sql: string) => {
            // The first statement after ranking: the note goes away under it.
            if (sql.includes("snippet(")) writer.exec("DELETE FROM documents_fts");
            return prepare(sql);
          });
          const got = searchBm25(reader, "proxy", new Filters(), 10, W);
          expect(got.map((r) => r[2])).toEqual(["The \u0001proxy\u0002."]);
          expect(writer.prepare("SELECT count(*) FROM documents_fts").pluck().get()).toBe(0);
        } finally {
          reader.close();
          writer.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it("works on a read-only connection and leaves the index as it was", async () => {
        const dir = mkdtempSync(join(tmpdir(), "qkb-bm25-"));
        const writer = connect(join(dir, "index.db"), DIM);
        const reader = new Database(join(dir, "index.db"), { readonly: true });
        try {
          const body = `${filler(LARGE_BODY_BYTES)}the proxy`;
          await ingestOne(writer, provider, makeNote({ id: ID_A, body }));
          const tables = () => writer.prepare("SELECT * FROM sqlite_master").all();
          const before = tables();
          for (const conn of [reader, writer]) {
            const [found] = searchBm25(conn, "plain proxy", new Filters(), 10, W);
            expect(found?.[2]).toContain("\u0001proxy\u0002");
          }
          expect(tables()).toEqual(before);
        } finally {
          reader.close();
          writer.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });
});
