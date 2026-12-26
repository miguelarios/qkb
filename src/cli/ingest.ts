/** `ingest` (structural) and `embed` (vectors) commands. Ports `ingest`/
 * `embed` from `legacy/python/src/qkb/cli.py`, including progress rendering,
 * grouped skip reporting, and graceful Ctrl-C.
 *
 * Ctrl-C design (fix round 1 — see ts-task-15-report.md): a SIGINT handler
 * calling `process.exit()` directly cannot reliably run at all during a
 * synchronous, no-real-yield-point loop (structural ingest with the `fake`
 * provider never truly returns to the event loop) — Node just never gets a
 * chance to invoke it until the pipeline call's promise settles, by which
 * point the whole thing has already finished. Fixed by making this
 * cooperative instead of signal-driven-and-abrupt: SIGINT here only calls
 * `AbortController.abort()`; `ingestVault`/`embedPending` (src/ingest/
 * pipeline.ts) do the actual work of yielding to the event loop and checking
 * `signal.aborted` between iterations, so the abort request is guaranteed a
 * chance to be observed regardless of provider/loop synchronicity. Once the
 * pipeline call returns, this checks whether it stopped early and only then
 * prints the abort message and exits 130 — a plain, deterministic
 * post-hoc decision, not a race against when the OS delivers the signal.
 *
 * Unexpected errors from `ingestVault`/`embedPending` are not caught here —
 * they propagate to the `action()` wrapper each command is registered with
 * (see `./shared.ts`), which prints a clean one-line message and exits 1
 * rather than a raw stack trace. */
import { relative, sep } from "node:path";
import type { Command } from "commander";
import { configuredVaults } from "../config.js";
import { Storage } from "../db/storage.js";
import { getProvider } from "../embed/provider.js";
import { VectorImporter } from "../ingest/import.js";
import { embedPending, ingestVault } from "../ingest/pipeline.js";
import { createDownloadProgressRenderer, createProgressRenderer } from "./progress.js";
import { action, cfg, openDb, shorten } from "./shared.js";

export const INGEST_ABORT_MESSAGE = "\nAborted. Re-run `qkb ingest` to continue.";
export const EMBED_ABORT_MESSAGE = "\nAborted. Progress is saved — re-run `qkb embed` to resume.";

/** Prints the command-specific abort message and exits 130 (the standard
 * 128+SIGINT convention) — the "we actually stopped early" half of Ctrl-C
 * handling. Exported standalone so its message/exit-code contract is
 * directly unit-testable without needing a real signal or a real pipeline
 * run (see test/cli.test.ts). */
export function reportAbortAndExit(message: string): never {
  console.log(message);
  process.exit(130);
}

/** Group skips by reason (most-frequent first, ties in first-seen order —
 * a `Map`'s insertion-ordered iteration plus a stable sort both preserve
 * that), then render the cli.py-equivalent summary block: a count line, a
 * `-v`-gated per-file listing, and a hint otherwise. Ports the
 * `Counter`-based block in cli.py's `ingest`. */
export function summarizeSkips(skips: Array<[string, string]>, verbose: boolean): string[] {
  if (skips.length === 0) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const [, reason] of skips) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const byCount = [...counts.entries()].sort((a, b) => b[1] - a[1]);

  const lines = [`⚠ ${skips.length} note(s) skipped (not searchable):`];
  for (const [reason, n] of byCount) {
    lines.push(`    ${n} × ${reason}`);
  }
  if (verbose) {
    for (const [rel, reason] of skips) {
      lines.push(`      ${reason.padEnd(16)} ${rel}`);
    }
  } else {
    lines.push(
      "  add an `id:` (and a `created:`/`date:`) to include them; `qkb ingest -v` lists them",
    );
  }
  return lines;
}

