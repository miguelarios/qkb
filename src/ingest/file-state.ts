/** Which notes `ingestVault` can skip without opening them (#44).
 *
 * For every note it reads, a pass stores the file's stat and what came out of
 * the parse: the id and the hashes the index is compared by. While the stat is
 * the same, reading the note again would give the same id and hashes; if the
 * index also still holds exactly those, the pass would change nothing, so the
 * note is not opened. Comparing with the index itself, rather than assuming
 * nobody else wrote to it, keeps this right when an older qkb (which does not
 * know this table) changed it in between.
 *
 * A wrong skip hides an edit, a needless read costs a moment, so whatever is in
 * doubt is read:
 * - The stat covers inode and ctime, so a replacement that keeps size and mtime
 *   is seen. Where a mount makes inodes up, they change and the note is read.
 * - Some mounts copy mtime into ctime, or have none. A device's stats are only
 *   used once it is known to keep ctimes (see `keepsCtime`).
 * - An edit within one tick of the file system's clock (up to 2 s) leaves the
 *   stat as it was. A row is used once a note was read again, with the same
 *   stat, `SETTLE_MS` or more after that stat was first seen. This takes one
 *   more read per edit, and does not depend on a file server's clock.
 * - Every note is read once an hour whatever its stat says, in the first pass
 *   after its turn (see `turn`). Writes through an already dirty mmap page
 *   change no timestamp and wait for it.
 */

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Config, Vault } from "../config.js";
import { placeholders } from "../db/schema.js";
import { RESERVED_METADATA_KEY } from "../types.js";
import { readVersion } from "../version.js";

const SETTLE_MS = 3000;
const HOUR_MS = 3600 * 1000;
/** Rows per transaction, so that writing them never holds the loop for long. */
const BATCH = 500;

/** `statfs` types of Linux file systems that maintain ctime themselves:
 * ext2-4, xfs, btrfs, zfs, tmpfs, overlay. */
const KEEPS_CTIME = new Set([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0x01021994, 0x794c7630]);
/** FAT and exFAT have no ctime; older kernels report the creation time as one. */
const NO_CTIME = new Set([0x4d44, 0x2011bab0]);

/** What the parse of a note gave; all null for one without an id. */
export interface NoteResult {
  documentId: string | null;
  contentHash: string | null;
  metadataHash: string | null;
  bodyLine: number | null;
}

interface Row extends NoteResult {
  path: string;
  signature: string;
  settings: string;
  /** When this signature was first seen, at the latest (ms). */
  seenAt: number;
  /** When the note was last read, at the earliest (ms). */
  readAt: number;
  /** Whether the index holds what the parse gave. */
  stands: number | null;
}

