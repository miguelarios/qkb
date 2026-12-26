/** Finding and reading a vault's notes, for `ingestVault`.
 *
 * On a network folder every file costs a few round trips, so notes are read
 * ahead, several at once, and handed out in path order; nothing waits on the
 * event loop. A local disk answers in microseconds, less than an async read's
 * own overhead, so reading starts synchronous and switches to read-ahead, for
 * the rest of the pass, once reads prove slow.
 */

import { type BigIntStats, readFileSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readLimit } from "../threadpool.js";
import { fileSignature } from "./file-state.js";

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
  /** The file's signature, taken before its text was read. */
  signature?: string;
}

/** The outcome of reading one note; the error is thrown where the note is
 * processed, not where it was read ahead. */
export type NoteRead = { file: NoteFile } | { error: unknown } | typeof UNCHANGED;
/** The file still has the signature the caller knows, so it was not opened. */
export const UNCHANGED = { unchanged: true } as const;

/** `promise`, or null as soon as `signal` aborts: a hung file server must not
 * hold up a stop. */
export function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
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

/** `Stats.mtime` as Node gives it: rounded to the millisecond, where that of a
 * `BigIntStats` is cut off, which would change an undated note's timestamp. */
function mtimeOf({ mtimeNs }: BigIntStats): Date {
  const second = 1_000_000_000n;
  return new Date(Math.round(Number(mtimeNs / second) * 1000 + Number(mtimeNs % second) / 1e6));
}

async function readNote(
  path: string,
  known?: string,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<NoteFile | typeof UNCHANGED | null> {
  if (known !== undefined) {
    // If this fails, so does opening it, which is what gets reported.
    const stats = await stat(path, { bigint: true }).catch(() => null);
    if (stats !== null && fileSignature(stats) === known) return UNCHANGED;
  }
  const handle = await open(path, "r");
  try {
    const stats = await handle.stat({ bigint: true });
    if (stats.size > maxBytes) return null;
    const raw = await handle.readFile("utf-8");
    return { raw, mtime: mtimeOf(stats), signature: fileSignature(stats) };
  } finally {
    await handle.close();
  }
}

/** Returns a function that gives the outcome for the next of `paths`, in
 * order, or null when aborted. At most `readLimit()` files are in flight or
 * waiting for their turn, and none is started except by a call. A file that has
 * the signature given for it in `known` is reported as `UNCHANGED`, unopened. */
export function noteReader(
  paths: string[],
  signal?: AbortSignal,
  known: (string | undefined)[] = [],
): () => Promise<NoteRead | null> {
  const limit = readLimit();
  // null: larger than MAX_AHEAD_BYTES, still to be read.
  const ahead: Promise<NoteRead | null>[] = [];
  let taken = 0;
  let started = 0;
  let slowMs = 0;

  const outcome = (read: ReturnType<typeof readNote>): Promise<NoteRead | null> =>
    read.then(
      (file) => (file === null || file === UNCHANGED ? file : { file: file as NoteFile }),
      (error: unknown) => ({ error }),
    );

  return async () => {
    if (signal?.aborted) return null;
    const path = paths[taken++] as string;
    if (slowMs < SLOW_ALLOWANCE_MS) {
      started = taken;
      const start = performance.now();
      try {
        const signature = fileSignature(statSync(path, { bigint: true }));
        if (signature === known[taken - 1]) return UNCHANGED;
        return { file: { raw: readFileSync(path, "utf-8"), signature } };
      } catch (error) {
        return { error };
      } finally {
        slowMs = Math.max(0, slowMs + performance.now() - start - FAST_READ_MS);
      }
    }
    while (started < paths.length && started < taken - 1 + limit) {
      const read = readNote(paths[started] as string, known[started], MAX_AHEAD_BYTES);
      started++;
      ahead.push(outcome(read));
    }
    const read = await unlessAborted(ahead.shift() as Promise<NoteRead | null>, signal);
    if (read !== null || signal?.aborted) return read;
    return unlessAborted(outcome(readNote(path)), signal);
  };
}
