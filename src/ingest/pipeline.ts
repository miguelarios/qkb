/** Ingestion orchestration: walk, diff, chunk, store, embed (DESIGN.md §7.1).
 *
 * Ported from `legacy/python/src/qkb/ingest/pipeline.py`: `ingestVault` ports
 * `ingest_vault` (both the `provider=None` STRUCTURAL path used by `qkb
 * ingest` — chunks stored WITHOUT vectors, so keyword/BM25 search works
 * immediately — and the inline-embed path taken when a provider is passed,
 * used by tests and any caller wanting ingest+embed in one shot); `embedPending`
 * ports `embed_pending`, the resumable second phase driven by `qkb embed`
 * that fills vectors in for chunks the structural pass left pending.
 *
 * The correctness-critical piece of `ingestVault` is the deletion sweep with
 * parse-failure protection (`parseFailedIds` / `unresolvedFailures`): it
 * de-indexes a previously-indexed doc ONLY when its file is genuinely gone or
 * the note is a true opt-out — never when the file is present-but-transiently-
 * unparseable, or when any file failed to parse at a path we can't link back
 * to a prior doc id (the renamed-and-failed signature). See pipeline.py's
 * block comment above the sweep for the full rationale; this port is
 * branch-for-branch equivalent.
 *
 * `embedPending`'s resumability contract: the (model, dim) is committed up
 * front (after any rebuild), and each batch's `writeVectors` call is its own
 * transaction (Storage already does this) — so an interruption (Ctrl-C, a
 * provider crash) partway through leaves every already-written batch
 * committed, and a re-run resumes from `pendingChunks()` rather than
 * restarting.
 *
 * Yielding: on a fast disk the structural ingest never truly awaits anything
 * (nor does the fake provider's `embed()`), so on its own it would hold the
 * event loop for the whole pass — 90 s for a first index of 10,000 notes —
 * and an MCP server running it from the watch loop could not answer a request
 * until it ended. (Notes on a slow disk are awaited: see vault-files.ts.)
 * `ingestVault` therefore gives the loop a real macrotask turn (`setImmediate`
 * from `node:timers/promises`, which lets pending I/O, timers and signal
 * callbacks run) whenever it has worked for `YIELD_AFTER_MS`, between notes
 * and between deletions. Every write is its own synchronous transaction, so
 * none is ever open across a yield. One note is never split: a huge one still
 * holds the loop until it is stored.
 *
 * Cooperative cancellation (`options.signal`): those turns also let a caller's
 * own `SIGINT` handler (which calls `AbortController.abort()`) run;
 * `signal.aborted` is checked before every file. On abort, `ingestVault`
 * stops before touching another file and returns immediately — skipping the
 * deletion sweep and the final embedding-config commit entirely, mirroring
 * how Python's `KeyboardInterrupt` propagates out of `ingest_vault` mid-loop
 * in `pipeline.py` (nothing after the `for` loop ever runs). An abort during
 * the sweep stops it before the next deletion; the next pass finishes it.
 * `embedPending` yields and checks before every batch when it has a `signal`
 * (already-written batches stay committed per its normal resumability
 * contract above).
 */

import { basename, join, relative, sep } from "node:path";
import { setImmediate as setImmediateAsync } from "node:timers/promises";
import type Database from "better-sqlite3";
import { type Config, configuredVaults, type Vault } from "../config.js";
import { vectorTableDimension } from "../db/schema.js";
import { contentHash, metadataHash, Storage } from "../db/storage.js";
import type { EmbeddingProvider } from "../embed/types.js";
import { embeddingText, type IngestStats, type ParsedNote, renderFields } from "../types.js";
import { chunkText } from "./chunker.js";
import { FileStates, forgetOtherVaults } from "./file-state.js";
import type { VectorImporter } from "./import.js";
import { NoteDataError, parseNote } from "./parser.js";
import { noteReader, unlessAborted, vaultFiles } from "./vault-files.js";

