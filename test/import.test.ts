import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import { VectorImporter } from "../src/ingest/import.js";
import { embedPending, ingestVault } from "../src/ingest/pipeline.js";

// `qkb ingest --import-from` (#60): merging separately-built per-vault
// databases into one config reuses their vectors instead of re-embedding.

const P1 = "a1b2c3d4-0000-4000-8000-000000000001";
const P2 = "a1b2c3d4-0000-4000-8000-000000000002";
const W1 = "a1b2c3d4-0000-4000-8000-000000000003";

/** FakeProvider that records every text it is asked to embed. */
class CountingProvider extends FakeProvider {
  texts: string[] = [];
  override async embed(texts: string[]): Promise<number[][]> {
    this.texts.push(...texts);
    return super.embed(texts);
  }
}

function note(dir: string, name: string, id: string, body: string, project = "alpha"): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, name),
    `---\nid: ${id}\ncreated: 2026-01-01\nproject: ${project}\n---\n\n${body}\n`,
  );
}

function vectorRows(conn: Database.Database): Map<string, number[]> {
  // (doc id, chunk text) -> vector, for comparing two databases.
  const rows = conn
    .prepare(
      "SELECT c.document_id AS d, c.chunk_text AS t, v.embedding AS e " +
        "FROM chunks c JOIN chunks_vec v ON v.chunk_id = c.id",
    )
    .all() as { d: string; t: string; e: Buffer }[];
  return new Map(
    rows.map((r) => [`${r.d}\n${r.t}`, Array.from(new Float32Array(Uint8Array.from(r.e).buffer))]),
  );
}

