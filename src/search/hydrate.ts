/** Hydrate ranked doc ids into the full result JSON contract (DESIGN.md §8.6).
 * Ported from `legacy/python/src/qkb/search/results.py`.
 *
 * KEY NAMING: every key on `HydratedResult`/`RelatedNote` is snake_case
 * (`document_id`, `effective_date`, `obsidian_uri`, `matched_text`, ...), as
 * Python's dict keys were, not the camelCase convention the rest
 * of this codebase uses for TS-internal types. This is deliberate: Tasks
 * 15/16 (CLI `--json`, MCP) serialize this shape directly, and Python's CLI
 * does `json.dumps(results, indent=2)` on the dict as-is (see
 * `legacy/python/src/qkb/cli.py` `_emit`). Keeping the keys identical here
 * means the JSON emitters need no remapping step and can't drift from
 * Python's output — the simplest option the task brief called out.
 */

import type Database from "better-sqlite3";
import { firstMatchLine } from "./bm25.js";
import type { RankedResult } from "./hybrid.js";

/** How a related note connects to a result. */
export type Relation = "links_to" | "linked_from" | "sibling";

/** A note connected to a result by a wikilink (either direction) or by a
 * shared value of a sibling field (`siblings = true` in config, #36). */
export interface RelatedNote {
  document_id: string;
  title: string | null;
  type: string;
  file_path: string;
  obsidian_uri: string;
  relation: Relation;
  /** For `sibling`: the field and the value both notes share. */
  field?: string;
  value?: string;
}

/** Related notes returned per search result (a `qkb get` returns them all). */
export const RELATED_PER_RESULT = 10;

/** Siblings listed per field by `qkb get`: a field like `author` can be
 * shared by most of a vault, and a full list of those isn't useful. */
export const SIBLINGS_PER_FIELD = 50;

/** The full per-result JSON contract `hydrate` produces. */
export interface HydratedResult {
  document_id: string;
  title: string | null;
  type: string;
  effective_date: string;
  score: number;
  file_path: string;
  /** 1-based line of `file_path` where the match is (`note.md:42`): the
   * keyword hit's line, or the first line of the matched chunk. `null` when
   * there is no matched text or the index predates line numbers (#15). */
  line: number | null;
  obsidian_uri: string;
  matched_text: string | null;
  tags: string[];
  /** Notes this one links to, notes linking to it, and notes sharing a
   * sibling-field value — capped at RELATED_PER_RESULT in search results. */
  related: RelatedNote[];
  /** Name of the vault the note was indexed from. */
  vault: string;
  /** Declared extra properties present on the note (`frontmatter.fields`). */
  fields: Record<string, string>;
}

/** Inverse of `renderFields`: `key: value` lines back into an object.
 * `renderFields` flattens newlines inside values, so one line = one field. */
export function parseFieldsText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(": ");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 2);
  }
  return out;
}

// ASCII letters/digits/`_.-~` — Python's `urllib.parse.quote` ALWAYS_SAFE set.
const PY_QUOTE_SAFE = /^[A-Za-z0-9_.\-~]$/;

/**
 * Percent-encode UTF-8 bytes exactly like Python's
 * `urllib.parse.quote(s, safe="")`.
 *
 * `encodeURIComponent` is close but not identical: it leaves `!'()*`
 * unescaped, while Python's `quote` (with `safe=""`) percent-encodes them
 * too. `test_obsidian_uri` pins the exact expected string, so this ports the
 * byte-by-byte encoding rather than relying on the near-miss builtin.
 */
