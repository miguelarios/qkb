/** Filesystem events for the watch loop (src/ingest/watch.ts): call
 * `onChange` when something ingest would read may have changed. Only a hint
 * that brings the next pass forward. The timer still finds whatever is missed
 * here, so every failure ends in "no more events", never in an error.
 *
 * On Linux each folder gets its own watcher, rather than one
 * `fs.watch(vault, { recursive: true })`: in Node 20 and 22 that is emulated
 * with a watch per FILE (14,000 instead of 2,000 for 10,000 notes in 2,000
 * folders), and it goes deaf to a note once a sync client has replaced it by
 * a rename. macOS and Windows have native recursion: one watcher per vault.
 */

import { type FSWatcher, watch } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export interface ChangeSource {
  /** Watch every folder anew, to recover from what events can't tell: a
   * vault remounted over the old folder, an overflowed event queue. */
  refresh(): void;
  close(): void;
}

export type WatchChanges = (
  roots: string[],
  onChange: () => void,
  onNotice: (message: string) => void,
) => ChangeSource;

/** Errors that would hit every folder. On these all watchers are released for
 * good: the inotify limit is shared with the user's other programs. */
const GIVE_UP = new Set([
  "ENOSPC",
  "EMFILE",
  "ENFILE",
  "ENOSYS",
  "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
]);

const NATIVE_RECURSION = process.platform === "darwin" || process.platform === "win32";

/** `watchFn` and `recursive` are parameters for the tests. */
export function watchVaults(
  vaultPaths: string[],
  onChange: () => void,
  onNotice: (message: string) => void,
  watchFn: typeof watch = watch,
  recursive = NATIVE_RECURSION,
): ChangeSource {
  const roots = vaultPaths.map((p) => resolve(p));
  const watchers = new Map<string, FSWatcher>(); // folder -> its watcher
  const queue = new Set<string>(); // paths to look at again, one at a time
  /** Set once the caller may have started a pass: what is watched only from
   * then on may have changed after that pass read it. */
  let started = false;
  let busy = false;
  let closed = false;

  const close = (): void => {
    closed = true;
    queue.clear();
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };

  const onFailure = (e: unknown): void => {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    // Anything else (folder gone, not readable) concerns one folder only.
    if (closed || !GIVE_UP.has(code)) return;
    close();
    onNotice(`cannot watch for file changes (${code}); re-indexing on the timer only`);
  };

  const onEvent = (dir: string, type: string, name: string | null): void => {
    if (closed) return;
    if (name === null) {
      onChange(); // the platform did not say what changed
      return;
    }
    // Same rules as `vaultFiles` in pipeline.ts: `*.md`, no dot-prefixed part.
    if (name.split(sep).some((part) => part.startsWith("."))) return;
    const note = name.endsWith(".md");
    if (note) onChange();
    // Without native recursion a folder needs a watcher, even one named `x.md`.
    if (type === "rename" && !(note && recursive)) {
      queue.add(join(dir, name)); // created, deleted or renamed: maybe a folder
      drain();
    }
  };

  const open = (dir: string): boolean => {
    let w: FSWatcher;
    try {
      w = watchFn(dir, { persistent: false, recursive }, (type, name) => onEvent(dir, type, name));
    } catch (e) {
      onFailure(e);
      return false;
    }
    w.on("error", (e) => {
      w.close();
      if (watchers.get(dir) === w) watchers.delete(dir);
      onFailure(e);
    });
    watchers.get(dir)?.close(); // only now, so no event falls in between
    watchers.set(dir, w);
    return true;
  };

  /** Watch `top` and the folders below it, and drop watchers of folders no
   * longer there. True if one may hold notes that the last pass missed. */
  const scan = async (top: string): Promise<boolean> => {
    const found = new Set<string>();
    let added = false;
    const stack = [top];
    for (let dir = stack.pop(); dir !== undefined && !closed; dir = stack.pop()) {
      const known = watchers.has(dir);
      // Watch first, then list: a folder created in between shows up in one.
      if (!open(dir)) continue;
      found.add(dir);
      if (!known && started) added = true;
      if (recursive) break;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) stack.push(join(dir, entry.name));
      }
    }
    if (!closed) drop(top, found);
    return added;
  };

  const drop = (top: string, except?: Set<string>): void => {
    for (const [dir, w] of watchers) {
      if ((dir === top || dir.startsWith(join(top, sep))) && !except?.has(dir)) {
        w.close();
        watchers.delete(dir);
      }
    }
  };

  const work = async (): Promise<void> => {
    for (const path of queue) {
      queue.delete(path);
      if (roots.includes(path)) {
        if ((await scan(path)) && !closed) onChange();
        continue;
      }
      const st = await lstat(path).catch(() => null);
      if (closed) return;
      const known = watchers.has(path);
      if (st?.isDirectory()) {
        if (!recursive) await scan(path);
        if (!closed) onChange(); // after the scan: the pass sees what it missed
      } else if (known || (recursive && st === null)) {
        // With one watcher per vault nothing tells a deleted folder from a
        // deleted attachment, so either one counts.
        drop(path);
        onChange();
      }
    }
  };

  const drain = (): void => {
    if (busy) return;
    busy = true;
    work()
      .catch(close) // unexpected: leave it to the timer
      .finally(() => {
        busy = false;
      });
  };

  const refresh = (): void => {
    if (closed) return;
    for (const root of roots) queue.add(root);
    drain();
  };

  refresh();
  started = true;
  return { refresh, close };
}
