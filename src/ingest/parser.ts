/** Frontmatter -> ParsedNote. Lenient about real-world vault data (DESIGN.md §4-5).
 * Ported from `legacy/python/src/qkb/ingest/parser.py`. */

import { readFileSync, statSync } from "node:fs";
import { basename, extname, relative, sep } from "node:path";
import matter from "gray-matter";
// Default import, not `* as yaml`: js-yaml v3 is CJS with `module.exports =
// {...}` (not individual `exports.foo = ...` assignments), which Node's
// real ESM/CJS interop can't statically re-derive named exports from — a
// namespace import only yields `{ default, "module.exports" }`, so
// `yaml.load(...)` is `undefined` at runtime (TypeError) despite type-
// checking fine and working under vitest's esbuild transform, which
// synthesizes named exports more permissively than Node itself. The
// default import binds directly to the CJS `module.exports` object in both
// Node's real interop and (via `esModuleInterop`) TypeScript's types, so
// `yaml.load`/`yaml.CORE_SCHEMA` resolve correctly in both.
import yaml from "js-yaml";
import { type ParsedNote, RESERVED_METADATA_KEY } from "../types.js";
import type { NoteFile } from "./vault-files.js";

/**
 * An opted-in note (has `context` or `source`) cannot be indexed because of
 * a data error - a missing `id`, or no parseable date.
 *
 * Thrown instead of returning null so the ingest pipeline's catch-all branch
 * treats it like any other transient parse failure: the note is logged,
 * counted as `skipped`, and (if it was previously indexed) protected from the
 * deletion sweep via its stored file_path. A null return is reserved for a
 * TRUE opt-out (no context AND no source), which is a legitimate de-index.
 */
export class NoteDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoteDataError";
  }
}

// Ports Python 3.11+ `datetime.fromisoformat`'s acceptance surface. That
// grammar is too context-sensitive for one regex (the time and offset
// sub-parts must each be *internally* consistent about using ":" or not,
// independently of each other, and a trailing fraction always means
// fractional *seconds* regardless of which clock field precedes it) so it's
// parsed in stages: date prefix -> single-char separator -> time -> offset.
// Week-date forms (YYYY-Www[-D]), which fromisoformat also accepts, are
// deliberately not implemented - vanishingly unlikely in vault frontmatter
// and not worth the added ISO-week-to-Gregorian conversion risk.

/** Matches the date prefix: extended `YYYY-MM-DD` or basic `YYYYMMDD`. Returns
 * the raw digit captures (so leading zeros survive) and how many characters
 * of the input the date consumed. */
function matchDatePrefix(
  v: string,
): { y: string; mo: string; d: string; restIndex: number } | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return { y: m[1] ?? "", mo: m[2] ?? "", d: m[3] ?? "", restIndex: m[0].length };
  m = /^(\d{4})(\d{2})(\d{2})/.exec(v);
  if (m) return { y: m[1] ?? "", mo: m[2] ?? "", d: m[3] ?? "", restIndex: m[0].length };
  return null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  // Day 0 of "next month" (JS Date month index == our 1-based month) is the
  // last day of the target month - a clean way to get days-in-month without
  // a lookup table (handles leap years for free).
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/** Splits a trailing `.digits` or `,digits` fraction off the end of a clock
 * value. fromisoformat treats this fraction as fractional *seconds* no
 * matter which field (hour/minute/second) it's attached to. */
function splitFraction(s: string): { core: string; frac: string | null } {
  const m = /^(.*)[.,](\d+)$/.exec(s);
  return m ? { core: m[1] ?? "", frac: m[2] ?? "" } : { core: s, frac: null };
}

interface ClockUnits {
  hh: number;
  mm: number | null;
  ss: number | null;
}

/** Parses `HH[:MM[:SS]]` (or the basic `HH[MM[SS]]` form), requiring the
 * ":" usage to be consistent between the two boundaries when both are
 * present. Returns the raw units with no range validation. */
function parseClockValue(s: string): ClockUnits | null {
  const m = /^(\d{2})(?:(:?)(\d{2})(?:(:?)(\d{2}))?)?$/.exec(s);
  if (!m) return null;
  const [, hh, colon1, mm, colon2, ss] = m;
  if (mm !== undefined && ss !== undefined && colon1 !== colon2) return null;
  return {
    hh: Number(hh),
    mm: mm !== undefined ? Number(mm) : null,
    ss: ss !== undefined ? Number(ss) : null,
  };
}