function pyQuote(s: string): string {
  const bytes = Buffer.from(s, "utf-8");
  let out = "";
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (byte < 128 && PY_QUOTE_SAFE.test(ch)) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** Build an `obsidian://open?vault=&file=` deep link. `file_path`'s `.md`
 * suffix is stripped (Obsidian resolves note links without the extension).
 * Ported from `results.py`'s `obsidian_uri`. */
export function obsidianUri(vaultName: string, filePath: string): string {
  const path = filePath.endsWith(".md") ? filePath.slice(0, -3) : filePath;
  return `obsidian://open?vault=${pyQuote(vaultName)}&file=${pyQuote(path)}`;
}

interface DocumentRow {
  id: string;
  type: string;
  effective_date: string;
  created_at: string;
  file_path: string;
  content_hash: string;
  title: string | null;
  vault_name: string;
  indexed_at: string;
  fields_text: string;
  stem_key: string;
  path_key: string;
  body_line: number | null;
}

/** `<column> IN_LIST` with the whole list bound as one JSON parameter
 * (`JSON.stringify(list)`): a `?` per item fails above SQLite's 32,766
 * bound-variable limit, which a large result set or a link-heavy note hits. */
const IN_LIST = "IN (SELECT value FROM json_each(?))";

type RefRow = Pick<DocumentRow, "id" | "title" | "type" | "file_path" | "vault_name">;

function batchDocRows(conn: Database.Database, docIds: string[]): Map<string, DocumentRow> {
  const byId = new Map<string, DocumentRow>();
  if (docIds.length === 0) {
    return byId;
  }
  const rows = conn
    .prepare(`SELECT * FROM documents WHERE id ${IN_LIST}`)
    .all(JSON.stringify(docIds)) as DocumentRow[];
  for (const r of rows) {
    byId.set(r.id, r);
  }
  return byId;
}

interface ChunkLines {
  chunk_text: string;
  start_line: number | null;
}

function batchChunks(conn: Database.Database, docIds: string[]): Map<string, ChunkLines[]> {
  const byDoc = new Map<string, ChunkLines[]>();
  if (docIds.length === 0) return byDoc;
  const rows = conn
    .prepare(
      "SELECT document_id, chunk_text, start_line FROM chunks " +
        `WHERE document_id ${IN_LIST} ORDER BY chunk_index`,
    )
    .all(JSON.stringify(docIds)) as (ChunkLines & { document_id: string })[];
  for (const r of rows) {
    const list = byDoc.get(r.document_id) ?? [];
    list.push(r);
    byDoc.set(r.document_id, list);
  }
  return byDoc;
}

/** The file line `matchedText` points at (#15): a vector match is a whole
 * chunk (its first line); a keyword snippet is located by the line holding
 * its first match. */
function matchLine(
  bodyLine: number | null,
  chunks: ChunkLines[],
  matchedText: string | null,
): number | null {
  if (bodyLine === null || !matchedText) return null;
  const toFile = (bodyRelative: number) => bodyLine - 1 + bodyRelative;
  const whole = chunks.find((c) => c.chunk_text === matchedText);
  if (whole) return whole.start_line === null ? null : toFile(whole.start_line);
  const needle = firstMatchLine(matchedText);
  if (needle === null) return null;
  for (const c of chunks) {
    const at = c.chunk_text.indexOf(needle);
    if (at === -1 || c.start_line === null) continue;
    let newlines = 0;
    for (
      let i = c.chunk_text.indexOf("\n");
      i !== -1 && i < at;
      i = c.chunk_text.indexOf("\n", i + 1)
    ) {
      newlines++;
    }
    return toFile(c.start_line + newlines);
  }
  return null;
}

function batchTags(conn: Database.Database, docIds: string[]): Map<string, string[]> {
  const tagsByDoc = new Map<string, string[]>();
  for (const id of docIds) {
    tagsByDoc.set(id, []);
  }
  if (docIds.length === 0) {
    return tagsByDoc;
  }
  const rows = conn
    .prepare(`SELECT document_id, tag FROM tags WHERE document_id ${IN_LIST} ORDER BY tag`)
    .all(JSON.stringify(docIds)) as { document_id: string; tag: string }[];
  for (const r of rows) {
    tagsByDoc.get(r.document_id)?.push(r.tag);
  }
  return tagsByDoc;
}

/** Every lowercase name a `[[link]]` can use for each document: file name,
 * vault path, title, aliases. */
function linkNames(conn: Database.Database, docs: DocumentRow[]): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const d of docs) {
    const set = new Set([d.stem_key, d.path_key]);
    if (d.title) set.add(d.title.toLowerCase());
    names.set(d.id, set);
  }
  if (docs.length > 0) {
    const rows = conn
      .prepare(`SELECT document_id, alias FROM aliases WHERE document_id ${IN_LIST}`)
      .all(JSON.stringify(docs.map((d) => d.id))) as { document_id: string; alias: string }[];
    for (const r of rows) names.get(r.document_id)?.add(r.alias.toLowerCase());
  }
  for (const set of names.values()) set.delete("");
  return names;
}