export interface IngestOptions {
  /** Inline-embed path: chunk AND embed every note as it's ingested (the
   * old single-pass behavior). Omitted/null (the default, driven by `qkb
   * ingest`) stores chunks WITHOUT vectors — `embedPending` fills them in
   * later. Only this path applies the model/dim consistency guard, the
   * `ingest_in_progress` sentinel, and the vector-table rebuild on `--full`. */
  provider?: EmbeddingProvider | null;
  /** Re-chunk and re-upsert every note, ignoring the stat and content-hash fast paths.
   * No stored vector is kept, so the next `embedPending` recomputes them all:
   * the index cannot tell that `doc_template` or a model's weights changed.
   * With a provider, also rebuilds+re-embeds the whole vault under the
   * provider's (possibly new) model/dim. */
  full?: boolean;
  /** Called before each file with (filesDoneSoFar, totalFiles, currentRelPath)
   * and once more at the end with (total, total, null). */
  onProgress?: (done: number, total: number, current: string | null) => void;
  /** Called with (absPath, reason) for every skipped-but-noteworthy note.
   * Reasons: `no id`, `no date`, `duplicate id (also …)`, `parse error: …`.
   * A true opt-out (parseNote returns null) is silently ignored, NOT reported. */
  onSkip?: (path: string, reason: string) => void;
  /** Cooperative cancellation — see the module docstring. Checked once per
   * file; when aborted, the loop stops before the next file and the deletion
   * sweep / embedding-config commit are skipped. */
  signal?: AbortSignal;
  /** Internal, for the watch loop's event-driven passes: false leaves notes
   * whose files are gone in the index, for a later full pass to remove. Such
   * a pass often runs while a sync is still replacing files, and a note that
   * comes back would have to be embedded again. Only a note whose path now
   * holds another indexed note is removed, or both would be found there. */
  sweep?: boolean;
  /** `qkb ingest --import-from` (#60): other qkb databases to copy vectors
   * from instead of embedding. Inline-embed path: each chunk found there is
   * not sent to the provider. Both paths: after the walk, every chunk still
   * without a vector is looked up too, so a later `qkb embed` only embeds
   * what no source had. See src/ingest/import.ts for what must match. */
  importFrom?: VectorImporter | null;
}

export interface EmbedOptions {
  /** Clear every vector and re-embed the whole vault under the provider's
   * current model/dim, instead of refusing on a model/dim mismatch. */
  full?: boolean;
  /** Chunks per `writeVectors` transaction. Each batch commits independently,
   * so an interruption keeps prior batches and a re-run resumes from the
   * remaining `pendingChunks()`. Default: 64, or for a remote provider the
   * size of one request, so a failed request loses no finished one. */
  batchSize?: number;
  /** Called after each batch with (chunksDoneSoFar, totalPending, null). */
  onProgress?: (done: number, total: number, current: string | null) => void;
  /** Cooperative cancellation — see the module docstring. Checked (with a
   * yield first) once per batch; when aborted, the loop stops before the
   * next batch. Already-written batches stay committed. */
  signal?: AbortSignal;
}

/** How long `ingestVault` works before letting the event loop turn. */
const YIELD_AFTER_MS = 5;

/** Returns a function to await between units of work: it yields a real
 * macrotask once `YIELD_AFTER_MS` has passed since the last yield (or since
 * the pacer was made), and resolves true when `signal` is aborted. */
function makePacer(signal?: AbortSignal): () => Promise<boolean> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last >= YIELD_AFTER_MS) {
      await setImmediateAsync();
      last = performance.now();
    }
    return signal?.aborted ?? false;
  };
}

/** Short, user-facing reason for a skipped note (from a NoteDataError). Ports
 * pipeline.py's `_skip_reason`. */
function skipReason(msg: string): string {
  if (msg.includes("no parseable date")) return "no date";
  if (msg.includes("no id")) return "no id";
  return "data error";
}

/**
 * Build the structural index (documents, chunks, BM25/FTS) from the vault.
 * With no `provider` (the default, driven by `qkb ingest`) chunks are stored
 * WITHOUT vectors — fast, keyword-searchable immediately — and `embedPending`
 * fills vectors in later. With a `provider`, vectors are written inline (the
 * old single-pass behavior; used by tests and any caller wanting ingest+embed
 * in one shot). The vector-consistency guards and the model/dim commit only
 * apply to the inline-embed path.
 *
 * Incremental: a file whose stat did not change is not opened (see
 * file-state.ts), unchanged bodies are skipped (frontmatter-only changes still
 * refresh metadata), and a deletion sweep de-indexes docs whose files are
 * gone — guarded so a transient parse failure never causes silent search data
 * loss. Ports `ingest_vault` from pipeline.py branch-for-branch, including the
 * inline-embed path.
 */
