/** Document-level BM25 via FTS5 weighted columns (ADR-005/007). Ported from
 * `legacy/python/src/qkb/search/bm25.py` — same SQL, same weighted `bm25()`
 * call, same MATCH-query escaping. Ranking parity here feeds directly into
 * Task 13's RRF fusion, so this must be a port, not a reinterpretation.
 */

import Database from "better-sqlite3";
import { DEFAULT_FTS_WEIGHTS } from "../config.js";
import { nativeBinding } from "../db/native.js";
import { FTS_COLUMNS, FTS_TOKENIZER } from "../db/schema.js";
import { buildFilterClause, type Filters } from "./filters.js";

// Matches Python's `re.findall(r"\w+", query, flags=re.UNICODE)` — `re.UNICODE`
// is a no-op for str patterns in Python 3 (already the default), so this is
// really just `\w+`. `\p{L}\p{N}_` is not an approximation: CPython's `\w`
// resolves per-character to `Py_UNICODE_ISALNUM(ch) || ch == '_'`, and
// ISALNUM covers exactly the Lu/Ll/Lt/Lm/Lo (`\p{L}`) and Nd/Nl/No (`\p{N}`)
// categories — it does NOT extend to the Unicode "Alphabetic" derived
// property some regex engines use, so combining marks (Mn/Mc — accents in
// NFD text, Devanagari matras/virama) and connector punctuation other than
// ASCII `_` (Pc, e.g. U+203F UNDERTIE) are excluded from `\w` in both
// CPython and here. Verified empirically against CPython 3.14
// (`python3 -c "import re; re.findall(r'\w+', ...)"`) across representative
// Mn/Mc/Pc/Nl/No characters and NFD-normalized Latin/Devanagari/Vietnamese
// text — see the "NFD/Unicode word-boundary parity" tests in bm25.test.ts,
// which assert byte-identical tokenization against those same probes.
const WORD_RE = /[\p{L}\p{N}_]+/gu;

// INTERNAL match-marker delimiters `snippet()` wraps around a hit — control
// chars (U+0001/U+0002), not the public `[`/`]` Python parity requires.
// Obsidian markdown bodies routinely open with `- [ ] checklist` items or
// `[[wikilinks]]`, so literal brackets can appear in a snippet's opening
// words even when nothing actually matched there (a metadata-column-only
// hit, e.g. context matched but body didn't) — bracket-sniffing for "was
// there a real match" is therefore unsound (issue #14 critical fix; proven
// with a body starting `- [ ] buy milk…` and a context-only match, which
// used to print the checklist as if it were highlighted match evidence).
// Control chars can't collide with real markdown content, so `hasMatchMarkers`
// below is collision-proof. These never leave the process as-is: every
// public boundary that serializes `matched_text` (CLI `--json`, the MCP
// `search` tool's result, and the human evidence renderer's display string —
// see src/cli/shared.ts and src/server/mcp.ts) must call `toPublicMarkers`
// first to translate back to `[`/`]`, keeping `--json`/`--files`/MCP bytes
// byte-identical to before this change (Python parity). `--files` never
// carries `matched_text` at all, so it needs no translation call.
const MATCH_START = "\u0001";
const MATCH_END = "\u0002";

/** True when `text` carries `snippet()`'s internal match-marker control
 * chars — i.e. a real body-column hit, not just an unrelated `[`/`]` in the
 * document's opening words (markdown checklists/wikilinks). See the
 * `MATCH_START`/`MATCH_END` comment above for why bracket-sniffing doesn't
 * work here. */
export function hasMatchMarkers(text: string): boolean {
  return text.includes(MATCH_START);
}

/** The text of the snippet line holding its first match, markers and
 * `…` elisions removed — a needle to find that line in the note (#15). A
 * single line is never split across chunks, so it is found even when the
 * snippet as a whole straddles a chunk boundary. `null` without a match. */
export function firstMatchLine(snippet: string): string | null {
  const at = snippet.indexOf(MATCH_START);
  if (at === -1) return null;
  const from = snippet.lastIndexOf("\n", at) + 1;
  const to = snippet.indexOf("\n", at);
  const line = snippet
    .slice(from, to === -1 ? undefined : to)
    .replaceAll(MATCH_START, "")
    .replaceAll(MATCH_END, "")
    .replace(/^…|…$/g, "");
  return line.trim() ? line : null;
}

/** Translates internal control-char match markers back to the public `[`/`]`
 * bracket markers every external consumer (Python parity, `--json`, MCP)
 * expects. A no-op on text with no markers (vector chunk text, marker-less
 * bm25 snippets) — safe to call unconditionally at a serialization
 * boundary. */
export function toPublicMarkers(text: string): string {
  return text.includes(MATCH_START)
    ? text.replaceAll(MATCH_START, "[").replaceAll(MATCH_END, "]")
    : text;
}