/** Documents in `vault` that a lowercase link target names. */
function resolveTargets(
  conn: Database.Database,
  targets: string[],
  vault: string,
): Map<string, RefRow[]> {
  const out = new Map<string, RefRow[]>();
  if (targets.length === 0) return out;
  const list = JSON.stringify(targets);
  const rows = conn
    .prepare(
      `SELECT d.id, d.title, d.type, d.file_path, d.vault_name, k.key AS key FROM (
         SELECT id, stem_key AS key FROM documents WHERE stem_key ${IN_LIST}
         UNION SELECT id, path_key FROM documents WHERE path_key ${IN_LIST}
         UNION SELECT id, lower(title) FROM documents WHERE lower(title) ${IN_LIST}
         UNION SELECT document_id, lower(alias) FROM aliases WHERE lower(alias) ${IN_LIST}
       ) k JOIN documents d ON d.id = k.id WHERE d.vault_name = ?`,
    )
    .all(list, list, list, list, vault) as (RefRow & { key: string })[];
  for (const r of rows) {
    // UNION has already dropped repeats of the same (id, key).
    const refs = out.get(r.key);
    if (refs) refs.push(r);
    else out.set(r.key, [r]);
  }
  return out;
}

/**
 * Related notes for each document, most direct first: notes it links to, then
 * notes linking to it (both within its vault), then notes sharing a value of
 * each sibling field, in the order the fields are declared (most recent
 * first within a field). Each note appears once, under its first relation.
 * A list-valued field (`author: [Alice, Bob]`) relates notes sharing any one
 * item; values match case-insensitively, like `--field`.
 */
export function relatedNotes(
  conn: Database.Database,
  docs: DocumentRow[],
  cap: number | null,
  siblingFields: string[] = [],
): Map<string, RelatedNote[]> {
  const out = new Map<string, RelatedNote[]>();
  if (docs.length === 0) return out;
  const ids = JSON.stringify(docs.map((d) => d.id));
  const names = linkNames(conn, docs);

  // Outgoing links.
  const outRows = conn
    .prepare(`SELECT document_id, target FROM links WHERE document_id ${IN_LIST} ORDER BY position`)
    .all(ids) as { document_id: string; target: string }[];
  const outgoing = new Map<string, string[]>();
  for (const r of outRows) {
    const targets = outgoing.get(r.document_id);
    if (targets) targets.push(r.target);
    else outgoing.set(r.document_id, [r.target]);
  }

  // Backlinks: links whose target is one of a result's names.
  const allNames = [...new Set([...names.values()].flatMap((s) => [...s]))];
  const inRows =
    allNames.length === 0
      ? []
      : (conn
          .prepare(
            `SELECT l.target, d.id, d.title, d.type, d.file_path, d.vault_name
               FROM links l JOIN documents d ON d.id = l.document_id
              WHERE l.target ${IN_LIST} ORDER BY d.title`,
          )
          .all(JSON.stringify(allNames)) as (RefRow & { target: string })[]);

  // Sibling fields: item (lowercased) -> notes carrying it, per field.
  const myItems = new Map<string, Map<string, string[]>>(); // field -> doc -> items
  const byItem = new Map<string, Map<string, (RefRow & { item: string })[]>>();
  for (const field of siblingFields) {
    const rows = conn
      .prepare(`SELECT document_id, value FROM metadata WHERE key = ? AND document_id ${IN_LIST}`)
      .all(field, ids) as { document_id: string; value: string }[];
    const perDoc = new Map(rows.map((r) => [r.document_id, splitItems(r.value)]));
    myItems.set(field, perDoc);
    const wanted = new Set([...perDoc.values()].flat().map((v) => v.toLowerCase()));
    const groups = new Map<string, (RefRow & { item: string })[]>();
    if (wanted.size > 0) {
      const candidates = conn
        .prepare(
          `SELECT m.value, d.id, d.title, d.type, d.file_path, d.vault_name
             FROM metadata m JOIN documents d ON d.id = m.document_id
            WHERE m.key = ? ORDER BY d.effective_date DESC, d.title`,
        )
        .all(field) as (RefRow & { value: string })[];
      for (const c of candidates) {
        for (const item of splitItems(c.value)) {
          const k = item.toLowerCase();
          if (!wanted.has(k)) continue;
          const g = groups.get(k) ?? [];
          if (g.length < SIBLINGS_PER_FIELD + 1) g.push({ ...c, item });
          groups.set(k, g);
        }
      }
    }
    byItem.set(field, groups);
  }

  const resolvedByVault = new Map<string, Map<string, RefRow[]>>();
  for (const d of docs) {
    let resolved = resolvedByVault.get(d.vault_name);
    if (resolved === undefined) {
      const vaultTargets = [
        ...new Set(
          docs
            .filter((x) => x.vault_name === d.vault_name)
            .flatMap((x) => outgoing.get(x.id) ?? []),
        ),
      ];
      resolved = resolveTargets(conn, vaultTargets, d.vault_name);
      resolvedByVault.set(d.vault_name, resolved);
    }
    const list: RelatedNote[] = [];
    const seen = new Set([d.id]);
    const add = (
      r: RefRow,
      relation: Relation,
      via?: { field: string; value: string },
    ): boolean => {
      if (seen.has(r.id) || (cap !== null && list.length >= cap)) return false;
      seen.add(r.id);
      list.push({
        document_id: r.id,
        title: r.title,
        type: r.type,
        file_path: r.file_path,
        obsidian_uri: obsidianUri(r.vault_name, r.file_path),
        relation,
        ...via,
      });
      return true;
    };
    for (const t of outgoing.get(d.id) ?? []) {
      for (const r of resolved.get(t) ?? []) add(r, "links_to");
    }
    const myNames = names.get(d.id) ?? new Set();
    for (const r of inRows) {
      if (r.vault_name === d.vault_name && myNames.has(r.target)) add(r, "linked_from");
    }
    for (const field of siblingFields) {
      let added = 0;
      for (const item of myItems.get(field)?.get(d.id) ?? []) {
        for (const r of byItem.get(field)?.get(item.toLowerCase()) ?? []) {
          if (added >= SIBLINGS_PER_FIELD) break;
          if (add(r, "sibling", { field, value: item })) added++;
        }
      }
    }
    out.set(d.id, list);
  }
  return out;
}

