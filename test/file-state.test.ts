import {
  type BigIntStats,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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
import { ingestVault } from "../src/ingest/pipeline.js";

const EXT4 = 0xef53;
const FUSE = 0x65735546;
const FAT = 0x4d44;
const EXFAT = 0x2011bab0;

// The disk under the vault: which notes were opened, what kind of file system
// it says it is, and what it answers to a stat.
const disk = vi.hoisted(() => ({
  opened: [] as string[],
  type: 0,
  slow: false,
  stat: (stats: BigIntStats, _path: string): BigIntStats => stats,
}));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const readFileSync = ((path: string, options: "utf-8") => {
    if (String(path).endsWith(".md")) disk.opened.push(basename(path));
    const until = performance.now() + (disk.slow && String(path).endsWith(".md") ? 10 : 0);
    while (performance.now() < until);
    return real.readFileSync(path, options);
  }) as typeof real.readFileSync;
  const statSync = ((path: string, options?: { bigint: true }) => {
    const until = performance.now() + (disk.slow && options?.bigint ? 10 : 0);
    while (performance.now() < until);
    return options?.bigint
      ? disk.stat(real.statSync(path, options), path)
      : real.statSync(path, options);
  }) as typeof real.statSync;
  return { ...real, default: real, readFileSync, statSync };
});

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const open = (path: string, flags: string) => {
    disk.opened.push(basename(path));
    return real.open(path, flags);
  };
  const statfs = async () => ({ type: disk.type });
  return { ...real, default: real, open, statfs };
});

const DIM = 8;
const id = (n: number): string => `f47ac10b-58cc-4372-a567-${String(n).padStart(12, "0")}`;
const note = (n: number, body = `note ${n}`): string =>
  `---\nid: ${id(n)}\ndate: 2026-01-01\n---\n${body}\n`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A stat with some values replaced, as a mount with other habits gives it. */
const withStat = (stats: BigIntStats, values: Partial<BigIntStats>): BigIntStats => ({
  ...stats,
  ...values,
});