function validateTimePart(s: string): boolean {
  if (s.length === 0) return false;
  const { core } = splitFraction(s);
  const units = parseClockValue(core);
  if (!units) return false;
  const { hh, mm, ss } = units;
  if (hh < 0 || hh > 23) return false;
  if (mm !== null && (mm < 0 || mm > 59)) return false;
  if (ss !== null && (ss < 0 || ss > 59)) return false;
  return true;
}

/** Validates a UTC offset ("Z" or `[+-]HH[:MM[:SS]]`, optionally with a
 * fraction). Python does not range-check the individual offset fields
 * (empirically, `+00:60` is accepted and normalized) - only that the total
 * magnitude stays strictly under 24h. */
function validateOffsetPart(s: string): boolean {
  if (s === "Z") return true;
  const sign = s[0];
  if (sign !== "+" && sign !== "-") return false;
  const body = s.slice(1);
  if (body.length === 0) return false;
  const { core, frac } = splitFraction(body);
  const units = parseClockValue(core);
  if (!units) return false;
  const { hh, mm, ss } = units;
  const fracSeconds = frac ? Number(`0.${frac}`) : 0;
  const totalSeconds = hh * 3600 + (mm ?? 0) * 60 + (ss ?? 0) + fracSeconds;
  return totalSeconds < 24 * 3600;
}

function validateTimeAndOffset(rest: string): boolean {
  if (rest.length === 0) return true; // date-only
  if (rest.length < 2) return false; // lone separator, nothing after it
  const afterSep = rest.slice(1); // separator itself: any single character
  const offsetIdx = afterSep.search(/[Z+-]/);
  const timePart = offsetIdx === -1 ? afterSep : afterSep.slice(0, offsetIdx);
  const offsetPart = offsetIdx === -1 ? null : afterSep.slice(offsetIdx);
  if (!validateTimePart(timePart)) return false;
  if (offsetPart !== null && !validateOffsetPart(offsetPart)) return false;
  return true;
}

function pad2(s: string): string {
  return s.padStart(2, "0");
}

// Mirrors PyYAML's SafeLoader implicit timestamp resolver (the exact regex
// pulled from `yaml.resolver.Resolver.yaml_implicit_resolvers` at the Python
// REPL), which is what `frontmatter.load()` (parser.py's `frontmatter.load`)
// uses. A `created`/`date` value shaped like this is auto-parsed by PyYAML
// into a `datetime`/`date` *before* parser.py's `parse_date_lenient` ever
// sees it - so its acceptance surface and its `.isoformat()` rendering both
// need to be emulated as a *first-chance* path, ahead of the
// fromisoformat-parity parser above. This is a different grammar from
// fromisoformat: the date-only branch requires exactly 2-digit month/day
// with no time part; the time-bearing branch allows 1-2 digit month/day/hour
// but mandates 2-digit `:MM:SS`, and the offset has no basic (no-colon) or
// seconds-bearing form.
const YAML_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const YAML_DATETIME_RE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt]|[ \t]+)(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d*))?(?:[ \t]*(?:(Z)|([+-])(\d{1,2})(?::(\d{2}))?))?$/;

/** Formats a PyYAML-resolver offset the way `datetime.timezone(delta).
 * __str__` / `.isoformat()` would: magnitude-based, always `±HH:MM`, and a
 * zero-magnitude offset (e.g. `-00:00`) always renders as `+00:00` (no
 * negative zero) - verified empirically against real PyYAML. */
function formatYamlOffset(sign: string, hourStr: string, minuteStr: string | undefined): string {
  const totalMinutes = Number(hourStr) * 60 + Number(minuteStr ?? "0");
  const signedMinutes = sign === "-" ? -totalMinutes : totalMinutes;
  if (signedMinutes === 0) return "+00:00";
  const neg = signedMinutes < 0;
  const abs = Math.abs(signedMinutes);
  return `${neg ? "-" : "+"}${pad2(String(Math.floor(abs / 60)))}:${pad2(String(abs % 60))}`;
}

/** Renders a captured fraction string the way `datetime.isoformat()` would:
 * truncated/padded to exactly 6 digits (microseconds), and omitted entirely
 * if that resolves to zero - even for an explicit `.000000` - verified
 * empirically against real PyYAML + `.isoformat()`. */