/**
 * Walks every `MATCH_START...MATCH_END`-wrapped span in `text` and, for each
 * one, calls `shouldStrip(enclosedToken)` — `true` removes just the
 * surrounding markers (keeping the token's own text in place), `false`
 * leaves that span untouched. A no-op on text with no markers.
 *
 * This is the CLI's hook for stopword-marker stripping (issue #14 follow-up:
 * a real-vault natural-language query like "what did the doctor say about
 * alice" highlights markers on stopwords too — `[what] [the] ... [says]` is
 * informationless confetti) without handing the caller the raw marker
 * bytes — `src/cli/shared.ts` supplies the stopword predicate, this module
 * keeps sole ownership of what a "marker" actually is (same reasoning as
 * `hasMatchMarkers`/`toPublicMarkers` above).
 */
export function stripMarkersWhere(text: string, shouldStrip: (token: string) => boolean): string {
  if (!text.includes(MATCH_START)) {
    return text;
  }
  const pattern = new RegExp(`${MATCH_START}([^${MATCH_END}]*)${MATCH_END}`, "g");
  return text.replace(pattern, (whole, token: string) => (shouldStrip(token) ? token : whole));
}

// Renders a number the way Python's `str(float)` would, for byte-identical
// SQL text against `bm25.py`'s f-string-interpolated weights (e.g. `5.0`,
// not JS's default `5`). Only exercised on the small literal weight list
// (`fts_weights` + the trailing `0.0`), so no exponential-notation handling
// is needed — `String(x)` never produces `e`/`E` for those magnitudes.
function formatSqlFloat(x: number): string {
  const s = String(x);
  return s.includes(".") ? s : `${s}.0`;
}

/**
 * Split a raw user query into its `\w+` word tokens (same definition `\w+`
 * uses everywhere else in this module — see `WORD_RE`'s docstring). Shared
 * by `sanitizeQuery` below and by the CLI's marker-less-match attribution
 * (src/cli/shared.ts's `matchAttribution`), which needs the same token set
 * to check a result's metadata columns without re-deriving FTS5 query syntax.
 */
export function queryTokens(query: string): string[] {
  return query.match(WORD_RE) ?? [];
}

/**
 * Tokenize a raw user query into a safely-quoted FTS5 MATCH expression.
 *
 * Every `\w+` token is wrapped in double quotes so it's treated as a literal
 * FTS5 string token rather than a query operator (AND/OR/NOT/NEAR/*) or
 * syntax the user typed by accident (unbalanced quotes, punctuation) — the
 * only characters that ever reach the MATCH string are the quoted tokens
 * themselves, so raw user input can't produce an FTS5 syntax error. A query
 * with no word tokens (e.g. `"!!!"`) sanitizes to `""`.
 *
 * Ported from `bm25.py`'s `sanitize_query`.
 */
export function sanitizeQuery(query: string): string {
  return queryTokens(query)
    .map((t) => `"${t}"`)
    .join(" ");
}

/** Index of the body column, for snippet(). */
const BODY_COLUMN = FTS_COLUMNS.indexOf("body");

/** `snippet()` call for one column. The markers are inlined as literal SQL
 * text (not bound params) — the internal control-char ones (see
 * MATCH_START/MATCH_END's comment above), not the public `[`/`]`. */
function snippetSql(table: string, column: number): string {
  return `snippet(${table}, ${column}, '${MATCH_START}', '${MATCH_END}', '…', 12)`;
}

/** Bodies longer than this many characters get their snippet from
 * `largeSnippet`: the cost of FTS5's own `snippet()` grows with the square of
 * the hits in a note (about 15 ms at this size, 4 s at 1 MB, 16 s at 2 MB). */
export const LARGE_BODY_CHARS = 64 * 1024;

const PIECE_CHARS = 2000;
/** Shared by neighbouring pieces, so a hit near a cut keeps its context. */
const PIECE_OVERLAP = 200;
/** A character no FTS5 token contains, where a body can be cut: ASCII other
 * than letters and digits, or CJK space/comma/full stop. */
const PIECE_BREAK = /[^A-Za-z0-9\u0080-\uffff]|[\u3000-\u3002]/g;

function* pieces(body: string): Generator<string> {
  const cutAfter = (from: number): number => {
    PIECE_BREAK.lastIndex = from;
    const m = PIECE_BREAK.exec(body);
    return m ? m.index + 1 : body.length;
  };
  for (let start = 0; ; ) {
    const end = cutAfter(start + PIECE_CHARS);
    yield body.slice(start, end);
    if (end === body.length) return;
    start = cutAfter(end - PIECE_OVERLAP);
  }
}

/** How many different words `snippet` marks. */
function distinctMarks(snippet: string): number {
  const marked = snippet.split(MATCH_START).slice(1);
  return new Set(marked.map((s) => s.slice(0, s.indexOf(MATCH_END)).toLowerCase())).size;
}

/**
 * Snippet for a large body in time linear in its length: index it piece by
 * piece in a throwaway in-memory FTS5 table, let `snippet()` pick the best
 * window of each piece, and keep the one marking the most different words
 * (the first on a tie). FTS5 still does all tokenizing and marking, so every
 * mark is a real hit, but the window may differ from the one `snippet()` would
 * pick over the whole body. `null` when no piece has a hit.
 */
