import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect, rebuildVectorTable } from "../src/db/schema.js";
import { Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import { embedPending, ingestVault } from "../src/ingest/pipeline.js";

// An edited note keeps the vectors of the chunks whose embedded text did not
// change; only the others go back to the model.

const DIM = 8;

/** Records every text it embeds. `salt` stands for another model: the same
 * text gets another vector. */
class RecordingProvider extends FakeProvider {
  texts: string[] = [];

  constructor(
    dimension = DIM,
    private readonly salt = "",
  ) {
    super(dimension);
  }

  override get modelName(): string {
    return `recording${this.salt}`;
  }

  override async embed(texts: string[]): Promise<number[][]> {
    this.texts.push(...texts);
    return super.embed(texts.map((t) => this.salt + t));
  }
}

/** A section that is exactly one chunk at the 50-token target used below. */
function section(name: string): string {
  return `# ${name}\n\n${`${name} notes about the backup plan. `.repeat(6).trim()}`;
}

const SECTIONS = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map(section);

/** Every chunk with its vector bytes, without the ids. */
function dump(conn: Database.Database): unknown[] {
  return conn
    .prepare(
      "SELECT c.document_id, c.chunk_index, c.chunk_text, c.chunk_source, c.token_count, " +
        "c.start_line, c.end_line, hex(v.embedding) AS vector " +
        "FROM chunks c LEFT JOIN chunks_vec v ON v.chunk_id = c.id " +
        "ORDER BY c.document_id, c.chunk_index",
    )
    .all();
}

function vectorCount(conn: Database.Database): number {
  return (conn.prepare("SELECT COUNT(*) c FROM chunks_vec").get() as { c: number }).c;
}

describe("vector reuse on re-ingest", () => {
  let dir: string;
  let cfg: Config;
  let conn: Database.Database;
  let provider: RecordingProvider;

  function write(sections: string[], author = "Alice Smith"): void {
    writeFileSync(
      join(cfg.vaultPath, "log.md"),
      `---\nid: 11111111-1111-4111-8111-111111111111\ndate: 2026-01-01\nauthor: ${author}\n---\n${sections.join("\n\n")}\n`,
    );
  }

  /** One `qkb ingest` + `qkb embed`; returns the texts sent to the model. */
  async function reindex(p = provider): Promise<string[]> {
    p.texts = [];
    await ingestVault(conn, cfg);
    await embedPending(conn, cfg, p);
    return p.texts;
  }

  /** The index must be what a fresh one would hold, with no vector left over. */
  async function expectLikeFresh(p = provider): Promise<void> {
    const fresh = connect(":memory:", p.dimension);
    await ingestVault(fresh, cfg);
    await embedPending(fresh, cfg, p);
    expect(dump(conn)).toEqual(dump(fresh));
    expect(vectorCount(conn)).toBe(vectorCount(fresh));
    fresh.close();
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "qkb-reuse-"));
    mkdirSync(join(dir, "vault"));
    cfg = {
      ...loadConfig(join(dir, "none.yaml")),
      vaultPath: join(dir, "vault"),
      dbPath: join(dir, "qkb.db"),
      chunkTargetTokens: 50,
      chunkOverlapPercent: 0,
      fields: { author: "who wrote it" },
    };
    conn = connect(cfg.dbPath, DIM);
    provider = new RecordingProvider();
    write(SECTIONS);
    expect(await reindex()).toHaveLength(5);
  });

  afterEach(() => {
    conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("embeds only the chunk an edit touched", async () => {
    write(SECTIONS.map((s, i) => (i === 2 ? s.replace("plan", "schedule") : s)));
    const sent = await reindex();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Charlie notes about the backup schedule");
    await expectLikeFresh();
  });

  it("follows chunks that moved, and leaves their rows in chunks_vec alone", async () => {
    const ids = () =>
      new Map(
        (
          conn.prepare("SELECT chunk_text, id FROM chunks").all() as {
            chunk_text: string;
            id: number;
          }[]
        ).map((r) => [r.chunk_text, r.id]),
      );
    const before = ids();
    write([section("Intro"), ...[...SECTIONS].reverse()]);
    expect(await reindex()).toHaveLength(1);
    const after = ids();
    for (const [text, id] of before) expect(after.get(text)).toBe(id);
    await expectLikeFresh();
  });

  it("replaces every vector on ingest --full + embed", async () => {
    // Same model name, other vectors: a changed doc_template or new weights,
    // which the index cannot see.
    const next = new RecordingProvider(DIM, "v2");
    Object.defineProperty(next, "modelName", { value: provider.modelName });
    await ingestVault(conn, cfg, { full: true });
    expect(vectorCount(conn)).toBe(0);
    expect(await embedPending(conn, cfg, next)).toBe(5);
    expect(next.texts).toHaveLength(5);
    await expectLikeFresh(next);
  });

  /** `embed` with batches of 2, during whose first model call `change` runs
   * on a second connection, as another process would. */
  async function embedDuring(change: (other: Database.Database) => Promise<unknown>) {
    const embed = provider.embed.bind(provider);
    let calls = 0;
    provider.embed = async (texts) => {
      const vectors = await embed(texts);
      if (calls++ === 0) {
        const other = connect(cfg.dbPath, DIM);
        await change(other);
        other.close();
      }
      return vectors;
    };
    const progress: [number, number][] = [];
    const written = await embedPending(conn, cfg, provider, {
      batchSize: 2,
      onProgress: (done, total) => progress.push([done, total]),
    });
    provider.embed = embed;
    return { written, progress };
  }

  it("stores no vector for a declared field that changed while embedding", async () => {
    await ingestVault(conn, cfg, { full: true });
    const { written, progress } = await embedDuring((other) => {
      write(SECTIONS, "Bob Jones"); // same chunk ids, other text to embed
      return ingestVault(other, cfg);
    });
    expect(vectorCount(conn)).toBe(0);
    expect(written).toBe(0);
    expect(progress).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ]);
    expect(await reindex()).toHaveLength(5); // all still pending
    await expectLikeFresh();
  });

  it("stores no vector for a chunk that went away while embedding", async () => {
    await ingestVault(conn, cfg, { full: true });
    const { written } = await embedDuring((other) => {
      write([section("Intro"), ...SECTIONS.slice(1)]); // Alpha is replaced
      return ingestVault(other, cfg);
    });
    expect(vectorCount(conn)).toBe(4); // no orphan
    expect(written).toBe(4);
    expect(await reindex()).toEqual([expect.stringContaining("Intro notes")]);
    await expectLikeFresh();
  });

  it("shrinks to one chunk and grows back", async () => {
    write(SECTIONS.slice(0, 1));
    expect(await reindex()).toEqual([]);
    expect(vectorCount(conn)).toBe(1);
    await expectLikeFresh();
    write(SECTIONS);
    expect(await reindex()).toHaveLength(4);
    await expectLikeFresh();
  });

  it("handles repeated chunk texts", async () => {
    const [a, b] = SECTIONS as [string, string];
    write([a, b, a, a]);
    expect(await reindex()).toEqual([]); // two more copies of a known text
    await expectLikeFresh();
    write([b, a, b]);
    expect(await reindex()).toEqual([]);
    await expectLikeFresh();
  });

  it("leaves a chunk that had no vector yet pending", async () => {
    const extra = [section("Foxtrot"), section("Golf")];
    write([...SECTIONS, ...extra]);
    await ingestVault(conn, cfg); // no embed: two chunks are pending
    write([section("Intro"), ...SECTIONS, ...extra]);
    expect(await reindex()).toHaveLength(3);
    await expectLikeFresh();
  });

  it("does not reuse vectors when a declared field changed along with the body", async () => {
    write([...SECTIONS, section("Foxtrot")], "Bob Jones");
    const sent = await reindex();
    expect(sent).toHaveLength(6);
    expect(sent.every((t) => t.startsWith("author: Bob Jones\n\n"))).toBe(true);
    await expectLikeFresh();
  });

  it("does not reuse vectors while an inline --full re-embed is unfinished", async () => {
    new Storage(conn).markIngestInProgress();
    write([section("Intro"), ...SECTIONS]);
    await ingestVault(conn, cfg);
    expect(vectorCount(conn)).toBe(0);
  });

  it("replaces every vector on embed --full after an edit under a new model", async () => {
    write([section("Intro"), ...SECTIONS]);
    await ingestVault(conn, cfg); // carries over the old model's vectors
    const next = new RecordingProvider(DIM, "v2");
    await expect(embedPending(conn, cfg, next)).rejects.toThrow("--full");
    await embedPending(conn, cfg, next, { full: true });
    expect(next.texts).toHaveLength(6);
    await expectLikeFresh(next);
  });

  it("replaces every vector on an inline --full", async () => {
    const next = new RecordingProvider(DIM, "v2");
    await ingestVault(conn, cfg, { full: true, provider: next });
    expect(next.texts).toHaveLength(5);
    await expectLikeFresh(next);
  });

  it("copes with a vector table emptied at another dimension", async () => {
    rebuildVectorTable(conn, 16);
    write([section("Intro"), ...SECTIONS, SECTIONS[0] as string]);
    const next = new RecordingProvider(16, "v2");
    await ingestVault(conn, cfg);
    await embedPending(conn, cfg, next, { full: true });
    expect(next.texts).toHaveLength(7);
    await expectLikeFresh(next);
  });
});