describe("skipping notes whose file did not change (#44)", () => {
  let conn: Database.Database;
  let vault: string;
  let cfg: Config;
  let now: number;

  beforeEach(() => {
    conn = connect(":memory:", DIM);
    vault = mkdtempSync(join(tmpdir(), "qkb-vault-"));
    cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
    cfg.vaultPath = vault;
    // No note of these tests has its hourly turn in the minutes after this.
    now = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    Object.assign(disk, { opened: [], type: EXT4, slow: false, stat: (s: BigIntStats) => s });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    conn.close();
    rmSync(vault, { recursive: true, force: true });
  });

  function write(name: string, text: string): void {
    mkdirSync(dirname(join(vault, name)), { recursive: true });
    writeFileSync(join(vault, name), text);
    const mtime = new Date(); // whole milliseconds, so that a test can restore it
    utimesSync(join(vault, name), mtime, mtime);
  }

  /** A pass `after` ms later than the one before. `opened`: the notes it read. */
  async function pass(options: Parameters<typeof ingestVault>[2] = {}, after = 4000) {
    now += after;
    disk.opened = [];
    const stats = await ingestVault(conn, cfg, options);
    return { stats, opened: [...disk.opened].sort() };
  }

  /** Indexes the vault and lets every note settle: one more read each. */
  async function settle(): Promise<void> {
    await pass();
    await pass();
  }

  const bodies = (): Record<string, string> =>
    Object.fromEntries(
      (
        conn
          .prepare(
            "SELECT d.file_path, f.body FROM documents d JOIN documents_fts f ON f.doc_id = d.id ORDER BY 1",
          )
          .all() as { file_path: string; body: string }[]
      ).map((r) => [r.file_path, r.body.trim()]),
    );

  /** Replaces a note's text, keeping its size and mtime. */
  function editUnnoticed(name: string, text: string): void {
    const path = join(vault, name);
    const before = statSync(path);
    writeFileSync(path, text);
    utimesSync(path, before.atime, before.mtime);
    const after = statSync(path);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([
      before.size,
      before.mtimeMs,
      before.ino,
    ]);
  }

  for (const slow of [false, true]) {
    it(`opens no note in a pass where nothing changed (${slow ? "slow" : "fast"} disk)`, async () => {
      disk.slow = slow;
      for (let i = 0; i < 6; i++) write(`${i}.md`, note(i));
      write("sub/no-id.md", "no frontmatter");
      await settle();
      const calls: unknown[] = [];
      const changes = conn.prepare("SELECT total_changes()").pluck();
      const before = changes.get();
      const { stats, opened } = await pass({ onProgress: (...args) => calls.push(args) });
      expect(opened).toEqual([]);
      expect(stats).toMatchObject({ scanned: 7, unchanged: 6, skipped: 1, withoutId: 1 });
      expect(stats).toMatchObject({ indexed: 0, updated: 0, deindexed: 0 });
      expect(calls).toHaveLength(8);
      expect(changes.get()).toBe(before);
      expect((await pass({ full: true })).opened).toHaveLength(7);
    });
  }

  it("sees every kind of change, and opens only the notes concerned", async () => {
    for (let i = 0; i < 6; i++) write(`${i}.md`, note(i));
    await settle();

    write("0.md", note(0, "edited"));
    expect((await pass()).opened).toEqual(["0.md"]);
    expect(bodies()["0.md"]).toBe("edited");

    editUnnoticed("1.md", note(1, "NOTE 1")); // only ctime tells
    expect((await pass()).stats.updated).toBe(1);
    expect(bodies()["1.md"]).toBe("NOTE 1");

    await pass();
    utimesSync(join(vault, "2.md"), new Date(), new Date()); // touched
    const touched = await pass();
    expect(touched).toMatchObject({ opened: ["2.md"], stats: { unchanged: 6, updated: 0 } });

    await pass();
    renameSync(join(vault, "3.md"), join(vault, "moved.md"));
    const renamed = await pass();
    expect(renamed).toMatchObject({ opened: ["moved.md"], stats: { unchanged: 6, deindexed: 0 } });
    expect(bodies()["moved.md"]).toBe("note 3");

    await pass();
    renameSync(join(vault, "4.md"), join(vault, "x"));
    renameSync(join(vault, "5.md"), join(vault, "4.md"));
    renameSync(join(vault, "x"), join(vault, "5.md"));
    expect((await pass()).opened).toEqual(["4.md", "5.md"]);
    expect(bodies()).toMatchObject({ "4.md": "note 5", "5.md": "note 4" });

    unlinkSync(join(vault, "0.md"));
    write("1.md", "no id any more");
    expect((await pass()).stats).toMatchObject({ deindexed: 2, withoutId: 1 });
    expect(Object.keys(bodies())).toEqual(["2.md", "4.md", "5.md", "moved.md"]);
  });

  it("two folders that swapped names are read, though no file in them was touched", async () => {
    write("a/n.md", note(1));
    write("b/n.md", note(2));
    await settle();
    renameSync(join(vault, "a"), join(vault, "x"));
    renameSync(join(vault, "b"), join(vault, "a"));
    renameSync(join(vault, "x"), join(vault, "b"));
    expect((await pass()).opened).toHaveLength(2);
    expect(bodies()).toEqual({ "a/n.md": "note 2", "b/n.md": "note 1" });
  });

  it("does not trust a stat that an edit moments later could have left as it was", async () => {
    // Every change falls into the same tick of the file system's clock.
    disk.stat = (s) => withStat(s, { mtimeNs: 1n, ctimeNs: 1n });
    write("a.md", note(1, "one"));
    await pass();
    write("a.md", note(1, "two"));
    await pass({}, 100);
    expect(bodies()["a.md"]).toBe("two");
    write("a.md", note(1, "six"));
    await pass({}, 2000);
    expect(bodies()["a.md"]).toBe("six");
  });

  it("reads every note where ctime says no more than mtime", async () => {
    write("a.md", note(1, "one"));
    write("b.md", note(2));
    for (const type of [FUSE, FAT, EXFAT]) {
      disk.type = type;
      // FAT on an older kernel: ctime is when the file was created.
      disk.stat = (s) => withStat(s, { ctimeNs: type === FUSE ? s.mtimeNs : s.mtimeNs + 1n });
      await settle();
      editUnnoticed("a.md", note(1, type === FAT ? "two" : "six"));
      expect((await pass()).opened).toHaveLength(2);
      expect(bodies()["a.md"]).toBe(type === FAT ? "two" : "six");
    }
    // A mount like FUSE that does keep ctime shows it on some note.
    disk.type = FUSE;
    disk.stat = (s, path) =>
      withStat(s, { ctimeNs: s.mtimeNs + (path.endsWith("b.md") ? 5n : 0n) });
    await settle();
    expect((await pass()).opened).toEqual([]);
  });

  it("reads the notes of a mount that makes up new inodes", async () => {
    write("a.md", note(1));
    let ino = 1n;
    disk.stat = (s) => withStat(s, { ino: ino++ });
    await settle();
    expect(await pass()).toMatchObject({ opened: ["a.md"], stats: { unchanged: 1 } });
  });

  it("reads every note once an hour, a few in each pass", async () => {
    const names = Array.from({ length: 120 }, (_, i) => `Note ${i}.md`);
    for (const [i, name] of names.entries()) write(name, note(i));
    await settle();
    for (let hour = 0; hour < 3; hour++) {
      const opened: string[][] = [];
      for (let i = 0; i < 12; i++) opened.push((await pass({}, 5 * MINUTE)).opened);
      expect(opened.flat().sort()).toEqual([...names].sort());
      expect(Math.max(...opened.map((o) => o.length))).toBeLessThan(30); // 10 on average
    }
  });

  it("finds an edit that no stat shows within an hour", async () => {
    write("a.md", note(1, "one"));
    disk.stat = (s) => withStat(s, { mtimeNs: 1n, ctimeNs: 1n });
    await settle();
    write("a.md", note(1, "two"));
    expect((await pass()).opened).toEqual([]);
    for (let i = 0; i < 12; i++) await pass({}, 5 * MINUTE);
    expect(bodies()["a.md"]).toBe("two");
  });

  it("reads every note when the last pass was an hour ago, or the clock was put back", async () => {
    write("a.md", note(1));
    write("b.md", note(2));
    await settle();
    expect((await pass({}, HOUR)).opened).toEqual(["a.md", "b.md"]);
    expect((await pass()).opened).toEqual([]);
    // Nothing says how long ago that was.
    expect((await pass({}, -MINUTE)).opened).toEqual(["a.md", "b.md"]);
    await pass({}, -2400 * HOUR);
    await pass();
    expect((await pass()).opened).toEqual([]);
  });

  it("reads the notes again when a setting that shapes the index changed", async () => {
    write(
      "a.md",
      `---\nid: ${id(1)}\ndate: 2026-01-01\nauthor: Alice Smith\nkey: ${id(2)}\n---\nx`,
    );
    await settle();
    const fields = conn.prepare("SELECT fields_text FROM documents").pluck();
    cfg.fields = { author: "who wrote it" };
    expect((await pass()).opened).toEqual(["a.md"]);
    expect(fields.get()).toBe("author: Alice Smith");
    cfg.siblingFields = ["author"];
    expect((await pass()).opened).toEqual(["a.md"]);
    cfg.frontmatter = { ...cfg.frontmatter, id: ["key"] };
    expect((await pass()).stats).toMatchObject({ indexed: 1, deindexed: 1 });
    expect(conn.prepare("SELECT id FROM documents").pluck().all()).toEqual([id(2)]);
  });

  it("puts right what another qkb version changed in the index", async () => {
    for (let i = 0; i < 6; i++) write(`${i}.md`, note(i));
    await settle();
    // An older version indexed other states of these notes, and knows nothing
    // of the stored stats.
    conn.prepare("UPDATE documents SET content_hash = 'other' WHERE id = ?").run(id(0));
    conn.prepare("UPDATE metadata SET value = 'other' WHERE document_id = ?").run(id(1));
    conn.prepare("UPDATE documents SET body_line = 99 WHERE id = ?").run(id(2));
    conn.prepare("DELETE FROM documents WHERE id = ?").run(id(3));
    conn.prepare("UPDATE chunks SET start_line = NULL WHERE document_id = ?").run(id(4));
    const { stats, opened } = await pass();
    expect(opened).toEqual(["0.md", "1.md", "2.md", "3.md", "4.md"]);
    expect(stats).toMatchObject({ updated: 1, indexed: 1, unchanged: 4 });
    expect(conn.prepare("SELECT DISTINCT body_line FROM documents").pluck().all()).toEqual([5]);
    expect(conn.prepare("SELECT DISTINCT start_line FROM chunks").pluck().all()).toEqual([1]);
    expect((await pass()).opened).toEqual([]);
  });

  it("indexes a duplicate once the note that had its id is gone", async () => {
    write("a.md", note(1, "first"));
    write("b.md", note(1, "second"));
    await settle();
    const skips: string[] = [];
    await pass({ onSkip: (path, reason) => skips.push(`${basename(path)}: ${reason}`) });
    expect(skips).toEqual(["b.md: duplicate id (also a.md)"]);
    unlinkSync(join(vault, "a.md"));
    await pass();
    expect(bodies()).toEqual({ "b.md": "second" });
    await pass();
    // A new note, first in order, takes the id from one that was not opened.
    write("a.md", note(1, "third"));
    const { stats } = await pass();
    expect(stats).toMatchObject({ updated: 1, skipped: 1, deindexed: 0 });
    expect(bodies()).toEqual({ "a.md": "third" });
  });

  it("opens an index from before the table existed, and forgets notes that are gone", async () => {
    const path = join(vault, "qkb.db");
    const old = connect(path, DIM);
    write("a.md", note(1));
    write("b.md", note(2));
    await ingestVault(old, cfg);
    old.exec("DROP TABLE file_sync_state");
    old.close();
    conn.close();
    conn = connect(path, DIM);
    expect((await pass()).stats).toMatchObject({ indexed: 0, unchanged: 2 });
    await pass();
    expect((await pass()).opened).toEqual([]);
    unlinkSync(join(vault, "a.md"));
    await pass();
    const paths = conn.prepare("SELECT file_path FROM file_sync_state").pluck();
    expect(paths.all()).toEqual(["b.md"]);
    cfg.vaultName = "Renamed";
    await pass();
    expect(conn.prepare("SELECT vault_name FROM file_sync_state").pluck().all()).toEqual([
      "Renamed",
    ]);
  });

  it("gives an undated note the same timestamp on a slow disk as on a fast one", async () => {
    write("a.md", `---\nid: ${id(1)}\n---\nundated`);
    utimesSync(join(vault, "a.md"), 1, 1234567890.1237); // .7 ms: rounded up
    const created = conn.prepare("SELECT created_at FROM documents").pluck();
    await pass();
    expect(created.get()).toBe(statSync(join(vault, "a.md")).mtime.toISOString());
    write("0.md", note(2)); // the first read is always synchronous
    disk.slow = true;
    expect((await pass({ full: true })).stats.indexed).toBe(2);
    expect(created.all()).toContain(statSync(join(vault, "a.md")).mtime.toISOString());
    expect(readFileSync(join(vault, "a.md"), "utf-8")).toContain("undated");
  });
});