function largeSnippet(body: string, match: string): string | null {
  const db = new Database(":memory:", { nativeBinding: nativeBinding() });
  try {
    db.exec(`CREATE VIRTUAL TABLE pieces USING fts5(body, tokenize='${FTS_TOKENIZER}')`);
    const insert = db.prepare("INSERT INTO pieces (body) VALUES (?)");
    const count = db.transaction(() => {
      let n = 0;
      for (const piece of pieces(body)) {
        insert.run(piece);
        n++;
      }
      return n;
    })();
    // A query word may only be in the note's title or fields, hence OR.
    const rows = db
      .prepare(
        `SELECT rowid AS piece, ${snippetSql("pieces", 0)} AS snip
         FROM pieces WHERE pieces MATCH ? ORDER BY rowid`,
      )
      .all(match.replaceAll('" "', '" OR "')) as { piece: number; snip: string }[];
    let best: { piece: number; snip: string } | null = null;
    let most = 0;
    for (const row of rows) {
      const n = distinctMarks(row.snip);
      if (n > most) [best, most] = [row, n];
    }
    if (best === null) return null;
    // At a cut, the note goes on although the piece doesn't.
    const head = best.piece > 1 && !best.snip.startsWith("…") ? "…" : "";
    const tail = best.piece < count && !best.snip.endsWith("…") ? "…" : "";
    return head + best.snip + tail;
  } finally {
    db.close();
  }
}

/**
 * Document-level BM25 search over `documents_fts`.
 *
 * Returns `[docId, score, snippet]` tuples ordered by score descending (best
 * first), capped at `limit`. `weights` are the five FTS5 column weights for
 * `title, tags, context, body, type` (config `fts_weights`, default
 * `[5, 3, 2, 1, 0.5]`) — inlined as literal SQL constants (not bound
 * parameters), matching Python's `bm25(documents_fts, 5,3,2,1,0.5)` call,
 * plus a trailing `0.0` weight for the UNINDEXED `doc_id` column. `bm25()`
 * returns lower-is-better; negated here (`-bm25(...)`) so `score` is
 * higher-is-better, matching every other ranking signal in this codebase.
 *
 * An empty/all-punctuation `query` sanitizes to `""`, which FTS5 MATCH can't
 * search — returns `[]` in that case without touching the database.
 *
 * Rows are ranked first and snippets built only for the ones returned: a
 * `snippet()` in the ranked query would run for every matching note.
 *
 * Ported from `bm25.py`'s `search_bm25`.
 */
export function searchBm25(
  conn: Database.Database,
  query: string,
  filters: Filters,
  limit: number,
  weights: Record<string, number>,
): [string, number, string][] {
  const match = sanitizeQuery(query);
  if (!match) {
    return [];
  }
  const [clause, params] = buildFilterClause(filters);
  // One weight per FTS column in declaration order, then 0.0 for the
  // UNINDEXED doc_id.
  const w = [...FTS_COLUMNS.map((c) => weights[c] ?? DEFAULT_FTS_WEIGHTS[c] ?? 1.0), 0.0];
  // NOTE: no table alias on documents_fts — FTS5 MATCH needs the real table
  // name. Weights are inlined (not bound) — SQLite's bm25() requires literal
  // numeric arguments.
  const rankSql = `
    SELECT documents_fts.rowid AS fts_rowid,
           documents_fts.doc_id AS doc_id,
           -bm25(documents_fts, ${w.map(formatSqlFloat).join(",")}) AS score
    FROM documents_fts
    JOIN documents d ON d.id = documents_fts.doc_id
    WHERE documents_fts MATCH ? AND ${clause}
    ORDER BY score DESC
    LIMIT ?
  `;
  const snippetOf = snippetSql("documents_fts", BODY_COLUMN);
  const from = "FROM documents_fts WHERE documents_fts MATCH ? AND rowid = ?";
  // One read transaction, so a write from another connection can't remove or
  // replace a ranked note before its snippet is read.
  return conn.transaction(() => {
    const rows = conn.prepare(rankSql).all(match, ...params, limit) as {
      fts_rowid: number;
      doc_id: string;
      score: number;
    }[];
    const bodyOrSnippet = conn.prepare(
      `SELECT length(body) > ${LARGE_BODY_CHARS} AS large,
              iif(length(body) > ${LARGE_BODY_CHARS}, body, ${snippetOf}) AS text ${from}`,
    );
    // Only for a large body without a hit (a title match, say), where it is cheap.
    const nativeSnippet = (rowid: bigint) =>
      conn.prepare(`SELECT ${snippetOf} ${from}`).pluck().get(match, rowid) as string;
    return rows.map((r): [string, number, string] => {
      // BigInt: FTS5 ignores `rowid = ?` when a plain number (bound as REAL)
      // is given, and returns the first matching note instead.
      const rowid = BigInt(r.fts_rowid);
      const { large, text } = bodyOrSnippet.get(match, rowid) as { large: number; text: string };
      return [
        r.doc_id,
        r.score,
        large ? (largeSnippet(text, match) ?? nativeSnippet(rowid)) : text,
      ];
    });
  })();
}
