/** Keep the index fresh while a long-running process (the MCP server, or
 * `qkb watch`) is up: re-run the incremental ingest + embed on a timer.
 *
 * A timer, not filesystem events, is the baseline on purpose: sync clients
 * write through temp-file renames, and bind/network mounts often don't
 * deliver inotify events at all. The content-hash fast path makes a
 * no-change pass cheap, so polling every few minutes costs little.
 *
 * Filesystem events (src/ingest/changes.ts, `watch.events`) are only added on
 * top: they bring the next pass forward, and where none arrive the timer
 * works as if they did not exist. `eventPassAt` decides how soon, so that
 * neither an autosaving editor, a bulk sync nor a slow embedding provider
 * turns into back-to-back passes. After a failed pass events are ignored
 * until the timer gets one through, so a provider that is down is retried
 * (and reported) no more often than without them.
 *
 * Runs never overlap: the next one is scheduled only after the previous one
 * finishes, and `runNow()` joins a run already in flight. A failed run is
 * reported through `onError` and the loop keeps going — one bad pass (a
 * vault briefly unmounted, the embedding host down) must not take the
 * server with it.
 */

import type Database from "better-sqlite3";
import { type Config, configuredVaults } from "../config.js";
import type { EmbeddingProvider } from "../embed/types.js";
import type { IngestStats } from "../types.js";
import { type ChangeSource, type WatchChanges, watchVaults } from "./changes.js";
import { embedPending, ingestVault } from "./pipeline.js";

export interface ReindexResult {
  stats: IngestStats;
  /** Chunks embedded this pass (0 when no provider was given). */
  embedded: number;
}

/** One incremental pass: structural ingest, then embed whatever is pending.
 * With `provider` null only the keyword index is refreshed. An aborted
 * `signal` ends the pass early; the next one picks up what is left. */
export async function reindexOnce(
  conn: Database.Database,
  cfg: Config,
  provider: EmbeddingProvider | null,
  signal?: AbortSignal,
): Promise<ReindexResult> {
  const stats = await ingestVault(conn, cfg, { signal });
  const embedded =
    provider !== null && !signal?.aborted ? await embedPending(conn, cfg, provider, { signal }) : 0;
  return { stats, embedded };
}

/** An event-driven pass waits until no event came for this long... */
const QUIET_MS = 3_000;
/** ...but at most this long after the first one, if they never stop. */
const MAX_WAIT_MS = 60_000;
/** Pause after any pass before an event-driven one: at least this long... */
const MIN_GAP_MS = 15_000;
/** ...and this many times what that pass took, so these passes stay under 5%
 * of the time however large the vault or slow the embedding provider. */
const GAP_FACTOR = 20;

/** When the pass for events first and last seen at these times is due, given
 * when the previous pass ended and how long it took (all in ms). */
export function eventPassAt(
  events: { first: number; last: number },
  prev: { end: number; took: number },
): number {
  return Math.max(
    Math.min(events.last + QUIET_MS, events.first + MAX_WAIT_MS),
    prev.end + Math.max(MIN_GAP_MS, GAP_FACTOR * prev.took),
  );
}

export interface WatchOptions {
  /** Seconds between the end of one run and the start of the next. */
  intervalSec: number;
  /** Run once immediately on start (default true). */
  runOnStart?: boolean;
  onRun?: (result: ReindexResult) => void;
  onError?: (error: unknown) => void;
  /** Called at most once, when file watching had to be given up. */
  onNotice?: (message: string) => void;
  /** Source of filesystem events (default: `watchVaults`, or null when
   * `cfg.watchEvents` is off). */
  watchChanges?: WatchChanges | null;
}

export interface Watcher {
  /** Run a pass now (or join the one in flight) and resolve with its result;
   * resolves null if that pass failed. */
  runNow(): Promise<ReindexResult | null>;
  /** Stop scheduling passes, cut an in-flight one short (after its current
   * note or embedding batch) and wait for it to end. */
  stop(): Promise<void>;
}

export function startWatch(
  conn: Database.Database,
  cfg: Config,
  provider: EmbeddingProvider | null,
  options: WatchOptions,
): Watcher {
  const { intervalSec, runOnStart = true, onRun, onError, onNotice } = options;
  const { watchChanges = cfg.watchEvents ? watchVaults : null } = options;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<ReindexResult | null> | null = null;
  let changes: ChangeSource | null = null;
  let events: { first: number; last: number } | null = null; // not yet picked up
  let eventTimer: NodeJS.Timeout | null = null;
  let prev = { end: Number.NEGATIVE_INFINITY, took: 0 };
  let failed = false;

  const schedule = (): void => {
    if (abort.signal.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      changes?.refresh();
      void runNow();
    }, intervalSec * 1000);
    // Never keep the process alive just for the next re-index.
    timer.unref();
  };

  /** Run the pass that `events` ask for, once it is due. */
  const scheduleEventPass = (): void => {
    if (abort.signal.aborted || eventTimer || inFlight || failed || !events) return;
    const wait = eventPassAt(events, prev) - performance.now();
    if (wait <= 0) {
      void runNow();
      return;
    }
    // Later than the timer is pointless (and could overflow setTimeout).
    eventTimer = setTimeout(
      () => {
        eventTimer = null;
        scheduleEventPass(); // more events may have moved it back
      },
      Math.min(Math.ceil(wait), intervalSec * 1000),
    );
    eventTimer.unref();
  };

  const onChange = (): void => {
    const now = performance.now();
    events = { first: events?.first ?? now, last: now };
    scheduleEventPass();
  };

  const runNow = (): Promise<ReindexResult | null> => {
    if (inFlight) return inFlight;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (eventTimer) {
      clearTimeout(eventTimer);
      eventTimer = null;
    }
    events = null; // this pass sees them; later ones ask for another
    const start = performance.now();
    inFlight = (async () => {
      failed = true;
      try {
        const result = await reindexOnce(conn, cfg, provider, abort.signal);
        failed = false;
        onRun?.(result);
        return result;
      } catch (e) {
        onError?.(e);
        return null;
      } finally {
        const end = performance.now();
        prev = { end, took: end - start };
        inFlight = null;
        schedule();
        scheduleEventPass();
      }
    })();
    return inFlight;
  };

  if (watchChanges) {
    const roots = configuredVaults(cfg).map((v) => v.path);
    changes = watchChanges(roots, onChange, (message) => onNotice?.(message));
  }
  if (runOnStart) {
    void runNow();
  } else {
    schedule();
  }

  return {
    runNow,
    async stop() {
      abort.abort();
      changes?.close();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (eventTimer) {
        clearTimeout(eventTimer);
        eventTimer = null;
      }
      if (inFlight) await inFlight;
    },
  };
}

/** Human one-liner for a pass, or null when nothing changed (so an idle
 * server's log stays quiet). */
export function describeRun(r: ReindexResult): string | null {
  const s = r.stats;
  if (s.indexed + s.updated + s.deindexed + r.embedded === 0) return null;
  return (
    `re-index: indexed ${s.indexed}  updated ${s.updated}  deindexed ${s.deindexed}` +
    `  embedded ${r.embedded}  (${s.scanned} scanned)`
  );
}