/** Round to 6 decimal places, mirroring Python's `round(score, 6)` for the
 * float magnitudes RRF/BM25 scores take. Not a general banker's-rounding
 * port — see hydrate.test.ts for the pinned values this must reproduce. */
/** A stored property value's items: lists are stored joined with ", ". */
function splitItems(value: string): string[] {
  return value
    .split(", ")
    .map((v) => v.trim())
    .filter(Boolean);
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/**
 * Hydrate `[docId, score, matchedText]` tuples into the full result contract:
 * doc metadata, tags, declared fields, Obsidian URI, and related notes
 * (wikilinks both ways plus sibling fields), surfaced without a second query.
 *
 * Missing doc ids (deleted since the tuples were ranked) are silently
 * skipped; result order otherwise matches `ranked`. Ported from
 * `results.py`'s `hydrate`. `relatedCap` limits related notes per result
 * (null = all, for `qkb get`).
 */
export function hydrate(
  conn: Database.Database,
  ranked: RankedResult[],
  relatedCap: number | null = RELATED_PER_RESULT,
  siblingFields: string[] = [],
): HydratedResult[] {
  const docIds = ranked.map(([docId]) => docId);
  const docRows = batchDocRows(conn, docIds);
  const presentIds = docIds.filter((id) => docRows.has(id));
  const tagsByDoc = batchTags(conn, presentIds);
  const needLines = ranked.filter(([id, , text]) => text && docRows.has(id)).map(([id]) => id);
  const chunksByDoc = batchChunks(conn, [...new Set(needLines)]);
  const related = relatedNotes(
    conn,
    presentIds.map((id) => docRows.get(id) as DocumentRow),
    relatedCap,
    siblingFields,
  );

  const out: HydratedResult[] = [];
  for (const [docId, score, matchedText] of ranked) {
    const d = docRows.get(docId);
    if (d === undefined) {
      continue;
    }
    out.push({
      document_id: d.id,
      title: d.title,
      type: d.type,
      effective_date: d.effective_date,
      score: round6(score),
      file_path: d.file_path,
      line: matchLine(d.body_line ?? null, chunksByDoc.get(docId) ?? [], matchedText),
      obsidian_uri: obsidianUri(d.vault_name, d.file_path),
      matched_text: matchedText,
      tags: tagsByDoc.get(docId) ?? [],
      related: related.get(docId) ?? [],
      vault: d.vault_name,
      fields: parseFieldsText(d.fields_text ?? ""),
    });
  }
  return out;
}
