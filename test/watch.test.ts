import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import type { WatchChanges } from "../src/ingest/changes.js";
import { describeRun, eventPassAt, reindexOnce, startWatch } from "../src/ingest/watch.js";
import { Filters } from "../src/search/filters.js";
import { executeSearch } from "../src/search/service.js";

// Service readiness (#22): WAL lets a writer and a reader share one DB file,
// and the watch loop keeps the index in step with the vault.

const ID1 = "f47ac10b-58cc-4372-a567-0e02b2c3d401";
const ID2 = "f47ac10b-58cc-4372-a567-0e02b2c3d402";

function makeCfg(tmpPath: string): Config {
  const vault = join(tmpPath, "vault");
  mkdirSync(vault, { recursive: true });
  const cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
  cfg.vaultPath = vault;
  cfg.dbPath = join(tmpPath, "qkb.db");
  cfg.embeddingProvider = "fake";
  cfg.embeddingDim = 8;
  return cfg;
}

function writeNote(cfg: Config, name: string, id: string, body: string): void {
  writeFileSync(
    join(cfg.vaultPath, name),
    `---\nid: ${id}\ncontext: homelab-traefik\ncreated: 2026-01-01\n---\n\n${body}\n`,
  );
}

describe("SQLite concurrency", () => {
  let tmpPath: string;

  beforeEach(() => {
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-wal-"));
  });

  afterEach(() => {
    rmSync(tmpPath, { recursive: true, force: true });
  });

  it("opens file databases in WAL mode with a busy timeout", () => {
    const conn = connect(join(tmpPath, "qkb.db"), 8);
    expect(conn.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(conn.pragma("busy_timeout", { simple: true })).toBe(5000);
    conn.close();
  });

  it("a reader keeps reading while a writer holds an open write transaction", () => {
    const cfg = makeCfg(tmpPath);
    const writer = connect(cfg.dbPath, 8);
    const reader = connect(cfg.dbPath, 8);
    writer.exec("BEGIN IMMEDIATE");
    writer
      .prepare(
        "INSERT INTO documents (id, type, effective_date, created_at, file_path, content_hash) " +
          "VALUES ('x', 'note', '2026-01-01', '2026-01-01', 'x.md', 'h')",
      )
      .run();
    // Without WAL this SELECT would block/fail on the writer's lock.
    expect((reader.prepare("SELECT COUNT(*) c FROM documents").get() as { c: number }).c).toBe(0);
    writer.exec("COMMIT");
    expect((reader.prepare("SELECT COUNT(*) c FROM documents").get() as { c: number }).c).toBe(1);
    writer.close();
    reader.close();
  });
});

describe("watch loop", () => {
  let tmpPath: string;
  let cfg: Config;

  beforeEach(() => {
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-watch-"));
    cfg = makeCfg(tmpPath);
  });

  afterEach(() => {
    rmSync(tmpPath, { recursive: true, force: true });
  });

  it("reindexOnce ingests and embeds, so the note is vector-searchable", async () => {
    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates.");
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    const provider = new FakeProvider(cfg.embeddingDim);
    const r = await reindexOnce(conn, cfg, provider);
    expect(r.stats.indexed).toBe(1);
    expect(r.embedded).toBeGreaterThan(0);
    expect(new Storage(conn).pendingChunks()).toEqual([]);
    const hits = await executeSearch(conn, cfg, provider, "traefik", new Filters(), null, "vector");
    expect(hits[0]?.document_id).toBe(ID1);
    conn.close();
  });

  it("picks up an added, an edited and a deleted note across runs", async () => {
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    const provider = new FakeProvider(cfg.embeddingDim);
    const watcher = startWatch(conn, cfg, provider, { intervalSec: 3600, runOnStart: false });

    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates.");
    const added = await watcher.runNow();
    expect(added?.stats.indexed).toBe(1);

    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates, now with DNS challenge.");
    writeNote(cfg, "b.md", ID2, "Unrelated note.");
    const edited = await watcher.runNow();
    expect(edited?.stats.updated).toBe(1);
    expect(edited?.stats.indexed).toBe(1);

    unlinkSync(join(cfg.vaultPath, "b.md"));
    const deleted = await watcher.runNow();
    expect(deleted?.stats.deindexed).toBe(1);

    const idle = await watcher.runNow();
    expect(idle && describeRun(idle)).toBeNull();

    await watcher.stop();
    conn.close();
  });

  it("runNow joins a pass already in flight instead of overlapping it", async () => {
    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates.");
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    const watcher = startWatch(conn, cfg, null, { intervalSec: 3600, runOnStart: false });
    const [a, b] = [watcher.runNow(), watcher.runNow()];
    expect(a).toBe(b);
    await a;
    await watcher.stop();
    conn.close();
  });

  it("a failing pass is reported and the loop keeps running", async () => {
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    const errors: unknown[] = [];
    const broken = { ...cfg, vaultPath: join(tmpPath, "missing-vault") };
    const watcher = startWatch(conn, broken, null, {
      intervalSec: 3600,
      runOnStart: false,
      onError: (e) => errors.push(e),
    });
    expect(await watcher.runNow()).toBeNull();
    expect(errors).toHaveLength(1);

    // The vault comes back (e.g. a mount reappears): the next pass succeeds.
    mkdirSync(broken.vaultPath, { recursive: true });
    writeFileSync(
      join(broken.vaultPath, "a.md"),
      `---\nid: ${ID1}\ncontext: homelab\ncreated: 2026-01-01\n---\n\nBack.\n`,
    );
    expect((await watcher.runNow())?.stats.indexed).toBe(1);
    await watcher.stop();
    conn.close();
  });

  it("re-runs on its own timer", async () => {
    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates.");
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    let runs = 0;
    const watcher = startWatch(conn, cfg, null, {
      intervalSec: 0.02,
      onRun: () => {
        runs++;
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    await watcher.stop();
    expect(runs).toBeGreaterThanOrEqual(2);
    conn.close();
  });

  it("stop() cuts a pass short without sweeping or embedding, and the next pass finishes", async () => {
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    const provider = new FakeProvider(cfg.embeddingDim);
    writeNote(cfg, "gone.md", ID1, "Its file is deleted before the pass that gets stopped.");
    await reindexOnce(conn, cfg, provider);
    unlinkSync(join(cfg.vaultPath, "gone.md"));
    for (let i = 0; i < 5; i++) writeNote(cfg, `${i}.md`, ID2.replace(/.$/, `${3 + i}`), `n${i}`);

    // Every note takes longer than ingest's yield budget, so the pass is
    // still at its start when stop() is called.
    const real = Storage.prototype.upsert;
    const spy = vi.spyOn(Storage.prototype, "upsert").mockImplementation(function (
      this: Storage,
      ...args
    ) {
      const until = performance.now() + 10;
      while (performance.now() < until);
      return real.apply(this, args);
    });
    const embed = vi.spyOn(provider, "embed");
    const watcher = startWatch(conn, cfg, provider, { intervalSec: 3600, runOnStart: false });
    const pass = watcher.runNow();
    await watcher.stop();
    const stopped = await pass;
    spy.mockRestore();
    expect(stopped?.stats.indexed).toBeLessThan(5);
    expect(stopped?.stats.deindexed).toBe(0);
    expect(embed).not.toHaveBeenCalled();
    expect(Object.keys(new Storage(conn).indexedPaths())).toContain("gone.md");

    const next = await reindexOnce(conn, cfg, provider);
    expect((stopped?.stats.indexed ?? 0) + next.stats.indexed).toBe(5);
    expect(next.stats.deindexed).toBe(1);
    expect(new Storage(conn).pendingChunks()).toEqual([]);
    conn.close();
  });
});

describe("filesystem events", () => {
  let tmpPath: string;
  let cfg: Config;
  let conn: ReturnType<typeof connect>;
  let fire: () => void; // what the watcher calls when a file changes
  let source: { refresh: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  const watchChanges: WatchChanges = (_roots, onChange) => {
    fire = onChange;
    return source as unknown as ReturnType<WatchChanges>;
  };
  /** Move the clock, then let a pass that became due run to its end (it
   * needs event loop turns, which stay real). */
  const advance = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-events-"));
    cfg = makeCfg(tmpPath);
    writeNote(cfg, "a.md", ID1, "Renewing traefik certificates.");
    conn = connect(cfg.dbPath, cfg.embeddingDim);
    source = { refresh: vi.fn(), close: vi.fn() };
  });

  afterEach(() => {
    vi.useRealTimers();
    conn.close();
    rmSync(tmpPath, { recursive: true, force: true });
  });

  it("a pass is due when events settle, but not too soon after the previous one", () => {
    const idle = { end: -1e9, took: 100 };
    expect(eventPassAt({ first: 0, last: 0 }, idle)).toBe(3_000);
    expect(eventPassAt({ first: 0, last: 40_000 }, idle)).toBe(43_000);
    expect(eventPassAt({ first: 0, last: 59_000 }, idle)).toBe(60_000); // never settled
    expect(eventPassAt({ first: 0, last: 0 }, { end: 0, took: 100 })).toBe(15_000);
    expect(eventPassAt({ first: 0, last: 0 }, { end: 0, took: 2_000 })).toBe(40_000);
  });

  it("an edit is indexed seconds later, and the timer goes on from there", async () => {
    const updated: number[] = [];
    const watcher = startWatch(conn, cfg, null, {
      intervalSec: 300,
      watchChanges,
      onRun: (r) => updated.push(r.stats.updated),
    });
    await advance(100_000);
    expect(updated).toEqual([0]);

    writeNote(cfg, "a.md", ID1, "Now with DNS challenge.");
    fire();
    await advance(2_000);
    fire(); // still being written
    await advance(2_999);
    expect(updated).toEqual([0]);
    await advance(1);
    expect(updated).toEqual([0, 1]);

    expect(source.refresh).not.toHaveBeenCalled();
    await advance(299_999);
    expect(updated).toEqual([0, 1]);
    await advance(1);
    expect(updated).toEqual([0, 1, 0]);
    expect(source.refresh).toHaveBeenCalledTimes(1); // watchers heal on the timer
    await watcher.stop();
  });

  it("writes that never pause are indexed once a minute", async () => {
    let runs = 0;
    const watcher = startWatch(conn, cfg, null, {
      intervalSec: 300,
      watchChanges,
      onRun: () => runs++,
    });
    await advance(20_000);
    for (let s = 0; s < 240; s += 2) {
      fire();
      await advance(2_000);
    }
    expect(runs).toBe(1 + 4); // on start, then 4 in 4 minutes
    await watcher.stop();
  });

  it("a change during a pass gets its own pass, after a pause of 20 times the last one", async () => {
    let runs = 0;
    const watcher = startWatch(conn, cfg, null, {
      intervalSec: 300,
      watchChanges,
      onRun: () => {
        if (++runs > 1) return;
        fire();
        vi.advanceTimersByTime(5_000); // the pass takes this long
      },
    });
    await advance(99_999);
    expect(runs).toBe(1);
    await advance(1);
    expect(runs).toBe(2);
    await watcher.stop();
  });

  it("while passes fail, events do not retry them more often than the timer", async () => {
    const provider = new FakeProvider(cfg.embeddingDim);
    const embed = vi.spyOn(provider, "embed").mockRejectedValue(new Error("connection refused"));
    let runs = 0;
    let errors = 0;
    const watcher = startWatch(conn, cfg, provider, {
      intervalSec: 300,
      watchChanges,
      onRun: () => runs++,
      onError: () => errors++,
    });
    await advance(0);
    for (let s = 0; s < 280; s += 10) {
      fire();
      await advance(10_000);
    }
    expect(errors).toBe(1);
    embed.mockRestore();
    await advance(20_000); // the timer's pass works again
    expect([runs, errors]).toEqual([1, 1]);
    fire();
    await advance(15_000);
    expect(runs).toBe(2);
    await watcher.stop();
  });

  it("stop() closes the watcher and drops a pass that was due", async () => {
    let runs = 0;
    const watcher = startWatch(conn, cfg, null, {
      intervalSec: 300,
      watchChanges,
      onRun: () => runs++,
    });
    await advance(20_000);
    fire();
    await watcher.stop();
    fire();
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await advance(600_000);
    expect(runs).toBe(1);
  });
});