export async function ingestVault(
  conn: Database.Database,
  cfg: Config,
  options: IngestOptions = {},
): Promise<IngestStats> {
  const { provider = null, full = false, onProgress, onSkip, signal, importFrom = null } = options;
  const { sweep = true } = options;
  const storage = new Storage(conn, cfg.vaultName);
  const pace = makePacer(signal);
  let rebuilt = false;

  if (importFrom !== null) {
    // Imported vectors must belong to the model this index is (or will be)
    // embedded with, or they would be mixed with another model's vectors.
    const model = importFrom.modelName;
    const dim = importFrom.dimension;
    if (provider !== null && (provider.modelName !== model || provider.dimension !== dim)) {
      throw new Error(
        `--import-from was opened for ${model} d${dim} but the provider is ` +
          `${provider.modelName} d${provider.dimension}`,
      );
    }
    if (provider === null) {
      const committed = storage.storedEmbeddingConfig();
      const tableDim = vectorTableDimension(conn);
      if (
        tableDim !== dim ||
        (committed !== null && (committed[0] !== model || committed[1] !== dim))
      ) {
        const have = committed !== null ? `${committed[0]} d${committed[1]}` : `d${tableDim}`;
        throw new Error(
          `--import-from: this index holds vectors from ${have}, but the configured model is ` +
            `${model} d${dim}. Run \`qkb embed --full\` first, or point the config at a new database.`,
        );
      }
    }
  }

  if (provider !== null && full) {
    // A --full re-embed always starts from a clean vector index at the
    // currently-configured dimension, and always re-embeds every document
    // below (see the `full` checks in the loop) - so the guard doesn't apply
    // here. Do NOT commit the new model/dim into embedding_config yet: that
    // only happens after the loop below completes without exception, so an
    // interrupted run still fails the guard on the next plain ingest instead
    // of silently mixing old/new vectors.
    // Mark the in-progress sentinel now too (before the loop): an
    // interruption partway through - even with the SAME model/dim as before,
    // which checkEmbeddingConfig alone would not catch - must also force the
    // next plain ingest to fail rather than silently leaving un-reached docs
    // without chunks_vec entries.
    // Mark the sentinel BEFORE checking/rebuilding the vector table:
    // rebuildVectorIndex drops+recreates chunks_vec and commits, so a crash
    // in the window between that commit and the sentinel commit would
    // otherwise leave the vector index wiped with no sentinel set and the
    // old config still valid - undetectable.
    storage.markIngestInProgress();
    // Only DROP/recreate chunks_vec when the embedding dimension actually
    // changed. An unconditional rebuild would wipe a perfectly good vector
    // index on every --full, leaving a concurrent reader (the long-lived MCP
    // server) staring at an empty-then-slowly-refilling index for the entire
    // run even when nothing about the dimension changed. `connect()` already
    // created chunks_vec at provider.dimension for a fresh DB, so when the
    // dimension is unchanged there is nothing to rebuild.
    rebuilt = vectorTableDimension(conn) !== provider.dimension;
    if (rebuilt) {
      storage.rebuildVectorIndex(provider.dimension);
    }
  } else if (provider !== null) {
    if (storage.isIngestInProgress()) {
      throw new Error(
        "A previous --full re-embed did not complete. " +
          "Re-run with --full to finish re-embedding.",
      );
    }
    if (!storage.checkEmbeddingConfig(provider.modelName, provider.dimension)) {
      throw new Error(
        "Embedding model/config changed since last ingest. " +
          "Run with --full to re-embed the whole vault.",
      );
    }
  }

  const stats: IngestStats = {
    scanned: 0,
    indexed: 0,
    updated: 0,
    unchanged: 0,
    deindexed: 0,
    skipped: 0,
    withoutId: 0,
  };

  // Multiple vaults share one index. Note ids stay globally unique (the `id`
  // property is what makes a note a note), so `seen` spans every vault and a
  // second vault claiming the same id is reported as a duplicate, exactly
  // like a duplicate within one vault. File paths are only unique per vault,
  // so everything path-keyed below is per vault.
  const vaults = configuredVaults(cfg);
  const declaredFields = Object.keys(cfg.fields ?? {});
  // Batch the per-unchanged-doc metadata-hash SELECT into one upfront query.
  const metaHashes = storage.allMetadataHashes(); // doc id -> stored metadata_hash
  const missingLines = storage.docsMissingLines();
  const seen = new Map<string, string>(); // note id -> first abs path claiming it this run

  interface VaultRun {
    vault: Vault;
    storage: Storage;
    // Single scan: everything the sweep needs is derived from this one
    // indexedPaths() snapshot (taken before this run) rather than a second
    // full-table scan.
    indexedPaths: Map<string, string>; // file_path -> id
    previouslyIndexed: Set<string>; // doc ids
    // Doc ids whose backing file still exists but raised while parsing this
    // run (e.g. a note saved mid-edit with malformed frontmatter). Protected
    // from the deletion sweep: the file is present, just transiently
    // unparseable.
    parseFailedIds: Set<string>;
    // Vault-relative paths that failed to parse this run, regardless of
    // whether they resolved to a prior doc id. A path that fails to parse AND
    // isn't a recognized prior path is the signature of a renamed-or-new file
    // that also failed this run — it can't be linked back to whatever old id
    // it used to have, so the sweep can't tell it apart from a real deletion
    // by id alone.
    parseFailedPaths: Set<string>;
    files: string[];
    relPaths: string[]; // of `files`, with `/` separators
    states: FileStates;
  }
  const runs: VaultRun[] = [];
  for (const vault of vaults) {
    const vs = new Storage(conn, vault.name);
    const indexedPaths = new Map(Object.entries(vs.indexedPaths()));
    const files = await vaultFiles(vault.path, signal);
    if (files === null) return stats; // aborted before any note was read
    const relPaths = files.map((f) => relative(vault.path, f).split(sep).join("/"));
    const states = new FileStates(conn, vault, cfg);
    if (!full && files.length > 0) {
      await unlessAborted(states.load(relPaths, missingLines), signal);
    }
    runs.push({
      vault,
      storage: vs,
      indexedPaths,
      previouslyIndexed: new Set(indexedPaths.values()),
      parseFailedIds: new Set<string>(),
      parseFailedPaths: new Set<string>(),
      files,
      relPaths,
      states,
    });
  }

  // A vault that suddenly has NO notes while the index still holds some is
  // far more likely an unmounted volume or a sync client that hasn't started
  // yet than a real mass deletion. Refuse the run rather than let the sweep
  // wipe that vault's index; a genuinely emptied vault can be cleared by
  // removing it from the config (its docs are then swept as orphans).
  for (const r of runs) {
    if (sweep && r.files.length === 0 && r.previouslyIndexed.size > 0) {
      throw new Error(
        `vault "${r.vault.name}" (${r.vault.path}) has no notes but ${r.previouslyIndexed.size} ` +
          "are indexed from it — is it mounted? Refusing to de-index.",
      );
    }
  }

  const work: [VaultRun, string, string][] = runs.flatMap((r) =>
    r.files.map((f, i): [VaultRun, string, string] => [r, f, r.relPaths[i] as string]),
  );
  const total = work.length;
  const nextRead = noteReader(
    work.map(([, path]) => path),
    signal,
    work.map(([run, , relPath]) => run.states.get(relPath)?.signature),
  );
  let aborted = false;
  for (let i = 0; i < work.length; i++) {
    const read = await nextRead();
    if ((await pace()) || read === null) {
      aborted = true;
      break;
    }
    const [run, path, relPath] = work[i] as [VaultRun, string, string];
    const { indexedPaths, parseFailedIds, parseFailedPaths, states } = run;
    const vaultStorage = run.storage;
    onProgress?.(i, total, vaults.length > 1 ? `${run.vault.name}/${relPath}` : relPath);
    stats.scanned++;

    let note: ParsedNote | null = null; // null too when it was not opened
    let noteId: string | null;
    let signature: string | undefined;
    try {
      if ("error" in read) throw read.error;
      if ("unchanged" in read) {
        noteId = states.get(relPath)?.documentId ?? null;
      } else {
        note = parseNote(
          path,
          run.vault.path,
          cfg.frontmatter,
          declaredFields,
          cfg.siblingFields ?? [],
          read.file,
        );
        noteId = note?.id ?? null;
        signature = read.file.signature;
      }
    } catch (e) {
      // An opted-in note that can't be indexed (no id / unparseable date ->
      // NoteDataError), or an unexpected parse failure. Skip cleanly with a
      // one-line reason — never a traceback.
      const reason =
        e instanceof NoteDataError
          ? skipReason(e.message)
          : `parse error: ${e instanceof Error ? e.constructor.name : String(e)}`;
      onSkip?.(path, reason);
      stats.skipped++;
      parseFailedPaths.add(relPath);
      const priorId = indexedPaths.get(relPath);
      if (priorId !== undefined) parseFailedIds.add(priorId);
      continue;
    }

    if (noteId === null) {
      // No `id`: not indexed (#33). Not added to `seen`, so the sweep below
      // removes any prior entry for a note that lost its id.
      stats.skipped++;
      stats.withoutId = (stats.withoutId ?? 0) + 1;
      if (signature !== undefined) {
        states.record(relPath, signature, {
          documentId: null,
          contentHash: null,
          metadataHash: null,
          bodyLine: null,
        });
      }
      continue;
    }

    if (seen.has(noteId)) {
      onSkip?.(path, `duplicate id (also ${basename(seen.get(noteId) as string)})`);
      stats.skipped++;
      continue;
    }
    seen.set(noteId, path);

    if (note === null) {
      // Not opened: the index holds what reading it would give.
      stats.unchanged++;
      continue;
    }

    const chash = contentHash(note.body);
    if (signature !== undefined) {
      // Before the document is stored: should that fail, the row does not
      // match the index and is not used.
      states.record(relPath, signature, {
        documentId: note.id,
        contentHash: chash,
        metadataHash: metadataHash(note, run.vault.name),
        bodyLine: note.bodyLine ?? null,
      });
    }
    const stored = storage.getContentHash(note.id);
    if (stored === chash && !full) {
      // Body unchanged. Refresh frontmatter-derived metadata only if it
      // actually changed (a true no-op opens no transaction, bumps no
      // indexed_at). Counted as `unchanged` either way.
      vaultStorage.updateMetadataIfChanged(note, chash, metaHashes[note.id] ?? null);
      vaultStorage.syncLocations(note, missingLines.has(note.id), () =>
        chunkText(note.body, cfg.chunkTargetTokens, cfg.chunkOverlapPercent),
      );
      stats.unchanged++;
      continue;
    }

    const chunks = chunkText(note.body, cfg.chunkTargetTokens, cfg.chunkOverlapPercent);
    let embeddings: number[][] | null = null;
    if (provider !== null) {
      const fieldsText = renderFields(note.fields ?? {});
      // Vectors an --import-from database already holds for this exact text
      // are copied; only the rest go to the provider.
      const vecs: (number[] | null)[] = chunks.map(
        (c) => importFrom?.lookup(note.id, fieldsText, c.text) ?? null,
      );
      const missing = vecs.flatMap((v, j) => (v === null ? [j] : []));
      if (missing.length > 0) {
        const fresh = await provider.embed(
          missing.map((j) =>
            embeddingText(fieldsText, (chunks[j] as (typeof chunks)[number]).text),
          ),
        );
        missing.forEach((j, k) => {
          vecs[j] = fresh[k] as number[];
        });
      }
      stats.vectorsImported = (stats.vectorsImported ?? 0) + chunks.length - missing.length;
      stats.chunksEmbedded = (stats.chunksEmbedded ?? 0) + missing.length;
      embeddings = vecs as number[][];
    }
    // Structural pass (provider === null): no embeddings — `qkb embed` fills
    // vectors in later. Inline-embed pass: vectors written alongside chunks.
    vaultStorage.upsert(note, chash, chunks, embeddings, !full);
    if (stored === null || full) stats.indexed++;
    else stats.updated++;
  }

  if (aborted) {
    // Mirrors Python's KeyboardInterrupt propagating out of ingest_vault
    // mid-loop (pipeline.py has no try/except around the for loop): nothing
    // below this point runs — no final onProgress "done" call, no deletion
    // sweep (a partial `seen` set would otherwise make it de-index files
    // simply not reached yet this run), no embedding-config commit. Every
    // file already processed above is already durably committed (each
    // upsert()/updateMetadataIfChanged() is its own transaction), so this is
    // safe to stop at unconditionally.
    return stats;
  }

  onProgress?.(total, total, null);
  for (const r of runs) r.states.finish(r.relPaths);
  forgetOtherVaults(
    conn,
    vaults.map((v) => v.name),
  );

  // True iff some file failed to parse at a path we don't recognize from a
  // prior run: a renamed note that also fails to parse can't be linked back
  // to its old id via file_path, so a missing stored path might be that
  // renamed note rather than a real deletion — protect the whole sweep this
  // run rather than risk purging it. Whole-run across vaults, because a note
  // can move between vaults too.
  const unresolvedFailures = runs.some((r) =>
    [...r.parseFailedPaths].some((p) => !r.indexedPaths.has(p)),
  );
  const parseFailedIds = new Set(runs.flatMap((r) => [...r.parseFailedIds]));
  // Sweep only after EVERY vault was walked, so a note that moved from one
  // vault to another is found (in `seen`) instead of deleted and re-embedded.
  const previouslyIndexed = new Set(runs.flatMap((r) => [...r.previouslyIndexed]));
  // Docs from a vault that's no longer configured are gone too.
  for (const id of storage.orphanedVaultDocs(vaults.map((v) => v.name))) {
    previouslyIndexed.add(id);
  }

  // Deletion sweep (DESIGN.md §7.1): de-index a previously-indexed doc only
  // when its file is genuinely gone OR its note is a true opt-out (parseNote
  // returned null). A doc is protected when it resolved to a same-path parse
  // failure this run (`parseFailedIds`), or when any file failed to parse at
  // an unrecognized path this run (`unresolvedFailures`).
  //
  // ACCEPTED TRADE-OFF: `unresolvedFailures` is a whole-run boolean, not
  // scoped to any directory or id. When ANY file fails to parse at an
  // unrecognized path, EVERY ambiguous deletion is deferred to the next
  // parse-clean ingest — even unrelated docs. We accept a briefly-stale
  // (already-deleted, still-searchable) doc for one run rather than risk
  // permanently de-indexing a present-but-renamed note (silent search data
  // loss). The deferred deletion self-heals as soon as a run has zero parse
  // failures.
  let candidates = previouslyIndexed;
  if (!sweep) {
    const taken = new Set(seen.values());
    candidates = new Set(
      runs.flatMap((r) =>
        [...r.indexedPaths].flatMap(([p, id]) => (taken.has(join(r.vault.path, p)) ? [id] : [])),
      ),
    );
  }
  for (const gone of candidates) {
    if (seen.has(gone)) continue;
    // One deletion takes ~20 ms at 10,000 notes, so a sweep of many must
    // yield too. Stopping here is safe: every file was already walked, and
    // what is left is still indexed for the next pass to find.
    if (await pace()) return stats;
    if (parseFailedIds.has(gone) || unresolvedFailures) {
      if (full && rebuilt) {
        // A --full that WIPED the vector table left this protected doc with
        // no vectors but its old content_hash, so plain ingests would skip
        // it forever. Clear the hash so the next successful parse re-embeds
        // it.
        storage.clearContentHash(gone);
      }
      continue;
    }
    storage.delete(gone);
    stats.deindexed++;
  }

  if (importFrom !== null) {
    // Every chunk still without a vector — new notes from the structural
    // pass, unchanged notes a previous run left pending, notes whose
    // declared fields changed — is looked up in the source databases.
    const found: [number, string, number[]][] = [];
    for (const r of storage.pendingChunkRows()) {
      const v = importFrom.lookup(r.documentId, r.fieldsText, r.chunkText);
      if (v !== null) found.push([r.id, embeddingText(r.fieldsText, r.chunkText), v]);
    }
    if (found.length > 0) {
      if (provider === null && storage.storedEmbeddingConfig() === null) {
        // Record whose vectors these are, so `qkb embed` refuses a later
        // model change instead of mixing vectors (checked above to match).
        storage.commitEmbeddingConfig(importFrom.modelName, importFrom.dimension);
      }
      let written = 0;
      for (let start = 0; start < found.length; start += 500) {
        written += storage.writeVectors(found.slice(start, start + 500));
      }
      stats.vectorsImported = (stats.vectorsImported ?? 0) + written;
    }
  }

  if (provider !== null && full) {
    // The whole vault was just re-embedded with this model/dim without error
    // - commit it as current now, last, so a run that threw above never
    // reaches this line. Clear the in-progress sentinel right after: any
    // exception between markIngestInProgress() (above) and here leaves the
    // sentinel SET, which is exactly what forces the next plain ingest to
    // fail until --full is re-run to completion.
    storage.commitEmbeddingConfig(provider.modelName, provider.dimension);
    storage.clearIngestInProgress();
  }

  return stats;
}

