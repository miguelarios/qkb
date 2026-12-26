import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { Storage } from "../src/db/storage.js";
import { ingestVault } from "../src/ingest/pipeline.js";
import { startWatch } from "../src/ingest/watch.js";
import { raiseThreadPoolSize, readLimit } from "../src/threadpool.js";

// A vault on a network folder: every synchronous read holds the thread, and
// async ones can be held back, failed or watched per file. What is asserted is
// order and overlap, not duration.
const disk = vi.hoisted(() => ({
  slow: false,
  listed: [] as string[],
  readsInFlight: 0,
  mostReadsInFlight: 0,
  /** Awaited before a note's text or a folder's listing is returned. */
  before: async (_path: string): Promise<void> => {},
}));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const readFileSync = ((path: string, options: "utf-8") => {
    const until = performance.now() + (disk.slow && String(path).endsWith(".md") ? 10 : 0);
    while (performance.now() < until);
    return real.readFileSync(path, options);
  }) as typeof real.readFileSync;
  const readdirSync = ((path: string, options: object) => {
    disk.listed.push(basename(path));
    return real.readdirSync(path, options);
  }) as unknown as typeof real.readdirSync;
  return { ...real, default: real, readFileSync, readdirSync };
});

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const open = async (path: string, flags: string) => {
    disk.readsInFlight++;
    disk.mostReadsInFlight = Math.max(disk.mostReadsInFlight, disk.readsInFlight);
    try {
      await disk.before(path);
      return await real.open(path, flags);
    } finally {
      disk.readsInFlight--;
    }
  };
  const readdir = async (path: string, options: object) => {
    disk.listed.push(basename(path));
    await disk.before(path);
    return real.readdir(path, options);
  };
  return { ...real, default: real, open, readdir };
});