describe("ingest --import-from", () => {
  let tmp: string;
  let personal: string;
  let work: string;
  let personalDb: string;
  let workDb: string;

  function baseCfg(): Config {
    const cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
    cfg.embeddingProvider = "fake";
    cfg.embeddingDim = 8;
    cfg.fields = { project: "Project the note belongs to" };
    return cfg;
  }

  function mergedCfg(): Config {
    const cfg = baseCfg();
    cfg.vaults = [
      { name: "Personal", path: personal, includeByDefault: true },
      { name: "Work", path: work, includeByDefault: true },
    ];
    cfg.dbPath = join(tmp, "merged.db");
    return cfg;
  }

  /** Build a one-vault database the way two separate qkb installs would. */
  async function buildSource(name: string, path: string, dbPath: string, dim = 8) {
    const cfg = baseCfg();
    cfg.embeddingDim = dim;
    cfg.vaults = [{ name, path, includeByDefault: true }];
    cfg.dbPath = dbPath;
    const conn = connect(dbPath, dim);
    await ingestVault(conn, cfg, { provider: new FakeProvider(dim) });
    conn.close();
  }

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "qkb-import-"));
    personal = join(tmp, "personal");
    work = join(tmp, "work");
    note(personal, "Traefik.md", P1, "# Traefik\n\nRenew the certificate for homelab-traefik.");
    note(personal, "Backups.md", P2, "# Backups\n\nNightly backups go to the NAS at example.com.");
    note(work, "Deploy.md", W1, "# Deploy\n\nAlice Smith runs the deploy checklist on Fridays.");
    personalDb = join(tmp, "personal.db");
    workDb = join(tmp, "work.db");
    await buildSource("Personal", personal, personalDb);
    await buildSource("Work", work, workDb);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reuses every vector and never calls the provider (inline embed)", async () => {
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const provider = new CountingProvider(8);
    const importer = VectorImporter.open([personalDb, workDb], provider.modelName, 8);
    const stats = await ingestVault(conn, cfg, { provider, importFrom: importer });
    importer.close();

    expect(provider.texts).toEqual([]);
    expect(stats.indexed).toBe(3);
    expect(stats.chunksEmbedded).toBe(0);
    const st = new Storage(conn).stats();
    expect(stats.vectorsImported).toBe(st.chunks);
    expect(st.vectors).toBe(st.chunks);

    // The copied vectors are the source's, byte for byte.
    const merged = vectorRows(conn);
    for (const src of [personalDb, workDb]) {
      const s = connect(src, 8);
      for (const [k, v] of vectorRows(s)) expect(merged.get(k)).toEqual(v);
      s.close();
    }
    conn.close();
  });

  it("lands imported vectors in the structural pass so qkb embed has nothing to do", async () => {
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const importer = VectorImporter.open([personalDb, workDb], "fake-8d", 8);
    const stats = await ingestVault(conn, cfg, { importFrom: importer });
    importer.close();

    const st = new Storage(conn).stats();
    expect(stats.vectorsImported).toBe(st.chunks);
    expect(st.vectors).toBe(st.chunks);
    expect(new Storage(conn).storedEmbeddingConfig()).toEqual(["fake-8d", 8]);

    const provider = new CountingProvider(8);
    expect(await embedPending(conn, cfg, provider)).toBe(0);
    expect(provider.texts).toEqual([]);
    conn.close();
  });

  it("fills chunks an earlier ingest without the flag left pending", async () => {
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    await ingestVault(conn, cfg); // structural, no import: everything pending
    expect(new Storage(conn).stats().vectors).toBe(0);

    const importer = VectorImporter.open([personalDb, workDb], "fake-8d", 8);
    const stats = await ingestVault(conn, cfg, { importFrom: importer });
    importer.close();
    expect(stats.unchanged).toBe(3);
    const st = new Storage(conn).stats();
    expect(stats.vectorsImported).toBe(st.chunks);
    expect(st.vectors).toBe(st.chunks);
    conn.close();
  });

  it("embeds a note whose body changed since the source was built", async () => {
    note(personal, "Backups.md", P2, "# Backups\n\nBackups now run hourly to the NAS.");
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const provider = new CountingProvider(8);
    const importer = VectorImporter.open([personalDb, workDb], provider.modelName, 8);
    const stats = await ingestVault(conn, cfg, { provider, importFrom: importer });
    importer.close();

    expect(provider.texts.length).toBeGreaterThan(0);
    expect(provider.texts.every((t) => t.includes("hourly"))).toBe(true);
    expect(stats.chunksEmbedded).toBe(provider.texts.length);
    const st = new Storage(conn).stats();
    expect((stats.vectorsImported ?? 0) + provider.texts.length).toBe(st.chunks);
    expect(st.vectors).toBe(st.chunks);
    conn.close();
  });

  it("embeds a note whose declared fields changed (they are part of the embedded text)", async () => {
    note(
      work,
      "Deploy.md",
      W1,
      "# Deploy\n\nAlice Smith runs the deploy checklist on Fridays.",
      "beta",
    );
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const provider = new CountingProvider(8);
    const importer = VectorImporter.open([personalDb, workDb], provider.modelName, 8);
    await ingestVault(conn, cfg, { provider, importFrom: importer });
    importer.close();

    expect(provider.texts.length).toBeGreaterThan(0);
    expect(provider.texts.every((t) => t.startsWith("project: beta"))).toBe(true);
    conn.close();
  });

  it("skips a source embedded with a different dimension or model", async () => {
    const otherDim = join(tmp, "d16.db");
    await buildSource("Personal", personal, otherDim, 16);
    const otherModel = join(tmp, "other-model.db");
    await buildSource("Work", work, otherModel);
    const tamper = connect(otherModel, 8);
    tamper
      .prepare("UPDATE embedding_config SET value = 'other-model' WHERE key = 'model_name'")
      .run();
    tamper.close();

    const warnings: string[] = [];
    const importer = VectorImporter.open([otherDim, otherModel], "fake-8d", 8, (m) =>
      warnings.push(m),
    );
    expect(importer.sourceCount).toBe(0);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/d16.*skipped/);
    expect(warnings[1]).toMatch(/other-model.*skipped/);

    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const provider = new CountingProvider(8);
    const stats = await ingestVault(conn, cfg, { provider, importFrom: importer });
    importer.close();
    const st = new Storage(conn).stats();
    expect(provider.texts.length).toBe(st.chunks);
    expect(stats.vectorsImported ?? 0).toBe(0);
    conn.close();
  });

  it("refuses a missing path or a file that is not a qkb database", () => {
    expect(() => VectorImporter.open([join(tmp, "nope.db")], "fake-8d", 8)).toThrow(
      /nope\.db: no such file/,
    );
    const junk = join(tmp, "notes.txt");
    writeFileSync(junk, "plain text, not sqlite");
    expect(() => VectorImporter.open([junk], "fake-8d", 8)).toThrow(/not a qkb database/);
  });

  it("refuses to import into an index embedded with another model", async () => {
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    new Storage(conn).commitEmbeddingConfig("other-model", 8);
    const importer = VectorImporter.open([personalDb], "fake-8d", 8);
    await expect(ingestVault(conn, cfg, { importFrom: importer })).rejects.toThrow(
      /other-model d8.*fake-8d d8/,
    );
    importer.close();
    conn.close();
  });

  it("without the flag, embeds everything as before", async () => {
    const cfg = mergedCfg();
    const conn = connect(cfg.dbPath, 8);
    const provider = new CountingProvider(8);
    const stats = await ingestVault(conn, cfg, { provider });
    const st = new Storage(conn).stats();
    expect(provider.texts.length).toBe(st.chunks);
    expect(stats.vectorsImported ?? 0).toBe(0);
    expect(stats.indexed).toBe(3);

    // Structural pass leaves every chunk for `qkb embed`, unchanged.
    const conn2 = connect(join(tmp, "structural.db"), 8);
    await ingestVault(conn2, { ...cfg, dbPath: join(tmp, "structural.db") });
    expect(new Storage(conn2).stats().vectors).toBe(0);
    conn.close();
    conn2.close();
  });
});