function formatYamlFraction(fracDigits: string | undefined): string {
  if (fracDigits === undefined) return "";
  const micros = fracDigits.slice(0, 6).padEnd(6, "0");
  return Number(micros) === 0 ? "" : `.${micros}`;
}

/** Emulates PyYAML's implicit timestamp resolver + the `.isoformat()` call
 * parser.py makes on whatever it produces: returns the effective date and
 * the full canonical rendering if (and only if) `raw` is shaped like
 * something PyYAML would have auto-parsed into a `date`/`datetime`, else
 * `null` (meaning: treat `raw` as PyYAML would have left it - a plain
 * string, to be tried against the fromisoformat-parity parser instead).
 *
 * Range/magnitude validation (hour 0-23, minute/second 0-59, offset
 * magnitude < 24h) mirrors what the underlying `datetime`/`timezone`
 * constructors would raise ValueError for. Real PyYAML would let that
 * exception escape `yaml.safe_load()` uncaught (parse_date_lenient's
 * try/except only wraps the *string* fromisoformat path, never executed for
 * an already-parsed object) - crashing the whole document load rather than
 * returning null. Reproducing an uncaught-exception crash from here isn't
 * practical (or worth it: a real vault is exceedingly unlikely to contain
 * `created: 2026-03-15T99:00:00` unquoted), so this deliberately returns
 * null instead, falling through to the ordinary parser - which independently
 * rejects genuinely out-of-range values too, so the net "unparseable"
 * outcome still matches. */
function matchYamlTimestamp(raw: string): { date: string; isoformat: string } | null {
  let m = YAML_DATE_ONLY_RE.exec(raw);
  if (m) {
    const [, y, mo, d] = m as unknown as [string, string, string, string];
    if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) return null;
    const date = `${y}-${mo}-${d}`;
    return { date, isoformat: date };
  }
  m = YAML_DATETIME_RE.exec(raw);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss, frac, z, tzSign, tzHour, tzMinute] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string | undefined,
    string | undefined,
    string | undefined,
    string | undefined,
    string | undefined,
  ];
  if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) return null;
  const hhNum = Number(hh);
  const mmNum = Number(mm);
  const ssNum = Number(ss);
  if (hhNum < 0 || hhNum > 23 || mmNum < 0 || mmNum > 59 || ssNum < 0 || ssNum > 59) return null;
  let offset = "";
  if (z !== undefined) {
    offset = "+00:00";
  } else if (tzSign !== undefined) {
    const tzHourNum = Number(tzHour ?? "0");
    const tzMinuteNum = Number(tzMinute ?? "0");
    const magnitudeMinutes = tzHourNum * 60 + tzMinuteNum;
    if (magnitudeMinutes >= 24 * 60) return null;
    offset = formatYamlOffset(tzSign, tzHour ?? "0", tzMinute);
  }
  const date = `${y}-${pad2(mo)}-${pad2(d)}`;
  const isoformat = `${date}T${pad2(hh)}:${mm}:${ss}${formatYamlFraction(frac)}${offset}`;
  return { date, isoformat };
}

