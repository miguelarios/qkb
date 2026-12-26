import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, type watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChangeSource, watchVaults } from "../src/ingest/changes.js";

// The folder tree is real, the watcher is a fake that the tests fire by hand,
// so nothing here depends on how fast (or whether) the OS delivers events.

class FakeWatcher extends EventEmitter {
  closed = false;
  constructor(
    readonly path: string,
    readonly options: { persistent?: boolean; recursive?: boolean },
    readonly fire: (type: string, name: string | null) => void,
  ) {
    super();
  }
  close(): void {
    this.closed = true;
  }
}

describe("watchVaults", () => {
  let vault: string;
  let opened: FakeWatcher[];
  let openError: ((path: string) => string | null) | null;
  let source: ChangeSource;
  let onChange: ReturnType<typeof vi.fn<() => void>>;
  let onNotice: ReturnType<typeof vi.fn<(m: string) => void>>;

  const watchFn = ((path: string, options: object, fire: FakeWatcher["fire"]) => {
    const code = openError?.(path);
    if (code) throw Object.assign(new Error(code), { code });
    const w = new FakeWatcher(path, options, fire);
    opened.push(w);
    return w;
  }) as unknown as typeof watch;

  const start = (recursive = false): void => {
    source = watchVaults([vault], onChange, onNotice, watchFn, recursive);
  };
  /** Start, and forget the change reported at the end of the first scan. */
  const started = async (): Promise<void> => {
    start();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(folders()).toHaveLength(3);
    onChange.mockClear();
  };
  const live = (): FakeWatcher[] => opened.filter((w) => !w.closed);
  const folders = (): string[] =>
    live()
      .map((w) => relative(vault, w.path))
      .sort();
  const at = (folder: string): FakeWatcher => {
    const w = live().find((x) => x.path === join(vault, folder));
    if (!w) throw new Error(`not watched: ${folder}`);
    return w;
  };

  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), "qkb-changes-"));
    mkdirSync(join(vault, "projects/alpha"), { recursive: true });
    mkdirSync(join(vault, ".obsidian/plugins"), { recursive: true });
    opened = [];
    openError = null;
    onChange = vi.fn<() => void>();
    onNotice = vi.fn<(m: string) => void>();
  });

  afterEach(() => {
    source.close();
    rmSync(vault, { recursive: true, force: true });
  });

  it("watches every folder ingest reads, and never keeps the process alive", async () => {
    start();
    await vi.waitFor(() => expect(folders()).toEqual(["", "projects", "projects/alpha"]));
    expect(opened.every((w) => w.options.persistent === false)).toBe(true);
    // The caller's first pass may have read a note before its folder was watched.
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    source.close();
    expect(live()).toEqual([]);
  });

  it("reports notes, and nothing that ingest ignores", async () => {
    await started();
    at("").fire("rename", ".obsidian");
    at("").fire("change", ".obsidian");
    at("projects").fire("rename", ".draft.md");
    at("projects").fire("change", "diagram.png");
    at("projects").fire("rename", "note.md.tmp"); // gone again
    writeFileSync(join(vault, "projects/new.png"), "x");
    at("projects").fire("rename", "new.png");
    // Those are looked at in order, so once this folder is seen they are done.
    mkdirSync(join(vault, "last"));
    at("").fire("rename", "last");
    await vi.waitFor(() => expect(folders()).toContain("last"));
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));

    at("projects/alpha").fire("change", "note.md");
    expect(onChange).toHaveBeenCalledTimes(2);
    at("projects/alpha").fire("rename", "note.md");
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("follows folders that are created, renamed and deleted", async () => {
    await started();

    mkdirSync(join(vault, "area/deep"), { recursive: true });
    at("").fire("rename", "area");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(folders()).toEqual(["", "area", "area/deep", "projects", "projects/alpha"]);

    renameSync(join(vault, "projects"), join(vault, "archive"));
    at("").fire("rename", "projects");
    at("").fire("rename", "archive");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3));
    expect(folders()).toEqual(["", "archive", "archive/alpha", "area", "area/deep"]);

    rmSync(join(vault, "area"), { recursive: true });
    at("").fire("rename", "area");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(4));
    expect(folders()).toEqual(["", "archive", "archive/alpha"]);
  });

  it.each(["ENOSPC", "EMFILE"])(
    "%s: releases every watcher, says so once, stays off",
    async (code) => {
      openError = (path) => (path.endsWith("alpha") ? code : null);
      start();
      await vi.waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
      expect(onNotice.mock.calls[0]?.[0]).toContain(code);
      expect(live()).toEqual([]);
      const tried = opened.length;
      openError = null;
      source.refresh();
      expect(opened).toHaveLength(tried);
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("asks for no pass when everything was watched before the caller's first one", async () => {
    rmSync(join(vault, "projects"), { recursive: true });
    start();
    await new Promise((r) => setTimeout(r, 50)); // the first scan ends
    expect(folders()).toEqual([""]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("watches a new folder whose name ends in .md", async () => {
    await started();
    mkdirSync(join(vault, "readme.md"));
    at("").fire("rename", "readme.md");
    await vi.waitFor(() => expect(folders()).toContain("readme.md"));
    at("readme.md").fire("rename", "note.md");
    expect(onChange).toHaveBeenCalled();
  });

  it("skips a folder it may not read, silently", async () => {
    openError = (path) => (path.endsWith("alpha") ? "EACCES" : null);
    start();
    await vi.waitFor(() => expect(folders()).toEqual(["", "projects"]));
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("a missing vault is silent, and watched from the first refresh after it is back", async () => {
    const parked = `${vault}-parked`;
    renameSync(vault, parked);
    openError = (path) => (path.startsWith(vault) ? "ENOENT" : null);
    start();
    expect(live()).toEqual([]);
    await new Promise((r) => setImmediate(r)); // the failed scan ends
    renameSync(parked, vault);
    openError = null;
    source.refresh();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(folders()).toHaveLength(3);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("survives a watcher error, and refresh() watches everything anew", async () => {
    await started();
    const broken = at("projects");
    broken.emit("error", Object.assign(new Error("stale"), { code: "ESTALE" }));
    expect(folders()).toEqual(["", "projects/alpha"]);
    const before = live();
    source.refresh();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1)); // it was unwatched for a while
    expect(folders()).toHaveLength(3);
    expect(before.every((w) => w.closed)).toBe(true);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("with native recursion, one watcher covers the vault under the same rules", async () => {
    start(true);
    expect(folders()).toEqual([""]);
    const w = at("");
    expect(w.options.recursive).toBe(true);
    w.fire("change", join(".obsidian", "workspace.json"));
    w.fire("change", join("projects", ".trash", "a.md"));
    w.fire("change", join("projects", "diagram.png"));
    expect(onChange).not.toHaveBeenCalled();
    w.fire("change", join("projects", "a.md"));
    expect(onChange).toHaveBeenCalledTimes(1);
    w.fire("rename", join("projects", "gone")); // could have been a folder
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    w.fire("rename", null);
    expect(onChange).toHaveBeenCalledTimes(3);
  });
});
