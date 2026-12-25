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

/** The cost of FTS5's `snippet()` grows with the square of the hits in a note.
 * A body up to this many bytes can't hold enough of them to matter. */
export const LARGE_BODY_BYTES = 64 * 1024;

/** Up to this many hits, `snippet()` is quick on a body of any size. */
const MAX_NATIVE_HITS = 1000;

/** Tokens between the places `manyHitsSnippet` keeps of a body: all of them
 * would take more memory than the body. */
const LANDMARK = 1024;

/** The terms FTS5 indexes for each text, in order. */
function ftsTerms(texts: string[]): string[][] {
  const db = new Database(":memory:", { nativeBinding: nativeBinding() });
  try {
    db.exec(`CREATE VIRTUAL TABLE texts USING fts5(text, tokenize='${FTS_TOKENIZER}');
             CREATE VIRTUAL TABLE terms USING fts5vocab(texts, instance)`);
    const insert = db.prepare("INSERT INTO texts (rowid, text) VALUES (?, ?)");
    db.transaction(() => {
      for (const [i, text] of texts.entries()) insert.run(i + 1, text);
    })();
    const found: string[][] = texts.map(() => []);
    const rows = db.prepare("SELECT doc, term FROM terms ORDER BY doc, offset").raw().all();
    for (const [doc, term] of rows as [number, string][]) found[doc - 1]?.push(term);
    return found;
  } finally {
    db.close();
  }
}

/** A query word: how many tokens it is, how often the query has it, and the
 * tokens of a body it starts at. */
interface Phrase {
  size: number;
  repeats: number;
  at: number[];
}