export function parseDateLenient(value: unknown): string | null {
  if (value instanceof Date) {
    // Defensive: the yaml engine below (CORE_SCHEMA) never produces Date
    // instances - it keeps date-like scalars as strings, mirroring how
    // parser.py reads the *raw* alias value for created_at. Kept for parity
    // with parser.py's `isinstance(value, dt.date)` branches in case a
    // caller ever passes a native Date some other way.
    const y = value.getUTCFullYear();
    const mo = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${mo}-${d}`;
  }
  if (typeof value === "string") {
    const v = value.trim();
    if (!v || v.startsWith("<%")) return null;
    // First-chance: emulates meta[key] already being a PyYAML-parsed
    // date/datetime object, exactly as parser.py's isinstance branches see
    // it - bypassing fromisoformat's (different) grammar entirely.
    const yamlMatch = matchYamlTimestamp(v);
    if (yamlMatch) return yamlMatch.date;
    const dateMatch = matchDatePrefix(v);
    if (!dateMatch) return null;
    const { y, mo, d, restIndex } = dateMatch;
    if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) return null;
    if (!validateTimeAndOffset(v.slice(restIndex))) return null;
    return `${y}-${mo}-${d}`;
  }
  return null;
}

/** Canonicalizes a raw `created`/`date` frontmatter string the way Python's
 * `datetime.isoformat()` would, IF (and only if) PyYAML would have auto-
 * parsed it into a `datetime`/`date` in the first place (see
 * `matchYamlTimestamp`). Values PyYAML would have left as a plain string
 * (e.g. `2026-03-15T13`, hour-only - `:MM:SS` isn't optional in PyYAML's
 * resolver) pass through unchanged, matching `str(created_raw)` in Python. */
function canonicalizeCreatedAt(raw: string): string {
  return matchYamlTimestamp(raw)?.isoformat ?? raw;
}

function get(meta: Record<string, unknown>, aliases: string[]): unknown {
  for (const key of aliases) {
    if (key in meta) {
      const v = meta[key];
      if (v !== null && v !== "") return v;
    }
  }
  return null;
}

/**
 * Walk an alias list and return the (raw, parsed) pair for the first alias
 * whose value is present, non-empty, AND satisfies `parse`.
 *
 * Unlike `get`, a present-but-unparseable value does not stop the search:
 * per DESIGN.md §5, invalid values fall through to the next alias.
 */
function getParsed<T>(
  meta: Record<string, unknown>,
  aliases: string[],
  parse: (value: unknown) => T | null,
): [unknown, T] | null {
  for (const key of aliases) {
    if (key in meta) {
      const v = meta[key];
      if (v !== null && v !== "") {
        const parsed = parse(v);
        if (parsed !== null) return [v, parsed];
      }
    }
  }
  return null;
}

/** A frontmatter value as a list of trimmed, non-empty strings: a YAML list,
 * or a comma-separated string. */
function toStringList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value.map((v) => String(v)) : String(value).split(",");
  return items.map((t) => t.trim()).filter((t) => t.length > 0);
}

/** The text of an ATX heading line, or null when it isn't one: same result as
 * `/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/`, whose overlapping repeats take cubic
 * time on a heading with a long run of spaces inside it. */
function headingText(line: string): string | null {
  const open = /^\s{0,3}#{1,6}\s/.exec(line);
  if (!open) return null;
  const rest = line.slice(open[0].length);
  const text = rest.trimStart();
  // Only whitespace after the `#`s: the regex kept its last non-newline char.
  if (!text) return rest.replace(/[\r\u2028\u2029]/g, "").at(-1) ?? null;
  let end = text.trimEnd().length;
  while (text[end - 1] === "#") end--;
  // Nothing but closing `#`s: the regex kept the first.
  const heading = text.slice(0, end).trimEnd() || "#";
  return /[\r\u2028\u2029]/.test(heading) ? null : heading;
}

/** Contents of every `[[...]]` on a line, as `/\[\[([^\]\n]+?)\]\]/g` finds
 * them, without that regex's rescan of the line from every unclosed `[[`. */
function* bracketLinks(line: string): Generator<string> {
  let from = 0;
  while (true) {
    const open = line.indexOf("[[", from);
    const close = open === -1 ? -1 : line.indexOf("]", open + 2);
    if (close === -1) return;
    // A link can't contain `]`, so every `[[` before this one ends here too.
    const closed = close > open + 2 && line[close + 1] === "]";
    if (closed) yield line.slice(open + 2, close);
    from = close + (closed ? 2 : 1);
  }
}

/** Text of every ATX heading (`#` … `######`) outside fenced code blocks.
 * Headings are short, deliberate summaries of what follows, so they rank
 * above body text (#34). */
export function extractHeadings(body: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      const marker = (f[1] as string)[0] as string;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const h = headingText(line);
    if (h !== null) out.push(h);
  }
  return out;
}

/** Targets of every `[[wikilink]]` / `![[embed]]` in the body, outside
 * fenced code: the part before `#` (heading) or `|` (display text), trimmed,
 * de-duplicated in first-seen order. `[[#Heading]]` (a same-note link) is
 * skipped (#36). */
export function extractWikilinks(body: string): string[] {
  const seen = new Set<string>();
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      const marker = (f[1] as string)[0] as string;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    for (const link of bracketLinks(line)) {
      const target = link.split("|")[0]?.split("#")[0]?.trim() ?? "";
      if (target) seen.add(target);
    }
  }
  return [...seen];
}

function stringify(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((v) => String(v)).join(", ");
  }
  return String(value);
}

function countNewlines(s: string): number {
  let n = 0;
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++;
  return n;
}