export async function runIngest(opts: {
  full?: boolean;
  verbose?: boolean;
  importFrom?: string[];
}): Promise<void> {
  const cfgObj = cfg();
  const conn = openDb(cfgObj);

  // --import-from (#60): the provider is only asked for its model name and
  // dimension (constructing one never loads or downloads a model).
  let importer: VectorImporter | null = null;
  if (opts.importFrom && opts.importFrom.length > 0) {
    const provider = await getProvider(cfgObj);
    importer = VectorImporter.open(opts.importFrom, provider.modelName, provider.dimension, (msg) =>
      console.error(`⚠ ${msg}`),
    );
  }

  const skips: Array<[string, string]> = [];
  const vaults = configuredVaults(cfgObj);
  const onSkip = (path: string, reason: string): void => {
    // Show the path relative to the vault it came from; prefix the vault
    // name only when there's more than one.
    const vault = vaults.find((v) => !relative(v.path, path).startsWith("..")) ?? vaults[0];
    const rel = relative(vault?.path ?? cfgObj.vaultPath, path)
      .split(sep)
      .join("/");
    skips.push([vaults.length > 1 && vault ? `${vault.name}/${rel}` : rel, reason]);
  };

  const renderer = createProgressRenderer();
  const onProgress = (done: number, total: number, current: string | null): void => {
    const desc = current === null ? "Indexing" : `Indexing ${shorten(current)}`;
    renderer.tick(done, total, desc);
  };

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);

  let stats: Awaited<ReturnType<typeof ingestVault>>;
  try {
    stats = await ingestVault(conn, cfgObj, {
      full: opts.full,
      onProgress,
      onSkip,
      signal: controller.signal,
      importFrom: importer,
    });
  } finally {
    process.off("SIGINT", onSigint);
    renderer.stop();
    importer?.close();
  }

  if (controller.signal.aborted) {
    reportAbortAndExit(INGEST_ABORT_MESSAGE);
  }

  let summary = `✓ indexed ${stats.indexed}  updated ${stats.updated}  unchanged ${stats.unchanged}`;
  if (stats.deindexed) {
    summary += `  deindexed ${stats.deindexed}`;
  }
  summary += `  (${stats.scanned} scanned)`;
  console.log(summary);
  if (importer !== null) {
    console.log(
      `✓ imported ${stats.vectorsImported ?? 0} vector(s) from ${importer.sourceCount} ` +
        `database(s)`,
    );
  }

  if (stats.withoutId) {
    console.log(`${stats.withoutId} note(s) have no \`id\` and were not indexed`);
  }
  for (const line of summarizeSkips(skips, Boolean(opts.verbose))) {
    console.log(line);
  }

  const st = new Storage(conn, cfgObj.vaultName).stats();
  const pending = st.chunks - (st.vectors ?? 0);
  if (pending) {
    console.log(
      `${pending} chunk(s) need embedding for semantic search — run qkb embed  ` +
        "(keyword search works now)",
    );
  }
}

export async function runEmbed(opts: { full?: boolean }): Promise<void> {
  const cfgObj = cfg();
  const conn = openDb(cfgObj);
  // getProvider() is always I/O-free — every provider's constructor only
  // reads config (see src/embed/*.ts) — so constructing it up front never
  // triggers a model load/download. The guard against a stale model/dim
  // (see embedPending() below) relies on `provider.modelName`/`.dimension`
  // being available unconditionally, so it must always be constructed.
  // The download renderer is likewise safe to build unconditionally
  // (createDownloadProgressRenderer() does no I/O either) — it only ever
  // renders anything if the `llama` provider actually downloads a GGUF
  // during the warmup call below.
  const downloadRenderer = createDownloadProgressRenderer();
  const provider = await getProvider(cfgObj, {
    onDownloadProgress: (received, total) => downloadRenderer.update(received, total),
  });

  // Skip the warmup call — the actual first real `embed()` call, and the
  // thing that resolves/downloads/loads a model (e.g. llama's GGUF; see
  // src/embed/llama.ts's docstring) — when there's nothing to embed and no
  // `--full`: on a fully-embedded index (e.g. `qkb embed` run twice in a
  // row) that would otherwise trigger a model load for zero benefit.
  // `--full` always needs a live provider (it re-embeds everything
  // regardless of `pendingChunks()`); real pending work needs it too.
  // Deliberately NOT skipping `embedPending()` itself below: its model/dim
  // consistency guard must always run, pending work or not, so a `qkb
  // embed` against a changed model still fails fast with the `--full`
  // remedy message even when there's nothing new to embed — mirrors
  // pipeline.py's `embed_pending` ordering (guard first, then the
  // 0-pending no-op).
  const needsWarmup = opts.full || new Storage(conn, cfgObj.vaultName).pendingChunks().length > 0;
  if (needsWarmup) {
    console.log("Loading embedding model (first run downloads it)…");
    try {
      await provider.embed(["warmup"]);
    } catch (e) {
      throw new Error(
        `could not load embedding model: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      downloadRenderer.stop();
    }
  }

  const renderer = createProgressRenderer();
  const onProgress = (done: number, total: number): void => {
    renderer.tick(done, total, "Embedding");
  };

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);

  let n: number;
  try {
    n = await embedPending(conn, cfgObj, provider, {
      full: opts.full,
      onProgress,
      signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", onSigint);
    renderer.stop();
  }

  if (controller.signal.aborted) {
    reportAbortAndExit(EMBED_ABORT_MESSAGE);
  }

  // Notes re-ingested by another process during the run: see embedPending().
  const left = new Storage(conn, cfgObj.vaultName).pendingChunks().length;
  if (n === 0 && left === 0) {
    console.log("✓ all chunks already embedded");
  } else {
    console.log(`✓ embedded ${n} chunk(s)`);
  }
  if (left > 0) {
    console.log(`${left} chunk(s) changed or added meanwhile — run qkb embed again`);
  }
}

export function registerIngestCommands(program: Command): void {
  program
    .command("ingest")
    .description("Build the keyword index (fast, no model needed). Run `qkb embed` after.")
    .option(
      "--full",
      "re-chunk every note (e.g. after changing chunk settings); the next embed redoes every vector",
    )
    .option("-v, --verbose", "list every skipped note")
    .option(
      "--import-from <db...>",
      "copy vectors for unchanged chunks from other qkb databases (same model) instead of re-embedding",
    )
    .action(action(runIngest));

  program
    .command("embed")
    .description("Compute vectors for chunks that need them. Resumable — safe to Ctrl-C.")
    .option("--full", "re-embed every chunk (e.g. after changing the model)")
    .action(action(runEmbed));
}
