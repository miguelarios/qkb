/** Finding and reading a vault's notes, for `ingestVault`.
 *
 * On a network folder every file costs a few round trips, so notes are read
 * ahead, several at once, and handed out in path order; nothing waits on the
 * event loop. A local disk answers in microseconds, less than an async read's
 * own overhead, so reading starts synchronous and switches to read-ahead, for
 * the rest of the pass, once reads prove slow.
 */

import { readFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readLimit } from "../threadpool.js";

/** A synchronous read slower than this, on average, is worth reading ahead. */
const FAST_READ_MS = 0.05;
/** Total time over that average before switching, so one hiccup doesn't. */
const SLOW_ALLOWANCE_MS = 5;
/** A larger file is read when its turn comes, so the files waiting for theirs
 * never hold more than this much each. */
const MAX_AHEAD_BYTES = 256 * 1024;

export interface NoteFile {
  raw: string;
  /** Unset when it was not fetched along with the text. */
  mtime?: Date;
}

/** The outcome of reading one note; the error is thrown where the note is
 * processed, not where it was read ahead. */
export type NoteRead = { file: NoteFile } | { error: unknown };

/** `promise`, or null as soon as `signal` aborts: a hung file server must not
 * hold up a stop. */
function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(null);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Every `*.md` file under `vault` (absolute paths), sorted; null when
 * aborted. Mirrors pipeline.py's `sorted(vault.rglob("*.md"))` minus any note
 * with a dot-prefixed part in its vault-relative path (e.g. inside
 * `.obsidian/`), so dot folders are not entered. Symlinks are not followed.
 * Python compares whole path strings; for the ASCII paths this project deals
 * in, JS's default string sort is equivalent. */
export async function vaultFiles(vault: string, signal?: AbortSignal): Promise<string[] | null> {
  const files: string[] = [];
  const waiting: (() => void)[] = [];
  let free = readLimit();
  let stopped = false;

  const list = async (dir: string) => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return stopped ? [] : await readdir(dir, { withFileTypes: true });
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
  const walk = async (dir: string): Promise<void> => {
    const subfolders: Promise<void>[] = [];
    for (const entry of await list(dir)) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = walk(full);
        sub.catch(() => {}); // reported below, unless an earlier one failed
        subfolders.push(sub);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(full);
      }
    }
    // In order, so of several unreadable folders the first is reported.
    for (const sub of subfolders) await sub;
  };

  try {
    return await unlessAborted(
      walk(vault).then(() => files.sort()),
      signal,
    );
  } finally {
    stopped = true;
  }
}

async function readNote(path: string, maxBytes = Number.POSITIVE_INFINITY) {
  const handle = await open(path, "r");
  try {
    const { size, mtime } = await handle.stat();
    return size > maxBytes ? null : { raw: await handle.readFile("utf-8"), mtime };
  } finally {
    await handle.close();
  }
}

/** Returns a function that gives the outcome for the next of `paths`, in
 * order, or null when aborted. At most `readLimit()` files are in flight or
 * waiting for their turn, and none is started except by a call. */
export function noteReader(paths: string[], signal?: AbortSignal): () => Promise<NoteRead | null> {
  const limit = readLimit();
  // null: larger than MAX_AHEAD_BYTES, still to be read.
  const ahead: Promise<NoteRead | null>[] = [];
  let taken = 0;
  let started = 0;
  let slowMs = 0;

  const outcome = (read: Promise<NoteFile | null>): Promise<NoteRead | null> =>
    read.then(
      (file) => file && { file },
      (error: unknown) => ({ error }),
    );

  return async () => {
    if (signal?.aborted) return null;
    const path = paths[taken++] as string;
    if (slowMs < SLOW_ALLOWANCE_MS) {
      started = taken;
      const start = performance.now();
      try {
        return { file: { raw: readFileSync(path, "utf-8") } };
      } catch (error) {
        return { error };
      } finally {
        slowMs = Math.max(0, slowMs + performance.now() - start - FAST_READ_MS);
      }
    }
    while (started < paths.length && started < taken - 1 + limit) {
      ahead.push(outcome(readNote(paths[started++] as string, MAX_AHEAD_BYTES)));
    }
    const read = await unlessAborted(ahead.shift() as Promise<NoteRead | null>, signal);
    if (read !== null || signal?.aborted) return read;
    return unlessAborted(outcome(readNote(path)), signal);
  };
}