/** Required frontmatter alias-map keys (mirrors `qkb.config.DEFAULT_FRONTMATTER`). */
function aliasesFor(fmMap: Record<string, string[]>, key: string): string[] {
  const v = fmMap[key];
  if (v === undefined) {
    throw new Error(`frontmatter alias map is missing required key "${key}"`);
  }
  return v;
}

export function parseNote(
  path: string,
  vaultRoot: string,
  fmMap: Record<string, string[]>,
  declaredFields: string[] = [],
  siblingFields: string[] = [],
  file: NoteFile = { raw: readFileSync(path, "utf-8") },
): ParsedNote | null {
  // gray-matter's default (js-yaml DEFAULT_SCHEMA) auto-parses YAML 1.1
  // timestamps into JS Date objects - which, unlike Python's tz-aware
  // datetime, cannot round-trip the original UTC offset (toISOString always
  // emits "Z"). CORE_SCHEMA drops the timestamp type so date-like scalars
  // stay strings, letting us read the raw alias value for created_at exactly
  // like parser.py does via PyYAML's isoformat()-preserving datetime.
  const { raw } = file;
  const post = matter(raw, {
    engines: {
      yaml: (s: string) => yaml.load(s, { schema: yaml.CORE_SCHEMA }) as object,
    },
  });
  const meta = post.data as Record<string, unknown>;

  // The only requirement is an `id`: it is what tracks a note across
  // renames and moves (#33). A note without one is simply not indexed — a
  // legitimate opt-out, so a previously indexed note that loses its id is
  // de-indexed by the sweep.
  const noteId = get(meta, aliasesFor(fmMap, "id"));
  if (noteId === null) {
    return null;
  }

  // Date: `date`, else `created`, else `modified`, else the file's mtime —
  // never a reason to drop a note.
  const createdHit = getParsed(meta, aliasesFor(fmMap, "created"), parseDateLenient);
  const dateHit = getParsed(meta, aliasesFor(fmMap, "date"), parseDateLenient);
  const modifiedHit = getParsed(meta, aliasesFor(fmMap, "modified"), parseDateLenient);
  let effective = dateHit?.[1] ?? createdHit?.[1] ?? modifiedHit?.[1] ?? null;
  let createdAt: string;
  if (effective === null) {
    const mtime = file.mtime ?? statSync(path).mtime;
    effective = mtime.toISOString().slice(0, 10);
    createdAt = mtime.toISOString();
  } else {
    createdAt = createdHit === null ? effective : canonicalizeCreatedAt(String(createdHit[0]));
  }

  // Tags drop a leading `#` (Obsidian accepts both `tag` and `#tag`).
  const tags = toStringList(get(meta, aliasesFor(fmMap, "tags")))
    .map((t) => t.replace(/^#/, ""))
    .filter((t) => t.length > 0);
  const aliases = toStringList(get(meta, aliasesFor(fmMap, "aliases")));

  const consumed = new Set(Object.values(fmMap).flat());
  if (RESERVED_METADATA_KEY in meta) {
    // This key is reserved by Storage for its metadata-change hash row. A
    // note carrying it in frontmatter would collide on the metadata
    // (document_id, key) PK at write time; strip it here so the storage
    // layer's own filter is never even exercised.
    console.warn(`${path}: dropping reserved frontmatter key "${RESERVED_METADATA_KEY}"`);
  }
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (consumed.has(k) || k === RESERVED_METADATA_KEY) continue;
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) {
      continue;
    }
    extra[k] = stringify(v);
  }

  const fields: Record<string, string> = {};
  for (const key of declaredFields) {
    const v = extra[key];
    if (v !== undefined) fields[key] = v;
  }

  const titleRaw = get(meta, aliasesFor(fmMap, "title"));
  const typeRaw = get(meta, aliasesFor(fmMap, "type"));
  const filePath = relative(vaultRoot, path).split(sep).join("/");

  return {
    id: String(noteId),
    type: typeRaw ? String(typeRaw) : "note",
    title: titleRaw ? String(titleRaw) : basename(path, extname(path)),
    effectiveDate: effective,
    createdAt,
    tags,
    aliases,
    headings: extractHeadings(post.content),
    links: extractWikilinks(post.content),
    extraMetadata: extra,
    fields,
    siblingKeys: siblingFields.filter((k) => k in fields),
    body: post.content,
    // gray-matter's content is always a suffix of the file.
    bodyLine: countNewlines(raw.slice(0, raw.length - post.content.length)) + 1,
    filePath,
  };
}
