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

/** Tokens in a snippet. */
const SNIPPET_TOKENS = 12;

/** Bodies longer than this many characters get their snippet from
 * `largeSnippet`: the cost of FTS5's own `snippet()` grows with the square of
 * the hits in a note (about 15 ms at this size, 4 s at 1 MB, 16 s at 2 MB). */
export const LARGE_BODY_CHARS = 64 * 1024;

const PIECE_CHARS = 2000;
/** Shared by neighbouring pieces, so a phrase across a cut is whole in one. */
const PIECE_OVERLAP = 200;
/** A character no FTS5 token contains, where a body can be cut. */
const PIECE_BREAK = /[^\p{L}\p{N}\p{M}\p{Co}\p{Cn}]/gu;
/** A token as FTS5's unicode61 sees it, which takes only these combining marks
 * for part of one. Only used to measure windows: FTS5 itself finds the hits. */
const TOKEN =
  /[\p{L}\p{N}\p{Co}](?:[\p{L}\p{N}\p{Co}]|[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d\u032e\u0330\u0331])*/gu;

function* pieces(body: string): Generator<{ at: number; text: string }> {
  const cutAfter = (from: number): number => {
    PIECE_BREAK.lastIndex = from;
    const m = PIECE_BREAK.exec(body);
    return m ? m.index + m[0].length : body.length;
  };
  for (let start = 0; ; ) {
    const end = cutAfter(start + PIECE_CHARS);
    yield { at: start, text: body.slice(start, end) };
    if (end === body.length) return;
    start = cutAfter(end - PIECE_OVERLAP);
  }
}

/** A marked stretch of a body, `[start, end)`, and the query words in it. */
interface Hit {
  start: number;
  end: number;
  words: number[];
}

/** Every hit of `words` in `body`, in order. FTS5 finds them, in pieces of the
 * body indexed in a throwaway in-memory table: `highlight()` over the whole
 * body would copy it once per hit. */
function findHits(body: string, words: string[]): Hit[] {
  const db = new Database(":memory:", { nativeBinding: nativeBinding() });
  try {
    db.exec(`CREATE VIRTUAL TABLE pieces USING fts5(text, tokenize='${FTS_TOKENIZER}');
             CREATE VIRTUAL TABLE marked USING fts5(text, tokenize='${FTS_TOKENIZER}')`);
    const starts: number[] = [];
    const insertPiece = db.prepare("INSERT INTO pieces (rowid, text) VALUES (?, ?)");
    db.transaction(() => {
      for (const { at, text } of pieces(body)) insertPiece.run(starts.push(at), text);
    })();
    // A query word may only be in the note's title or fields, hence OR.
    const rows = db
      .prepare(
        `SELECT rowid AS piece, highlight(pieces, 0, '${MATCH_START}', '${MATCH_END}') AS text
         FROM pieces WHERE pieces MATCH ? ORDER BY rowid`,
      )
      .all(words.map((w) => `"${w}"`).join(" OR ")) as { piece: number; text: string }[];

    const spans: { start: number; end: number }[] = [];
    for (const { piece, text } of rows) {
      let at = starts[piece - 1] ?? 0;
      for (const [i, part] of text.split(MATCH_START).entries()) {
        const length = i === 0 ? 0 : part.indexOf(MATCH_END);
        const last = spans.at(-1);
        // The overlap repeats hits of the piece before.
        if (length > 0 && last && at < last.end) last.end = Math.max(last.end, at + length);
        else if (length > 0) spans.push({ start: at, end: at + length });
        at += part.length - (i === 0 ? 0 : MATCH_END.length);
      }
    }

    // Which query words a hit stands for, asked once per spelling.
    const wordsOf = new Map<string, number[]>();
    const spellings: number[][] = [];
    const insertMarked = db.prepare("INSERT INTO marked (rowid, text) VALUES (?, ?)");
    db.transaction(() => {
      for (const { start, end } of spans) {
        const text = body.slice(start, end);
        if (wordsOf.has(text)) continue;
        const found: number[] = [];
        wordsOf.set(text, found);
        insertMarked.run(spellings.push(found), text);
      }
    })();
    const matching = db.prepare("SELECT rowid FROM marked WHERE marked MATCH ?").pluck();
    for (const [i, word] of words.entries()) {
      for (const id of matching.all(`"${word}"`) as number[]) spellings[id - 1]?.push(i);
    }
    return spans.map((s) => ({ ...s, words: wordsOf.get(body.slice(s.start, s.end)) ?? [] }));
  } finally {
    db.close();
  }
}