/** Where the words of `query` are in the bodies of `rowids`, from the index. */
function bodyHits(conn: Database.Database, query: string, rowids: number[]): Map<number, Phrase[]> {
  const repeats = new Map<string, number>();
  for (const word of queryTokens(query)) {
    const n = repeats.get(word) ?? 0;
    repeats.delete(word); // FTS5 lists hits on one token in the order of the query
    repeats.set(word, n + 1);
  }
  const phrases = ftsTerms([...repeats.keys()]);

  // A temp table, so the index itself does not change.
  conn.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_instances
             USING fts5vocab(main, documents_fts, instance)`);
  const instances = conn
    .prepare(
      `SELECT doc, offset FROM temp.fts_instances
       WHERE term = ? AND col = 'body' AND doc IN (${rowids.join(",")})`,
    )
    .raw();
  const offsets = new Map<string, Map<number, number[]>>();
  for (const term of new Set(phrases.flat())) {
    const byDoc = new Map<number, number[]>(rowids.map((id) => [id, []]));
    for (const row of instances.iterate(term)) {
      const [doc, offset] = row as [number, number];
      byDoc.get(doc)?.push(offset);
    }
    offsets.set(term, byDoc);
  }

  const counts = [...repeats.values()];
  return new Map(
    rowids.map((id) => [
      id,
      phrases.map((terms, i) => {
        const [first = [], ...rest] = terms.map((t) => offsets.get(t)?.get(id) ?? []);
        const later = rest.map((at) => new Set(at));
        const at = later.length
          ? first.filter((token) => later.every((set, j) => set.has(token + j + 1)))
          : first;
        return { size: terms.length, repeats: counts[i] ?? 1, at };
      }),
    ]),
  );
}

/** Matches the tokens of `body`. FTS5 says which characters are part of one,
 * as its Unicode tables are older than JavaScript's. */
function tokenPattern(body: string): RegExp {
  const seen = new Set<string>();
  for (const [char] of body.matchAll(/[^\0-\x7f]/gu)) seen.add(char);
  const chars = [...seen];
  const alone = ftsTerms(chars);
  const inside = ftsTerms(chars.map((c) => `x${c}x`));
  const starts = chars.filter((_, i) => alone[i]?.length).join("");
  const continues = chars.filter((_, i) => inside[i]?.length === 1).join("");
  return new RegExp(`[0-9A-Za-z${starts}][0-9A-Za-z${continues}]*`, "gu");
}

/**
 * What `snippet()` gives for a body with hits, in time linear in its length.
 * Follows FTS5's own choice of window (`fts5SnippetFunction`): 1000 points for
 * each query word in it, 1 for each repeat, 100 for opening a sentence (120
 * the note), first best wins.
 */
function manyHitsSnippet(body: string, phrases: Phrase[]): string {
  // Hits by token, then by place in the query, as one number each.
  const n = phrases.length;
  const hits = new Float64Array(phrases.reduce((sum, p) => sum + p.at.length, 0));
  let filled = 0;
  for (const [i, p] of phrases.entries()) {
    for (const token of p.at) hits[filled++] = token * n + i;
  }
  hits.sort();
  const tokenOf = (hit: number): number => Math.floor((hits[hit] as number) / n);
  const phraseOf = (hit: number): Phrase => phrases[(hits[hit] as number) % n] as Phrase;

  const pattern = tokenPattern(body);
  const sentences: number[] = [];
  const landmarks: number[] = []; // where every LANDMARK-th token starts
  let count = 0;
  let tokenEnd = 0;
  for (const m of body.matchAll(pattern)) {
    // To FTS5, a sentence starts after a full stop or colon and white space.
    if (count === 0 || /[.:][ \t\n\r]+$/.test(body.slice(tokenEnd, m.index))) {
      sentences.push(count);
    }
    if (count % LANDMARK === 0) landmarks.push(m.index);
    count++;
    tokenEnd = m.index + m[0].length;
  }

  /** Score of the window at `from`, whose first hit is `hit`, and the token
   * after its last one. */
  const scoreAt = (from: number, hit: number): { score: number; end: number } => {
    const seen = new Set<Phrase>();
    let score = 0;
    let end = from;
    for (let i = hit; i < hits.length && tokenOf(i) < from + SNIPPET_TOKENS; i++) {
      const phrase = phraseOf(i);
      score += (seen.has(phrase) ? 1 : 1000) * phrase.repeats;
      seen.add(phrase);
      end = tokenOf(i) + phrase.size;
    }
    return { score, end };
  };

  let best = 0;
  let from = 0;
  let sentence = 0; // the last one up to the hit, and its first hit
  let sentenceHit = 0;
  for (let hit = 0; hit < hits.length; hit++) {
    const token = tokenOf(hit);
    const { score, end } = scoreAt(token, hit);
    if (score > best) {
      best = score;
      // Centre the hits in the window.
      const start = token - Math.trunc((SNIPPET_TOKENS - (end - token)) / 2);
      from = Math.max(0, Math.min(start, count - SNIPPET_TOKENS));
    }
    while ((sentences[sentence + 1] ?? Infinity) <= token) sentence++;
    const opening = sentences[sentence] as number;
    if (opening >= token || count <= SNIPPET_TOKENS) continue;
    while (tokenOf(sentenceHit) < opening) sentenceHit++;
    const openingScore = scoreAt(opening, sentenceHit).score + (opening === 0 ? 120 : 100);
    if (openingScore > best) {
      best = openingScore;
      from = opening;
    }
  }

  // Where the tokens of the window start and end.
  const until = Math.min(from + SNIPPET_TOKENS, count);
  const starts: number[] = [];
  const ends: number[] = [];
  pattern.lastIndex = landmarks[Math.floor(from / LANDMARK)] as number;
  for (let token = from - (from % LANDMARK); token < until; token++) {
    const m = pattern.exec(body) as RegExpExecArray;
    if (token < from) continue;
    starts.push(m.index);
    ends.push(m.index + m[0].length);
  }

  let text = from === 0 ? "" : "…";
  let at = from === 0 ? 0 : (starts[0] as number);
  for (let hit = 0; hit < hits.length && tokenOf(hit) < until; hit++) {
    // Overlapping hits share their markers.
    const first = tokenOf(hit);
    let end = first + phraseOf(hit).size;
    for (; hit + 1 < hits.length && tokenOf(hit + 1) < end; hit++) {
      end = Math.max(end, tokenOf(hit + 1) + phraseOf(hit + 1).size);
    }
    if (first < from) continue;
    const a = starts[first - from] as number;
    const b = ends[Math.min(end, until) - 1 - from] as number;
    text += body.slice(at, a) + MATCH_START + body.slice(a, b) + MATCH_END;
    at = b;
  }
  return text + (until === count ? body.slice(at) : `${body.slice(at, ends.at(-1))}…`);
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
    // BigInt: FTS5 ignores `rowid = ?` when a plain number (bound as REAL) is
    // given, and returns the first matching note instead.
    const small = conn
      .prepare(`SELECT iif(octet_length(body) > ${LARGE_BODY_BYTES}, NULL, ${snippetOf}) ${from}`)
      .pluck();
    const snippets = rows.map((r) => small.get(match, BigInt(r.fts_rowid)) as string | null);

    const large = rows.filter((_, i) => snippets[i] === null).map((r) => r.fts_rowid);
    if (large.length > 0) {
      const hitsOf = bodyHits(conn, query, large);
      for (const [i, r] of rows.entries()) {
        const phrases = hitsOf.get(r.fts_rowid);
        if (!phrases) continue;
        const hits = phrases.reduce((sum, p) => sum + p.at.length * p.repeats, 0);
        const read = (sql: string, ...bound: unknown[]): string =>
          conn
            .prepare(sql)
            .pluck()
            .get(...bound, BigInt(r.fts_rowid)) as string;
        snippets[i] =
          hits > MAX_NATIVE_HITS
            ? manyHitsSnippet(read("SELECT body FROM documents_fts WHERE rowid = ?"), phrases)
            : read(`SELECT ${snippetOf} ${from}`, match);
      }
    }
    return rows.map((r, i): [string, number, string] => [r.doc_id, r.score, snippets[i] ?? ""]);
  })();
}