const DIM = 8;
const id = (n: number): string => `f47ac10b-58cc-4372-a567-${String(n).padStart(12, "0")}`;
const never = new Promise<void>(() => {});
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("ingest/vault-files", () => {
  let conn: Database.Database;
  let vault: string;
  let cfg: Config;

  beforeEach(() => {
    conn = connect(":memory:", DIM);
    vault = mkdtempSync(join(tmpdir(), "qkb-vault-"));
    cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
    cfg.vaultPath = vault;
    vi.stubEnv("UV_THREADPOOL_SIZE", "5"); // four reads at once
    Object.assign(disk, {
      slow: true,
      listed: [],
      readsInFlight: 0,
      mostReadsInFlight: 0,
      before: async () => {},
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    conn.close();
    rmSync(vault, { recursive: true, force: true });
  });

  function write(name: string, text: string): void {
    mkdirSync(dirname(join(vault, name)), { recursive: true });
    writeFileSync(join(vault, name), text);
  }
  const note = (n: number, body = `note ${n}`): string =>
    `---\nid: ${id(n)}\ndate: 2026-01-01\n---\n${body}\n`;
  const paths = (): string[] => Object.keys(new Storage(conn, cfg.vaultName).indexedPaths()).sort();

  it("reads several notes at once on a slow disk, up to the limit, and stores them in order", async () => {
    for (let i = 0; i < 20; i++) write(`${String(i).padStart(2, "0")}.md`, note(i));
    // Later files of a batch answer first.
    disk.before = async (path) => {
      if (path.endsWith(".md"))
        for (let i = Number(basename(path, ".md")) % 4; i < 4; i++) await tick();
    };
    const seen: (string | null)[] = [];
    const stats = await ingestVault(conn, cfg, { onProgress: (_d, _t, path) => seen.push(path) });
    expect(disk.mostReadsInFlight).toBe(4);
    expect(stats.indexed).toBe(20);
    expect(seen.slice(0, -1)).toEqual([...seen.slice(0, -1)].sort());
    expect(seen).toHaveLength(21);
  });

  it("gives the same result whether or not the disk is slow", async () => {
    write("a.md", note(1));
    write("b/dup.md", note(1, "same id as a.md"));
    write("b/broken.md", "---\nid: x\nbad: [\n---\n");
    write("c.md", "no frontmatter");
    write("d.md", `---\nid: ${id(2)}\n---\nundated, so it takes the file's time\n`);
    utimesSync(join(vault, "d.md"), new Date(), new Date("2025-03-04T05:06:07.891Z"));
    write("e.md", `\uFEFF${note(3, "byte order mark")}`);
    writeFileSync(join(vault, "f.md"), Buffer.from([...Buffer.from(note(4)), 0xff, 0xc3, 0x28]));
    write("g.md", "");
    write("h.md", note(5, "large ".repeat(300_000)));
    write(".trash/old.md", note(6));

    const pass = async (slow: boolean) => {
      disk.slow = slow;
      const db = connect(":memory:", DIM);
      const calls: unknown[] = [];
      const stats = await ingestVault(db, cfg, {
        onProgress: (...args) => calls.push(args),
        onSkip: (...args) => calls.push(args),
      });
      const rows = ["documents", "chunks", "metadata"].map((table) =>
        db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
      );
      for (const row of rows[0] as { indexed_at?: string }[]) delete row.indexed_at;
      db.close();
      return { stats, calls, rows };
    };
    const slow = await pass(true);
    expect(disk.mostReadsInFlight).toBeGreaterThan(1);
    expect(slow).toEqual(await pass(false));
    expect(slow.stats).toMatchObject({ indexed: 5, skipped: 4 });
  });

  it("reports a failed read for that note, and de-indexes nothing when the rest fail", async () => {
    for (let i = 0; i < 6; i++) write(`${i}.md`, note(i));
    await ingestVault(conn, cfg);
    disk.before = async (path) => {
      if (/[3-5]\.md$/.test(path)) throw new Error("EIO: i/o error, open");
    };
    const skips: string[][] = [];
    const stats = await ingestVault(conn, cfg, {
      onSkip: (path, reason) => skips.push([basename(path), reason]),
    });
    expect(skips).toEqual(["3.md", "4.md", "5.md"].map((f) => [f, "parse error: Error"]));
    expect(stats).toMatchObject({ unchanged: 3, skipped: 3, deindexed: 0 });
    expect(paths()).toHaveLength(6);
  });

  it("stop() does not wait for a file server that hangs, and drops nothing", async () => {
    for (let i = 0; i < 6; i++) write(`${i}.md`, note(i));
    await ingestVault(conn, cfg);
    unlinkSync(join(vault, "0.md"));
    let hung = (): void => {};
    const readStarted = new Promise<void>((resolve) => {
      hung = resolve;
    });
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    let fail = (_e: Error): void => {};
    disk.before = (path) => {
      if (!path.endsWith(".md")) return Promise.resolve();
      hung();
      return new Promise((_, reject) => {
        const earlier = fail;
        fail = (e) => {
          earlier(e);
          reject(e);
        };
      });
    };
    const watcher = startWatch(conn, cfg, null, { intervalSec: 3600, runOnStart: false });
    const pass = watcher.runNow();
    await readStarted;
    await watcher.stop();
    expect((await pass)?.stats).toMatchObject({ deindexed: 0 });
    expect(paths()).toHaveLength(6);

    // Reads that were given up on fail later: nobody is listening any more.
    fail(new Error("ESTALE"));
    await tick();
    process.off("unhandledRejection", onRejection);
    expect(rejections).toEqual([]);
  });

  it("stop() does not wait for a folder listing that hangs", async () => {
    write("a.md", note(1));
    await ingestVault(conn, cfg);
    disk.before = () => never;
    const watcher = startWatch(conn, cfg, null, { intervalSec: 3600, runOnStart: false });
    const pass = watcher.runNow();
    await watcher.stop();
    expect((await pass)?.stats).toMatchObject({ scanned: 0, deindexed: 0 });
    expect(paths()).toEqual(["a.md"]);
  });

  it("a folder that cannot be listed fails the pass, the first one in order", async () => {
    write("a/1.md", note(1));
    write("b/2.md", note(2));
    await ingestVault(conn, cfg);
    disk.before = async (path) => {
      if (basename(path) === "a") await tick();
      if (/^[ab]$/.test(basename(path))) throw new Error(`EIO ${basename(path)}`);
    };
    await expect(ingestVault(conn, cfg)).rejects.toThrow("EIO a");
    expect(paths()).toHaveLength(2);
  });

  it("does not enter dot folders or follow links", async () => {
    write("a.md", note(1));
    write("sub/b.md", note(2));
    write(".git/objects/c.md", note(3));
    write("sub/.trash/d.md", note(4));
    write("sub/.hidden.md", note(5));
    symlinkSync(join(vault, "sub"), join(vault, "link"));
    symlinkSync(join(vault, "a.md"), join(vault, "z.md"));
    expect((await ingestVault(conn, cfg)).scanned).toBe(2);
    expect(disk.listed).toEqual([basename(vault), "sub"]);
  });
});

describe("threadpool", () => {
  it("keeps fewer reads in flight than the pool has threads", () => {
    const limit = (size?: string) => readLimit({ UV_THREADPOOL_SIZE: size });
    expect(limit()).toBe(3); // Node's default pool of 4
    expect(limit("8")).toBe(7);
    expect(limit("20")).toBe(16);
    expect(limit("128")).toBe(16);
    for (const size of ["1", "0", "x"]) expect(limit(size)).toBeGreaterThan(0);
  });

  it("asks for a larger pool where Node still allows it, never over the user's value", () => {
    const sized = (node: string, size?: string) => {
      const env: NodeJS.ProcessEnv = size === undefined ? {} : { UV_THREADPOOL_SIZE: size };
      raiseThreadPoolSize(env, node);
      return env.UV_THREADPOOL_SIZE;
    };
    for (const node of ["22.18.0", "24.5.0", "26.1.0"]) expect(sized(node)).toBe("20");
    for (const node of ["20.20.2", "22.16.0", "23.11.0", "24.0.0"]) {
      expect(sized(node)).toBeUndefined();
    }
    expect(sized("26.1.0", "6")).toBe("6");
  });
});