/**
 * What `snippet()` gives for a large body, in time linear in its length.
 * Follows FTS5's own choice of window: 1000 points for each query word in it,
 * 1 for each repeat, 100 for opening a sentence (120 the note), first best
 * wins. `null` when nothing in the body matches.
 */
function largeSnippet(rawBody: string, query: string): string | null {
  // These would shift the positions of the hits.
  const body = [MATCH_START, MATCH_END, "\0"].reduce((s, c) => s.replaceAll(c, " "), rawBody);
  const counts = new Map<string, number>();
  for (const t of queryTokens(query)) counts.set(t, (counts.get(t) ?? 0) + 1);
  const weights = [...counts.values()];
  const hits = findHits(body, [...counts.keys()]);
  if (hits.length === 0) return null;

  const tokenStart: number[] = [];
  const tokenEnd: number[] = [];
  for (const m of body.matchAll(TOKEN)) {
    tokenStart.push(m.index);
    tokenEnd.push(m.index + m[0].length);
  }
  const count = tokenStart.length;
  /** To FTS5, a sentence starts after a full stop or colon. */
  const opensSentence = (token: number): boolean => {
    if (token === 0) return true;
    let i = (tokenStart[token] as number) - 1;
    while (" \t\n\r".includes(body.charAt(i))) i--; // stops at the previous token
    return ".:".includes(body.charAt(i));
  };

  // The first and last token of each hit.
  const first: number[] = [];
  const last: number[] = [];
  let token = 0;
  for (const { start, end } of hits) {
    while (token + 1 < count && (tokenStart[token + 1] as number) <= start) token++;
    first.push(token);
    while (token + 1 < count && (tokenStart[token + 1] as number) < end) token++;
    last.push(token);
  }

  /** Score of the window at `from`, whose first hit is `hit`. */
  const scoreAt = (from: number, hit: number): { score: number; lastHit: number } => {
    const seen = new Set<number>();
    let score = 0;
    let i = hit;
    for (; i < hits.length && (first[i] as number) < from + SNIPPET_TOKENS; i++) {
      for (const w of hits[i]?.words ?? []) {
        const n = weights[w] ?? 1;
        score += seen.has(w) ? n : 1000 * n;
        seen.add(w);
      }
    }
    return { score, lastHit: i - 1 };
  };

  let best = 0;
  let from = 0;
  let sentence = 0; // the last sentence start up to the hit, and its first hit
  let sentenceHit = 0;
  let next = 1;
  let scored = -1;
  for (let hit = 0; hit < hits.length; hit++) {
    const at = first[hit] as number;
    const { score, lastHit } = scoreAt(at, hit);
    if (score > best) {
      best = score;
      // Centre the hits in the window.
      const width = (last[lastHit] as number) + 1 - at;
      const start = at - Math.trunc((SNIPPET_TOKENS - width) / 2);
      from = Math.max(0, Math.min(start, count - SNIPPET_TOKENS));
    }
    for (; next <= at; next++) {
      if (opensSentence(next)) sentence = next;
    }
    if (sentence === scored || sentence >= at) continue;
    scored = sentence;
    while ((first[sentenceHit] as number) < sentence) sentenceHit++;
    const opening = scoreAt(sentence, sentenceHit).score + (sentence === 0 ? 120 : 100);
    if (opening > best) {
      best = opening;
      from = sentence;
    }
  }

  const until = from + SNIPPET_TOKENS;
  const textStart = from === 0 ? 0 : (tokenStart[from] as number);
  const textEnd = until >= count ? body.length : (tokenEnd[until - 1] as number);
  let text = from === 0 ? "" : "…";
  let at = textStart;
  for (const { start, end } of hits) {
    if (end <= textStart || start >= textEnd) continue;
    const [a, b] = [Math.max(start, textStart), Math.min(end, textEnd)];
    text += body.slice(at, a) + MATCH_START + body.slice(a, b) + MATCH_END;
    at = b;
  }
  return text + body.slice(at, textEnd) + (until >= count ? "" : "…");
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
 * `snippet()` in the ranked query also runs for each row that enters the
 * running top `limit` and is pushed out again.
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
  // The markers are inlined as literal SQL text (not bound params) — the
  // internal control-char ones (see MATCH_START/MATCH_END's comment above).
  const snippetOf = `snippet(documents_fts, ${BODY_COLUMN}, '${MATCH_START}', '${MATCH_END}', '…', ${SNIPPET_TOKENS})`;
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
        large ? (largeSnippet(text, query) ?? nativeSnippet(rowid)) : text,
      ];
    });
  })();
}
