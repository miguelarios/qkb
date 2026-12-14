/** Reuse vectors from other qkb databases (`qkb ingest --import-from`, #60).
 *
 * Merging separately-built per-vault databases into one config used to
 * re-embed every note: the new index has no vectors, and nothing knew the
 * old databases already held them. A `VectorImporter` opens those databases
 * read-only and answers one question per chunk: "is there a vector for
 * exactly this text, made by this model?"
 *
 * What makes a vector reusable. The embedder is fed
 * `embeddingText(fields_text, chunk_text)` (see src/types.ts), wrapped in the
 * provider's doc template. A stored vector is reused only when the source
 * chunk belongs to the same note id AND its `chunk_text` AND its note's
 * `fields_text` are byte-identical to what would be embedded now, AND the
 * source's committed (model, dimension) equal the current provider's. The
 * per-chunk text match is stricter than a whole-note `content_hash` match
 * (a differently-configured chunker, or a changed declared field, misses)
 * and also lets an edited note reuse its untouched chunks.
 *
 * Not verifiable: the provider's doc template is not recorded in the index
 * (the same limitation the existing model/dim guard has), so a source built
 * with the same model but a different `embedding.doc_template` would be
 * reused. Sources must also carry the current index format
 * (`SCHEMA_VERSION`); older ones are refused.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { nativeBinding } from "../db/native.js";
import { SCHEMA_VERSION } from "../db/schema.js";

interface Source {
  path: string;
  db: Database.Database;
  findChunk: Database.Statement;
  readVector: Database.Statement;
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table','view')")
      .get(name) !== undefined
  );
}

function kv(db: Database.Database, table: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of db.prepare(`SELECT key, value FROM ${table}`).all() as {
    key: string;
    value: string;
  }[]) {
    out[r.key] = r.value;
  }
  return out;
}

export class VectorImporter {
  readonly modelName: string;
  readonly dimension: number;
  private readonly sources: Source[];

  private constructor(modelName: string, dimension: number, sources: Source[]) {
    this.modelName = modelName;
    this.dimension = dimension;
    this.sources = sources;
  }

  /**
   * Open each path read-only. Throws when a path does not exist or is not a
   * qkb database of the current index format (almost always a typo or a
   * wrong file, so failing loudly beats silently embedding everything).
   * A database whose vectors came from a different model or dimension —
   * or that has none — is skipped with a warning through `onWarn`: it is a
   * valid database, just not one whose vectors fit.
   */
  static open(
    paths: string[],
    modelName: string,
    dimension: number,
    onWarn: (msg: string) => void = () => {},
  ): VectorImporter {
    const sources: Source[] = [];
    try {
      for (const raw of paths) {
        const path = resolve(raw);
        if (!existsSync(path) || !statSync(path).isFile()) {
          throw new Error(`--import-from: ${raw}: no such file`);
        }
        let db: Database.Database;
        try {
          db = new Database(path, {
            readonly: true,
            fileMustExist: true,
            nativeBinding: nativeBinding(),
          });
          sqliteVec.load(db);
        } catch (e) {
          throw new Error(
            `--import-from: ${raw}: not a qkb database (${e instanceof Error ? e.message : String(e)})`,
          );
        }
        let keep: boolean;
        try {
          keep = VectorImporter.check(db, raw, modelName, dimension, onWarn);
        } catch (e) {
          db.close(); // not in `sources` yet, so the outer catch would miss it
          throw e;
        }
        if (!keep) {
          db.close();
          continue;
        }
        sources.push({
          path,
          db,
          findChunk: db.prepare(
            "SELECT c.id AS id FROM chunks c JOIN documents d ON d.id = c.document_id " +
              "WHERE c.document_id = ? AND c.chunk_text = ? AND d.fields_text = ?",
          ),
          readVector: db.prepare("SELECT embedding FROM chunks_vec WHERE chunk_id = ?"),
        });
      }
    } catch (e) {
      for (const s of sources) s.db.close();
      throw e;
    }
    return new VectorImporter(modelName, dimension, sources);
  }

  /** Validate one source. Throws for "not a qkb database"; returns false
   * (after warning) for a valid database whose vectors can't be used. */
  private static check(
    db: Database.Database,
    raw: string,
    modelName: string,
    dimension: number,
    onWarn: (msg: string) => void,
  ): boolean {
    let ok = false;
    try {
      ok = ["meta", "documents", "chunks", "embedding_config", "chunks_vec"].every((t) =>
        tableExists(db, t),
      );
    } catch (e) {
      throw new Error(
        `--import-from: ${raw}: not a qkb database (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    if (!ok) {
      throw new Error(`--import-from: ${raw}: not a qkb database (missing qkb tables)`);
    }
    const version = Number(kv(db, "meta").schema_version);
    if (version !== SCHEMA_VERSION) {
      throw new Error(
        `--import-from: ${raw}: index format v${version || "?"}, expected v${SCHEMA_VERSION}. ` +
          "Open it once with the current qkb (it is reset) or leave it out.",
      );
    }
    const cfg = kv(db, "embedding_config");
    if (cfg.model_name === undefined) {
      onWarn(`--import-from: ${raw}: has no embeddings yet; skipped`);
      return false;
    }
    if (cfg.ingest_in_progress === "1") {
      onWarn(`--import-from: ${raw}: a --full re-embed did not finish there; skipped`);
      return false;
    }
    if (cfg.model_name !== modelName || Number(cfg.embedding_dim) !== dimension) {
      onWarn(
        `--import-from: ${raw}: embedded with ${cfg.model_name} d${cfg.embedding_dim}, ` +
          `current model is ${modelName} d${dimension}; skipped`,
      );
      return false;
    }
    return true;
  }

  /** Number of databases actually in use (after skips). */
  get sourceCount(): number {
    return this.sources.length;
  }

  /** The stored vector for this exact (note id, fields text, chunk text) in
   * the first source that has one, or null. */
  lookup(docId: string, fieldsText: string, chunkText: string): number[] | null {
    for (const s of this.sources) {
      for (const row of s.findChunk.all(docId, chunkText, fieldsText) as { id: number }[]) {
        const v = s.readVector.get(BigInt(row.id)) as { embedding: Buffer } | undefined;
        if (v === undefined) continue; // chunk there, but never embedded
        const bytes = Uint8Array.from(v.embedding);
        if (bytes.byteLength !== this.dimension * 4) continue;
        return Array.from(new Float32Array(bytes.buffer));
      }
    }
    return null;
  }

  close(): void {
    for (const s of this.sources) s.db.close();
  }
}