/**
 * Compute vectors for chunks that don't have one yet (the second phase,
 * driven by `qkb embed`). Resumable: each batch is committed, so an
 * interruption keeps its progress and a re-run continues from the remaining
 * `pendingChunks()`. Returns the number of vectors stored.
 *
 * The work list is read once, so the loop always ends. A chunk that another
 * process changed or removed meanwhile gets no vector (see `writeVectors`):
 * it counts as done for `onProgress` but not in the returned number, and what
 * replaced it is left for the next run.
 *
 * Model/dim consistency: vectors from different models are not mixable, so a
 * plain run refuses when the configured model/dim differs from what produced
 * the existing vectors — `--full` clears every vector and re-embeds. The
 * (model, dim) is committed up front (after any rebuild), so even a `--full`
 * interrupted midway resumes cleanly against the new model rather than
 * restarting.
 *
 * Ports `embed_pending` from pipeline.py.
 */
export async function embedPending(
  conn: Database.Database,
  cfg: Config,
  provider: EmbeddingProvider,
  options: EmbedOptions = {},
): Promise<number> {
  const { full = false, onProgress, signal } = options;
  const requestSize = provider.concurrentQueries ? provider.batchSize : undefined;
  const batchSize = options.batchSize ?? requestSize ?? 64;
  const storage = new Storage(conn, cfg.vaultName);
  const model = provider.modelName;
  const dim = provider.dimension;

  const committed = storage.storedEmbeddingConfig();
  if (!full && committed !== null && (committed[0] !== model || committed[1] !== dim)) {
    throw new Error(
      `Embedding model/dim changed (${committed[0]} d${committed[1]} → ${model} d${dim}). ` +
        "Run `qkb embed --full` to re-embed the whole vault.",
    );
  }
  if (full || vectorTableDimension(conn) !== dim) {
    storage.rebuildVectorIndex(dim); // empties chunks_vec at the target dim
  }
  storage.commitEmbeddingConfig(model, dim);

  const pending = storage.pendingChunks();
  const total = pending.length;
  let done = 0;
  let written = 0;
  for (let start = 0; start < total; start += batchSize) {
    if (signal) {
      // See ingestVault's equivalent yield for why this is needed even
      // though `await provider.embed(...)` below is already an `await`: a
      // synchronous-under-the-hood provider (the `fake` one used in tests)
      // resolves without a real event-loop yield, so without this a pending
      // SIGINT-triggered `abort()` would never get a chance to run either.
      await setImmediateAsync();
      if (signal.aborted) {
        break;
      }
    }
    const batch = pending.slice(start, start + batchSize);
    let vectors: number[][];
    try {
      vectors = await provider.embed(
        batch.map(([, text]) => text),
        signal,
      );
    } catch (e) {
      if (signal?.aborted) break; // cut short by the abort, not a failure
      throw e;
    }
    written += storage.writeVectors(
      batch.map(([cid, text], i) => [cid, text, vectors[i] as number[]]),
    );
    done += batch.length;
    onProgress?.(done, total, null);
  }
  return written;
}