export function fileSignature(s: BigIntStats): string {
  return `${s.dev} ${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
}

/** How many turns to be read the note at `path` has had by `time`. It gets one
 * every hour, at a minute that depends on its path, so that in watch mode each
 * pass reads a few notes instead of one pass an hour reading them all. */
function turn(path: string, time: number): number {
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < path.length; i++) {
    hash = Math.imul(hash ^ path.charCodeAt(i), 0x01000193);
  }
  return Math.floor((time + ((hash >>> 0) % HOUR_MS)) / HOUR_MS);
}

/** True if ctime on this device tells what mtime does not: a file system known
 * for it, or any other where some note's ctime is later than its mtime. */
async function keepsCtime(path: string, signatures: string[]): Promise<boolean> {
  const type = await statfs(path).then(
    (s) => s.type,
    () => null, // cannot tell
  );
  if (type === null || NO_CTIME.has(type)) return false;
  if (KEEPS_CTIME.has(type)) return true;
  return signatures.some((s) => {
    const [, , , mtime, ctime] = s.split(" ") as [string, string, string, string, string];
    return BigInt(ctime) > BigInt(mtime);
  });
}

/** Drop the rows of vaults that are no longer configured. */
export function forgetOtherVaults(conn: Database.Database, vaultNames: string[]): void {
  conn
    .prepare(
      `DELETE FROM file_sync_state WHERE vault_name NOT IN (${placeholders(vaultNames.length)})`,
    )
    .run(...vaultNames);
}

/** The stored state of one vault's notes, for the length of one pass. */
export class FileStates {
  private readonly rows = new Map<string, Row>();
  private readonly usable = new Map<string, Row>();
  private readonly settings: string;
  private readonly now = Date.now();
  private pending: Row[] = [];

  constructor(
    private readonly conn: Database.Database,
    private readonly vault: Vault,
    cfg: Config,
  ) {
    // Everything besides the file that decides what a parse gives.
    const inputs = [
      readVersion(),
      vault.path,
      cfg.frontmatter,
      Object.keys(cfg.fields ?? {}),
      cfg.siblingFields ?? [],
      cfg.chunkTargetTokens,
      cfg.chunkOverlapPercent,
    ];
    this.settings = createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 16);
    const rows = conn
      .prepare(
        `SELECT s.file_path AS path, s.signature, s.settings, s.document_id AS documentId,
                s.content_hash AS contentHash, s.metadata_hash AS metadataHash,
                s.body_line AS bodyLine, s.seen_at AS seenAt, s.read_at AS readAt,
                s.document_id IS NULL OR (d.content_hash = s.content_hash
                  AND m.value = s.metadata_hash AND d.body_line IS s.body_line) AS stands
           FROM file_sync_state s
           LEFT JOIN documents d ON d.id = s.document_id
           LEFT JOIN metadata m ON m.document_id = s.document_id AND m.key = ?
          WHERE s.vault_name = ?`,
      )
      .all(RESERVED_METADATA_KEY, vault.name) as Row[];
    for (const row of rows) this.rows.set(row.path, row);
  }

  /** Read long enough after its signature appeared, and since its last turn. */
  private settled(row: Row): boolean {
    return (
      row.readAt - row.seenAt >= SETTLE_MS &&
      row.readAt <= this.now &&
      turn(row.path, row.readAt) === turn(row.path, this.now)
    );
  }

  /** Decide which of the notes at `paths` (vault-relative) may be skipped.
   * `exclude` holds ids of documents that must be read. */
  async load(paths: string[], exclude: Set<string>): Promise<void> {
    const devices = new Map<string, Row[]>();
    for (const path of paths) {
      const row = this.rows.get(path);
      if (row?.stands !== 1 || row.settings !== this.settings || !this.settled(row)) continue;
      if (exclude.has(row.documentId ?? "")) continue;
      const device = row.signature.slice(0, row.signature.indexOf(" "));
      const group = devices.get(device);
      if (group) group.push(row);
      else devices.set(device, [row]);
    }
    for (const group of devices.values()) {
      const path = join(this.vault.path, (group[0] as Row).path);
      const signatures = group.map((r) => r.signature);
      if (!(await keepsCtime(path, signatures))) continue;
      for (const row of group) this.usable.set(row.path, row);
    }
  }

  /** The row of a note that need not be opened if its file still has the row's
   * signature. */
  get(path: string): (NoteResult & { signature: string }) | undefined {
    return this.usable.get(path);
  }

  /** Remember what reading a note gave, with the signature its file had before
   * it was read. */
  record(path: string, signature: string, result: NoteResult): void {
    const old = this.rows.get(path);
    // The minimum only matters after the clock was put back.
    const seenAt = Math.min(Date.now(), old?.signature === signature ? old.seenAt : Infinity);
    const row: Row = {
      ...result,
      path,
      signature,
      settings: this.settings,
      seenAt,
      readAt: this.now,
      stands: 1,
    };
    const same =
      old?.signature === signature &&
      old.settings === row.settings &&
      old.seenAt === row.seenAt &&
      old.documentId === row.documentId &&
      old.contentHash === row.contentHash &&
      old.metadataHash === row.metadataHash &&
      old.bodyLine === row.bodyLine;
    // Write nothing when it would not let a later pass skip more.
    if (same && (this.settled(old) || !this.settled(row))) return;
    this.pending.push(row);
    if (this.pending.length >= BATCH) this.flush();
  }

  private flush(): void {
    const insert = this.conn.prepare(
      `INSERT OR REPLACE INTO file_sync_state
         (vault_name, file_path, signature, settings, document_id, content_hash,
          metadata_hash, body_line, seen_at, read_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    this.conn.transaction(() => {
      for (const r of this.pending) {
        insert.run(
          this.vault.name,
          r.path,
          r.signature,
          r.settings,
          r.documentId,
          r.contentHash,
          r.metadataHash,
          r.bodyLine,
          r.seenAt,
          r.readAt,
        );
      }
    })();
    this.pending = [];
  }

  /** At the end of a complete pass: store what is left, and drop the rows of
   * notes that are not among `paths` any more. */
  finish(paths: string[]): void {
    if (this.pending.length > 0) this.flush();
    for (const path of paths) this.rows.delete(path);
    if (this.rows.size === 0) return;
    const drop = this.conn.prepare(
      "DELETE FROM file_sync_state WHERE vault_name = ? AND file_path = ?",
    );
    this.conn.transaction(() => {
      for (const path of this.rows.keys()) drop.run(this.vault.name, path);
    })();
  }
}
