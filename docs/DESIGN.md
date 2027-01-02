# QKB — Query Knowledge Base — Technical Design Document

**Project**: qkb (npm package: `@miguelarios/qkb`)
**Status**: Describes the TypeScript implementation (0.6); ADR-014–021 refine it
**Date**: 2026-10-17 (reconciled with ADR-001–008 on 2026-07-06; original design 2026-04-02)
**Positioning**: An Obsidian-native semantic search engine — QMD's search philosophy adapted for structured knowledge systems with frontmatter metadata
**Source of truth**: Obsidian vault markdown files with YAML frontmatter
**Decision log**: [adr/architecture-decisions.md](adr/architecture-decisions.md) — where this document and an ADR conflict, the ADR wins and this document has a bug.

---

## 1. What This Is

An on-device hybrid search engine for Obsidian vaults that understands frontmatter metadata. Where QMD treats markdown files as flat documents organized by directory, qkb treats them as nodes in a structured knowledge system — with types, contexts, sources, sibling relationships, and date semantics derived directly from YAML frontmatter.

> **Since 0.6** every note with an `id` is indexed and `context`/`source` are ordinary properties (ADR-017); ranking, related notes, reranking and query expansion changed too (ADR-018–020). ADRs win where this document disagrees.

Content opts in to indexing via frontmatter properties (`context` and/or `source`). The system is two subsystems sharing a SQLite database: an **ingestion pipeline** (batch, write-heavy, idempotent) and a **search engine** (read-only, latency-sensitive, multi-interface).

### Why not QMD out of the box?

QMD is a search engine for files on disk. It knows about collections (directories) and user-added context descriptions. But it has no awareness of frontmatter properties. It can't filter by `context: family-health` or `type: transcript`. It can't resolve date priority logic. It doesn't know that a transcript and its AI notes are siblings because they share a `source` slug. The entire frontmatter contract — the thing that makes search results *useful* rather than just *relevant* — doesn't exist in QMD's world.

What QMD does excellently is the search algorithm: query expansion, multi-path retrieval, RRF fusion, position-aware re-rank blending. This design borrows heavily from those techniques.

### Inspirations

- **QMD** (Tobi Lütke) — Search algorithm architecture: hybrid BM25 + vector, RRF fusion, query expansion, position-aware re-rank blending, MCP server, CLI interface
- **Granola AI** — Meeting transcription → structured notes → semantic search
- **Matthew Berman's OpenClaw knowledge base** — Validated the stack: local embeddings, SQLite + sqlite-vec, hybrid search
- **Google Personal Intelligence** — Aspirational vision for cross-context personal AI

---

## 2. Two Subsystems

The system splits cleanly into two independent subsystems that share a SQLite database but have completely different concerns.

### Subsystem 1: Ingestion Pipeline

Batch process. Write-heavy. Idempotent. Runs on a schedule or on-demand.

Concerns: vault walking, frontmatter parsing, content hashing, chunking, embedding, SQLite storage, re-indexing, de-indexing.

### Subsystem 2: Search Engine

Read-only. Latency-sensitive. Serves CLI, MCP, and HTTP consumers.

Concerns: query parsing, metadata filtering, BM25 keyword search, vector similarity search, RRF fusion, optional query expansion, optional LLM re-ranking, result formatting, sibling surfacing, document retrieval.

```
┌──────────────────────────────────────────────────────────────────────────┐
│                         Obsidian Vault                                    │
│           (source of truth — markdown files with frontmatter)            │
└────────────────────────────┬─────────────────────────────────────────────┘
                             │
              ┌──────────────┴──────────────┐
              ▼                             ▼
┌───────────────────────┐       ┌───────────────────────────────────────┐
│  INGESTION PIPELINE   │       │          SEARCH ENGINE                │
│                       │       │                                       │
│  Vault Walker         │       │  CLI: qkb search/query/get            │
│  Frontmatter Parser   │       │  MCP: tool server (stdio or HTTP)     │
│  Content Hasher       │       │  HTTP: GET /health (container probe)  │
│  Smart Chunker        │       │                                       │
│  Embedding Provider   │       │  Query Expansion (optional, needs LLM)│
│  SQLite Writer        │       │  BM25 Document Search (FTS5, weighted)│
│                       │       │  Vector Similarity Search (sqlite-vec)│
│  Runs: cron / on-     │       │  RRF Fusion (document-level)          │
│        demand / watch │       │  Position-Aware Re-ranking (optional) │
│                       │       │  Metadata Filtering                   │
│                       │       │  Source Grouping + Sibling Surfacing  │
│                       │       │  Document Retrieval (3 formats)       │
└───────────┬───────────┘       └──────────────┬────────────────────────┘
            │                                  │
            └──────────┐    ┌──────────────────┘
                       ▼    ▼
              ┌───────────────────────┐
              │   SQLite Database     │
              │                       │
              │  documents (metadata) │
              │  documents_fts (BM25) │
              │  chunks (text)        │
              │  chunks_vec (vectors) │
              │  tags                 │
              │  metadata (key-value) │
              └───────────────────────┘
```

---

## 3. Language & Dependencies

### Primary language: TypeScript (Node.js ≥ 20)

qkb started in Python (`qkb-search` on PyPI, last copy under `legacy/python/` at tag `v0.4.3`) and was rewritten in TypeScript, published to npm from 0.4. The reason is embedding throughput: `node-llama-cpp` ships prebuilt Metal-accelerated binaries, so a full re-embed on Apple Silicon takes minutes instead of hours (README, "Why the rewrite"). It is also the stack QMD uses. Code sketches in this document are illustrative pseudocode carried over from the original design; `src/` is authoritative.

### Key dependencies

| Package | Purpose |
|---------|---------|
| `better-sqlite3` | Synchronous SQLite driver (FTS5 included) |
| `sqlite-vec` | Vector similarity search extension for SQLite |
| `node-llama-cpp` | In-process GGUF inference: the default `llama` embedding provider, plus optional reranking and query expansion |
| `gray-matter` + `js-yaml` | Parse YAML frontmatter from markdown; `js-yaml` also parses `config.yaml` |
| `smol-toml` | Parse a legacy `config.toml` (deprecated fallback) |
| `commander` | CLI framework |
| `cli-progress` | Progress bars for `ingest` / `embed` |
| `@modelcontextprotocol/server` + `@modelcontextprotocol/node` | MCP server, TypeScript SDK v2 (stdio and Streamable HTTP; protocol revision 2026-07-28, and 2025 revisions) |
| `zod` | MCP tool input schemas |

Dev tooling: TypeScript (`tsc`), `vitest` (tests), `biome` (lint + format), `tsx` (scripts). The HTTP transport uses Node's built-in `node:http`; there is no web framework.

Embedding and LLM dependencies are runtime-selected via the provider abstraction (see §7.3).

---

## 4. Obsidian Frontmatter Contract

### Universal properties (every note, enforced by Linter)

| Property | Source | Format | Example |
|----------|--------|--------|---------|
| `id` | Any UUID-producing method (plugin, macro, script — see ADR-003) | UUID v4 | `31d5dce7-b7d7-4d8d-8292-414d2c5340b6` |
| `type` | Linter default | Open string, default `note` | `transcript`, `ai-notes`, `jd`, `article` |
| `created` | Linter YAML Timestamp rule | ISO 8601 datetime with offset | `2026-03-15T13:50:19-06:00` |
| `title` | Linter/template | Free text; falls back to filename if absent | `Project Kickoff Transcript` |

Legacy key: a small number of older notes use `date created` instead of `created` (both hold ISO 8601 datetimes). The parser accepts `created` first, then `date created`, so no vault migration is required.

### Indexing properties (presence of either triggers ingestion)

| Property | Purpose | Example values |
|----------|---------|---------------|
| `context` | Topical grouping slug | `family-health`, `homelab-traefik`, `acme-corp-pm-role` |
| `source` | Sibling-joining key | `2026-03-15-project-kickoff`, `https://blog.example.com/post` |

An empty value does not trigger indexing: notes with `context:` or `source:` present but blank (observed in real vaults, e.g. left by templates) are treated as if the property were absent.

**Context normalization**: `context` is a short grouping label, not prose. It does not have to be a hyphenated slug — `laundry tips` is valid — but values are normalized at ingestion (trimmed, lowercased) and context filters match case-insensitively, so `Laundry Tips` and `laundry tips` are the same group. What makes context useful is *consistency*, which tooling supports: `qkb contexts` lists existing values with counts so users (and agents) pick from what exists instead of inventing near-duplicates.

### Configurable field mapping

Every frontmatter key above is a **default, not a requirement**. The mapping is user-configurable via the config file, so any vault can adopt qkb without changing its existing conventions (e.g., a vault using `uid` instead of `id`, or `name` instead of `title`, just remaps):

```yaml
# ~/.config/qkb/config.yaml
frontmatter:
  id:      id
  type:    type
  title:   title
  date:    date
  created: [created, date created]   # list = aliases, first present wins
  tags:    tags
```

Internally the pipeline only ever speaks the canonical names (left-hand side); the mapping is applied once at parse time.

### Optional enrichment

| Property | Purpose |
|----------|---------|
| `tags` | Flat Obsidian labels for cross-cutting filters |
| `date` | Optional override — "when did this event happen" (see §5) |
| Domain-specific | `provider`, `interviewer`, etc. — stored in the `metadata` key-value table (ADR-006) |

### How this differs from QMD

QMD organizes by *collections* (directories) and *user-added context descriptions* (text attached to paths via `qmd context add`). qkb organizes by *frontmatter properties* that live inside each document. This means: metadata travels with the file (survives moves and renames), relationships like sibling documents are intrinsic (shared `source` slug), and filtering/scoping is always available because it's in the data, not in an external mapping.

---

## 5. Date Handling

The pipeline stores two timestamps per document: `created_at` (full ISO 8601 datetime from frontmatter, preserving time and offset) and `effective_date` (a `YYYY-MM-DD` date used for filtering). Resolution order for `effective_date`:

```
1. frontmatter["date"]     — explicit event date (optional, user- or pipeline-set)
2. frontmatter["created"]  — linter-stamped ISO datetime (or legacy "date created")
```

`created` reflects when the file was created in Obsidian. Most of the time, this is also when the event happened. But for pipeline-generated transcripts, the file might be created a day after the meeting or appointment. In that case, the pipeline stamps a `date` field with the actual event date, and the ingestion script uses that instead.

Real-vault caveats the parser must handle (all observed in the wild):

- `created` is an ISO 8601 datetime with timezone offset (`2026-01-08T13:50:19-06:00`) — the date part is extracted for `effective_date`.
- `date` values may be invalid: unexpanded Templater artifacts (`<% tp.date.now() %>`) or empty strings. Invalid `date` values are ignored with a warning, falling back to `created`.
- YAML may parse dates as `datetime.date`/`datetime.datetime` objects rather than strings — both are normalized.

```python
def resolve_effective_date(frontmatter: dict) -> str:
    """Priority: date > created > date created. Returns YYYY-MM-DD.

    Invalid or missing values fall through to the next source;
    a document with no parseable date at all is skipped with a warning.
    """
    for key in ("date", "created", "date created"):
        parsed = parse_date_lenient(frontmatter.get(key))  # str | date | datetime -> date | None
        if parsed:
            return parsed.isoformat()
    raise SkipDocument("no parseable date")
```

---

## 6. SQLite Schema

Single database file: `qkb.db`

> **Reconciliation note**: This schema reflects ADR-005 (document-level BM25 with weighted columns), ADR-006 (metadata key-value table), ADR-007 (FTS5 column weights), and ADR-008 (tags stored in both the junction table and FTS5). The original design used chunk-level FTS5 (`chunks_fts`); that was superseded.

### `documents`

```sql
CREATE TABLE documents (
    id             TEXT PRIMARY KEY,         -- UUID from frontmatter
    type           TEXT NOT NULL,            -- 'transcript', 'ai-notes', 'article', etc.
    context        TEXT,                     -- nullable topical grouping slug
    source         TEXT,                     -- nullable sibling-joining key
    effective_date TEXT NOT NULL,            -- YYYY-MM-DD, resolved: date > created (§5)
    created_at     TEXT NOT NULL,            -- full ISO 8601 datetime from frontmatter 'created'
    file_path      TEXT NOT NULL,            -- relative path from vault root
    content_hash   TEXT NOT NULL,            -- SHA-256 of markdown body
    title          TEXT,                     -- frontmatter 'title', fallback: filename without extension
    vault_name     TEXT NOT NULL DEFAULT 'Notes',  -- for constructing obsidian:// URIs at query time
    indexed_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
```

### `documents_fts` (FTS5 — document-level BM25, ADR-005/007)

One row per document. Weighted columns let a title match rank very differently from a body mention. `doc_id` is stored but unindexed — it maps FTS5 hits back to `documents.id` (a TEXT UUID, which can't serve as an FTS5 content rowid).

```sql
CREATE VIRTUAL TABLE documents_fts USING fts5(
    title,                                   -- weight 5.0
    tags,                                    -- weight 3.0, space-separated (ADR-008)
    context,                                 -- weight 2.0
    body,                                    -- weight 1.0, full markdown body
    type,                                    -- weight 0.5
    doc_id UNINDEXED,                        -- documents.id (UUID)
    tokenize='porter unicode61'
);

-- Query shape:
-- SELECT doc_id, bm25(documents_fts, 5.0, 3.0, 2.0, 1.0, 0.5) AS score
-- FROM documents_fts WHERE documents_fts MATCH ?
-- ORDER BY score LIMIT ?;
-- (FTS5 bm25() returns lower-is-better; negate or sort ascending.)
```

Weight rationale (ADR-007): weights reflect signal density relative to text volume. Title is short and human-written — a keyword match there is highly intentional. Tags are human-curated labels. Context is a single slug. Body is the bulk of the text. Type is usually better used as a filter (`--type transcript`) than a free-text match. Tunable once real data is available. `source`, `date`, and `id` are excluded from FTS5 — they're identifiers and timestamps, not text to match against.

### `chunks`

Chunks exist for the *vector* path (and for showing matched passages). BM25 operates on whole documents; vectors operate on chunks.

```sql
CREATE TABLE chunks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id   TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index   INTEGER NOT NULL,          -- 0-based position within document
    chunk_text    TEXT NOT NULL,
    chunk_source  TEXT NOT NULL DEFAULT 'body',  -- 'body' or 'attachment:<filename>' (future)
    token_count   INTEGER,
    UNIQUE(document_id, chunk_index)
);
```

### `chunks_vec` (sqlite-vec)

```sql
CREATE VIRTUAL TABLE chunks_vec USING vec0(
    chunk_id  INTEGER PRIMARY KEY,           -- maps to chunks.id
    embedding float[768]                     -- dimension depends on model, configurable
);
```

### `tags` (junction table — exact filtering, ADR-008)

Tags live in **two places**: this junction table for exact AND-match filtering (`--tags phone-screen` must match the whole hyphenated tag, which FTS5's tokenizer would split), and the FTS5 `tags` column for BM25 relevance boosting. Both are written at ingestion time from the same frontmatter source, so they can't drift.

```sql
CREATE TABLE tags (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    tag         TEXT NOT NULL,
    PRIMARY KEY (document_id, tag)
);
```

### `metadata` (key-value — ADR-006)

Frontmatter properties beyond the core contract (`provider`, `interviewer`, `status`, …) are stored here as strings. Queryable for occasional filtering, but not first-class indexed columns — qkb never needs a schema change when a new domain appears.

```sql
CREATE TABLE metadata (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    value       TEXT NOT NULL,
    PRIMARY KEY (document_id, key)
);
```

### `context_descriptions` (QMD-inspired, see §8.8)

```sql
CREATE TABLE context_descriptions (
    context     TEXT PRIMARY KEY,          -- normalized context label
    description TEXT NOT NULL              -- free text, user-authored
);
```

### `embedding_config`

```sql
CREATE TABLE embedding_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- Stores: model_name, embedding_dim, provider_type
-- Checked at ingestion time — if model changes, forces full re-embed
```

### `file_sync_state`

What the last read of each note gave, so that a later pass can skip the file from its stat alone (§7.1).

```sql
CREATE TABLE file_sync_state (
    vault_name    TEXT NOT NULL,
    file_path     TEXT NOT NULL,
    signature     TEXT NOT NULL,           -- device, inode, size, mtime and ctime (ns)
    settings      TEXT NOT NULL,           -- hash of the qkb version and config it was parsed with
    document_id   TEXT,                    -- NULL: the note has no id
    content_hash  TEXT,
    metadata_hash TEXT,
    body_line     INTEGER,
    seen_at       INTEGER NOT NULL,        -- ms; first time this signature was seen
    read_at       INTEGER NOT NULL,        -- ms; last time the note was read
    PRIMARY KEY (vault_name, file_path)
) WITHOUT ROWID;
```

### Indexes

```sql
CREATE INDEX idx_documents_context ON documents(context);
CREATE INDEX idx_documents_source ON documents(source);
CREATE INDEX idx_documents_type ON documents(type);
CREATE INDEX idx_documents_effective_date ON documents(effective_date);
CREATE INDEX idx_chunks_document_id ON chunks(document_id);
CREATE INDEX idx_metadata_key ON metadata(key, value);
```

---

## 7. Subsystem 1: Ingestion Pipeline

### 7.1 Vault Walker

Walks the Obsidian vault, parses frontmatter from every `.md` file, identifies indexable files (those with `context` or `source`), and diffs against the database using content hashing.

```python
for md_file in walk_vault(vault_path):
    fm = parse_frontmatter(md_file)

    if not fm.get("context") and not fm.get("source"):
        if exists_in_db(fm["id"]):
            delete_document(fm["id"])  # de-index: opt-out (cascades to chunks/tags/metadata; FTS row deleted explicitly)
        continue

    body = extract_markdown_body(md_file)
    content_hash = sha256(body)

    if exists_in_db(fm["id"]):
        stored = get_document(fm["id"])
        if stored.content_hash == content_hash:
            update_metadata_if_changed(fm, md_file)  # path, type, context, tags, extra metadata + FTS metadata columns
            continue
        else:
            delete_derived_rows(fm["id"])  # chunks, vectors, FTS row — content changed, re-ingest
                                           # (plain `qkb ingest` keeps the vectors of chunks whose embedded text is unchanged; `--full` keeps none)

    chunks = chunk_text(body)
    embeddings = embedding_provider.embed(chunks)
    store_document(fm, md_file, content_hash)        # documents row
    store_fts_row(fm, md_file, body)                 # documents_fts: title, tags, context, body, type
    store_chunks(fm["id"], chunks, embeddings)       # chunks + chunks_vec
    store_tags(fm["id"], fm.get("tags", []))         # junction table
    store_extra_metadata(fm["id"], fm)               # non-core frontmatter → metadata KV
```

Before any of that, a file whose stat is unchanged is skipped without being opened (`src/ingest/file-state.ts`, table `file_sync_state`). Each read stores the file's device, inode, size, mtime and ctime with the parse result (id, content hash, metadata hash, body line). A row is used only while the index still holds exactly that result, the qkb version and parse settings are the same, the note was read again at least 3 seconds after that stat first appeared, the note has not had its hourly turn since that read, and the device is known to keep ctimes. In every other case the note is read. The turn comes at a minute derived from the note's path, so at the default interval each watch pass reads about a twelfth of the notes again, and an edit that no stat shows is indexed in the first pass after at most an hour. Runs more than an hour apart (`qkb ingest` by hand) read every note. The table is a cache: older qkb versions ignore it, and what they change in the index no longer matches it.

Every mutation for one document happens in a single transaction — a crash mid-ingest never leaves a document half-indexed.

### 7.2 Smart Chunker (QMD-Inspired)

Splits markdown into chunks of approximately 500 tokens with 15% overlap, using a break-point scoring system that respects markdown structure.

**Break-point scores** — each potential cut point in the document is scored by structural importance:

| Pattern | Score | Rationale |
|---------|-------|-----------|
| `# Heading` | 100 | Major section boundary |
| `## Heading` | 90 | Subsection |
| `### Heading` | 80 | Sub-subsection |
| `#### Heading` | 70 | Minor heading |
| `##### / ######` | 60 / 50 | Deep headings |
| ` ``` ` (code fence boundary) | 80 | Code block start/end |
| `---` / `***` (horizontal rule) | 60 | Thematic break |
| `[timestamp] Speaker` pattern | 30 | Transcript speaker turn (custom) |
| Blank line (paragraph boundary) | 20 | Natural paragraph break |
| `- item` / `1. item` | 5 | List item boundary |
| Line break | 1 | Minimal break |

**Algorithm:**

1. Scan document for all potential break points, score each one.
2. Accumulate text toward the target token count (500).
3. When approaching the target, scan a window of ~100 tokens before the cutoff.
4. Score each break point in the window: `finalScore = baseScore × (1 - (distance/window)² × 0.7)` — the squared decay means closer breaks are preferred when scores are similar, but a heading 100 tokens back still beats a line break at the exact cutoff.
5. Cut at the highest-scoring break point.
6. Start the next chunk with overlap from the tail of the previous chunk.

**Code fence protection**: Break points inside code blocks are ignored — code stays together. If a code block exceeds the chunk size, it's kept whole when possible.

**Transcript awareness**: The `[00:00:00] Speaker` pattern scores 30 — higher than a bare line break (1) but lower than a paragraph boundary (20). This means the chunker prefers to cut between speaker turns when available, but won't force a cut at every speaker change.

**Chunk sizing rationale**: 500 tokens is a middle ground between QMD's 900 (optimized for LLM context windows) and the commonly recommended 400. qkb's rich metadata (`context`, `source`, `type`) provides contextual scaffolding that QMD needs larger chunks for, so slightly smaller chunks with better precision work well here. This is configurable and should be tuned empirically.

### 7.3 Embedding Provider Abstraction

The embedding layer supports multiple backends. The choice of provider and model is a configuration decision, not a code change.

```ts
// src/embed/types.ts
interface EmbeddingProvider {
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>; // signal: cancels a remote request
  embedQuery(query: string): Promise<number[]>;
  readonly dimension: number;
  readonly modelName: string;
  readonly batchSize?: number; // texts per request / inference call
  readonly concurrentQueries?: boolean; // embedQuery() may overlap other calls (remote servers)
  close?(): void;
}
```

The MCP server runs one provider call at a time. While `--watch` works through a backlog, a search's query goes ahead of waiting documents, which are embedded in slices of `batchSize` (`llama`: 1; `ollama`, `openai`: 32), so each query embedding waits for at most the slice in progress plus any queries before it (a search with query expansion embeds several). After 8 queries in a row, waiting documents get one slice, so constant searching slows the backlog but never stops it. Queries to `ollama` and `openai` do not queue: they go out at once, next to a document request in progress, so qkb itself never makes a search wait for a stalled or retried document batch. The embedding server still may: one that handles a single request at a time finishes its current batch first, and that wait counts against `query_timeout`.

| Provider (`embedding.provider`) | Class | Notes |
|---|---|---|
| `llama` (default) | `LlamaProvider` | In-process GGUF via node-llama-cpp, Metal-accelerated on Apple Silicon. No resident service; the GGUF (default `embeddinggemma-300M-Q8_0` from `ggml-org`, the model QMD uses) is downloaded to `~/.cache/qkb/models/` on first use. Model load is deferred to the first embed call. On CPU, all local models share one thread budget: every CPU qkb may use (pinning counts, and a container CPU limit on Node 22.12+), or one core of the machine left free while other programs are busy. A rerank and an embed that overlap share it: the embed gets a thread at once, and a rerank candidate waits for a running embed rather than starting on the thread or two it left. The thread count does not change the vectors. |
| `ollama` | `OllamaProvider` | Ollama HTTP API (`/api/embed`); for a shared or GPU host. |
| `openai` | `OpenAIProvider` | Any OpenAI-compatible `/v1/embeddings` endpoint; key from `QKB_OPENAI_API_KEY` only. |
| `fake` | `FakeProvider` | Deterministic, offline; unit tests and CI. |

All providers apply the same per-model asymmetric prompt templates (`src/embed/templates.ts`), overridable with `doc_template` / `query_template`. `modelName` is recorded in `embedding_config`, so switching provider or model forces `qkb embed --full`.

`ollama` and `openai` share one HTTP call (`src/embed/http.ts`). `query_timeout` (120 s) and `doc_timeout` (300 s per batch of 32) limit the whole call, retries and pauses included, so retrying never extends the wait and a timeout is not retried. The defaults are long on purpose: a cold Ollama loads the model during the first query and abandons the load if the client hangs up, and a slow CPU needs minutes per batch. Dropped connections and HTTP 429, 502, 503 and 504 are retried with doubling pauses (`retries`, at most 2 for a query). `Retry-After` is obeyed up to 60 s for documents and 10 s for a query; a longer one fails at once and is reported. Stopping the watch loop or `qkb embed` (Ctrl-C) cancels a document request and its retries at once; finished batches stay stored.

**Model switching**: The `embedding_config` table tracks which model produced the current embeddings. If the configured model differs from what's stored, the ingestion pipeline requires a `--full` re-embed. This prevents mixing vectors from incompatible models.

**Default model**: `embeddinggemma` (300M params, 768 dimensions, 100+ languages including Spanish, local, zero API cost — and the same model QMD defaults to). It runs comfortably on CPU-only hardware (verified target: Ryzen 3900X), so the GPU-less server deployment works. Alternatives, one config line away: `nomic-embed-text` (~140M, faster, English-focused) and `qwen3-embedding:0.6b` (1024d, strongest multilingual quality, slower on CPU). Switching models forces a full re-embed via the `embedding_config` check — at personal-vault scale that costs minutes, so it's not a one-way door. The default `llama` provider runs it in-process via node-llama-cpp (a ~1s model load per CLI invocation, loaded once for the MCP server); `provider = "ollama"` with `model = "embeddinggemma"` uses the same model on an Ollama host, which is how the container image embeds.

---

## 8. Subsystem 2: Search Engine

### 8.1 Four Search Tiers

Inspired by QMD's `search` / `vsearch` / `query` split, but with an additional tier separating hybrid search from LLM-enhanced search. Tiers 1-3 work with just SQLite + the embedding provider (for embedding queries). Tier 4 adds a local LLM. Nothing is forced.

| Tier | CLI Command | What It Does | Latency | Requires LLM? |
|------|-------------|-------------|---------|---------------|
| 1 | `qkb search` | BM25 document search (FTS5, weighted columns) | ~ms | No |
| 2 | `qkb vsearch` | Vector semantic search over chunks | ~100s of ms | No (just embedding) |
| 3 | `qkb query` | Hybrid: BM25 + vector + RRF fusion | ~100s of ms | No |
| 4 | `qkb query --rerank` / `--expand` | Hybrid + LLM re-ranking and/or query expansion | ~20-60s | Yes |

**Tier 1 — BM25 document search** (`search`): Fast exact-term matching via SQLite FTS5 against `documents_fts`, with column weights (title 5.0 > tags 3.0 > context 2.0 > body 1.0 > type 0.5). Returns ranked *documents* — best for when you know the specific words and want the right note to open. Matched-term snippets come from FTS5's `snippet()` on the body column, built only for the documents returned. Its cost grows with the square of the hits in a note, so for a body over 64 KB with more than 1,000 hits (counted from the index with `fts5vocab`) qkb picks the same window itself, by FTS5's rules.

**Tier 2 — Vector semantic search** (`vsearch`): Embeds the query via the configured provider, finds nearest neighbors in `chunks_vec` by cosine similarity. Returns matching *chunks*, deduplicated to documents (each document keeps its best-scoring chunk; the chunk text is shown as the matching passage). Best for conceptual queries where you don't know the exact terminology.

**Tier 3 — Hybrid with RRF** (`query`): Runs both searches in parallel and merges at the *document* level: BM25 already returns documents; the vector chunk list is deduplicated to documents (best chunk per document, preserving rank order) before fusion. RRF then merges the two document-level ranked lists. This is the default for most queries. Matching passages from the vector path are attached to results when available; BM25-only hits use FTS5 snippets.

**Tier 4 — Hybrid + LLM stages** (`query --rerank` and/or `--expand`): Adds query expansion (LLM generates alternative phrasings) and/or position-aware re-ranking; the two are independent. Best quality, significant latency. Optional and off by default: `--rerank` / `--expand` per query, or `rerank.enabled: true` / `expansion.enabled: true`. Both run in-process through node-llama-cpp with QMD's GGUFs (Qwen3-Reranker-0.6B; QMD's fine-tuned 1.7B expansion model), downloaded on first use. Either stage failing logs a warning and returns plain hybrid results (ADR-020).

### 8.2 Reciprocal Rank Fusion (RRF)

RRF merges two ranked lists by ignoring raw scores (which aren't comparable across backends — BM25's lower-is-better vs cosine similarity) and using only rank positions. Both lists are document-level at fusion time (see Tier 3 above).

Formula: for each result, `rrf_score = Σ(1 / (k + rank))` across all lists where it appears.

```python
def rrf_merge(result_lists: list[list], k: int = 60, weights: list[float] = None) -> list:
    """Merge multiple ranked lists using RRF.

    Args:
        result_lists: List of ranked result lists, each containing (document_id, score) tuples.
        k: RRF constant (default 60). Higher values compress rank differences.
        weights: Optional per-list weight multipliers (e.g., [2.0, 1.0, 1.0] to
                 double-weight the original query's results).
    """
    if weights is None:
        weights = [1.0] * len(result_lists)

    scores = defaultdict(float)

    for weight, results in zip(weights, result_lists):
        for rank, (document_id, _) in enumerate(results):
            scores[document_id] += weight * (1.0 / (k + rank + 1))

    return sorted(scores.items(), key=lambda x: x[1], reverse=True)
```

### 8.3 Query Expansion (Tier 4 only)

Before search, an LLM generates 1-2 alternative phrasings of the query. All queries run through both BM25 and vector search in parallel, producing multiple ranked lists that feed into RRF. The original query gets 2× weight so it dominates the fusion.

Example: "what did we decide about the migration timeline?" →
- Original (2× weight): "what did we decide about the migration timeline?"
- Expansion 1: "database migration schedule decision cutover"
- Expansion 2: "project plan timeline commitment meeting"

### 8.4 Position-Aware Re-Rank Blending (Tier 4 only)

After RRF fusion and LLM re-ranking, two signals exist per result: the RRF score (retrieval quality) and the re-ranker score (LLM relevance judgment). The blend ratio depends on RRF rank position:

| RRF Rank | Retrieval Weight | Re-ranker Weight | Rationale |
|----------|-----------------|------------------|-----------|
| 1-3 | 75% | 25% | Top results are high-confidence — don't let re-ranker override |
| 4-10 | 60% | 40% | Moderate confidence — trust both signals |
| 11+ | 40% | 60% | Low retrieval confidence — lean on re-ranker |

This prevents the LLM re-ranker from accidentally burying an exact keyword match that RRF ranked #1. Borrowed directly from QMD's architecture.

### 8.5 Metadata Filtering

Filters are applied as SQL WHERE clauses BEFORE search, narrowing the candidate set. This is the core advantage over QMD — filters operate on frontmatter-derived metadata. For the BM25 path, the FTS5 match is joined against `documents` (via `doc_id`) with the filter clause; for the vector path, the candidate chunk set is restricted to documents passing the filter.

```python
def build_filter_clause(
    context=None, source=None, doc_type=None,
    tags=None, date_from=None, date_to=None
) -> tuple[str, list]:
    conditions, params = [], []

    if context:
        conditions.append("d.context = ?"); params.append(context)
    if source:
        conditions.append("d.source = ?"); params.append(source)
    if doc_type:
        conditions.append("d.type = ?"); params.append(doc_type)
    if date_from:
        conditions.append("d.effective_date >= ?"); params.append(date_from)
    if date_to:
        conditions.append("d.effective_date <= ?"); params.append(date_to)
    if tags:
        placeholders = ",".join("?" * len(tags))
        conditions.append(f"""d.id IN (
            SELECT document_id FROM tags WHERE tag IN ({placeholders})
            GROUP BY document_id HAVING COUNT(DISTINCT tag) = ?
        )""")
        params.extend(tags); params.append(len(tags))

    return (" AND ".join(conditions) if conditions else "1=1"), params
```

Tag filtering uses the junction table (exact match, AND semantics); tag *ranking* influence comes from the FTS5 `tags` column (ADR-008).

### 8.6 Source Grouping & Sibling Surfacing

After scoring, results are grouped by `source` so sibling documents appear together. This is something QMD cannot do — because qkb has the `source` slug, it automatically surfaces related documents without the consumer needing a second search.

When a search hit comes from a document with a `source`, the response also includes metadata about sibling documents sharing that source (even if those siblings didn't match the query):

```json
{
  "results": [
    {
      "document_id": "31d5dce7-...",
      "title": "2026-03-15 Project Kickoff Transcript",
      "type": "transcript",
      "context": "acme-corp-pm-role",
      "source": "2026-03-15-project-kickoff",
      "effective_date": "2026-03-15",
      "score": 0.87,
      "file_path": "02-Areas/Work/2026-03-15 Project Kickoff Transcript.md",
      "obsidian_uri": "obsidian://open?vault=Notes&file=02-Areas%2FWork%2F2026-03-15%20Project%20Kickoff%20Transcript",
      "chunks": [
        { "text": "...", "score": 0.87, "chunk_source": "body" }
      ],
      "siblings": [
        {
          "document_id": "a2b3c4d5-...",
          "title": "2026-03-15 Project Kickoff Notes",
          "type": "ai-notes",
          "file_path": "02-Areas/Work/2026-03-15 Project Kickoff Notes.md",
          "obsidian_uri": "obsidian://open?vault=Notes&file=02-Areas%2FWork%2F2026-03-15%20Project%20Kickoff%20Notes"
        }
      ]
    }
  ]
}
```

### 8.7 Context Descriptions (QMD-Inspired)

QMD's "don't sleep on it" feature, adapted: free-text descriptions attached to context labels, **returned alongside results** so a consuming LLM can choose documents intelligently. Like QMD, descriptions play no role in embeddings, ranking, or filtering — they're pure result enrichment, attached at format time.

```bash
qkb context describe family-health "Health tracking for the kids: appointments, transcripts, care notes"
qkb contexts                        # list all context values, counts, and descriptions
```

Every search result and document retrieval whose document has a described context includes a `context_description` field. The MCP server also prepends it to raw document text (`<!-- Context: ... -->`) the way QMD does, and the MCP `status` tool returns the full context list — giving agents immediate orientation about what's searchable without a tool call.

### 8.8 Document Retrieval — Three Formats

Every document can be retrieved by UUID. The response includes three access formats for different consumers:

| Format | Purpose | Consumer |
|--------|---------|----------|
| `file_path` | Relative path from vault root | LLM agents with filesystem access |
| `obsidian_uri` | `obsidian://open?vault=Notes&file=<path>` | Human-facing UIs — click to open in Obsidian |
| `raw_text` | Full markdown body | LLM agents without filesystem access, MCP consumers |

The Obsidian URI is constructed at query time from the vault name and current file path: `obsidian://open?vault=<vault_name>&file=<path_without_extension>` (ADR-002 — standard URIs, no plugin dependency). Since it's path-based, it won't survive file moves — but that's fine. The UUID is the stable identifier in the database, and the path gets updated on every ingestion run. If a URI goes stale between ingestions, the UUID can always locate the document.

```bash
qkb get <UUID>               # metadata + file path + obsidian URI
qkb get <UUID> --raw         # include full markdown body
qkb get <UUID> --open        # open in Obsidian via URI
```

---

## 9. Interfaces

qkb exposes two interfaces, the CLI and the MCP server (over stdio or Streamable HTTP). Both call the same search and retrieval logic (`src/search/service.ts`).

### 9.1 CLI (commander)

```
# Ingestion (two-phase, ADR-014)
qkb ingest [--full] [-v]     # structural index: documents, chunks, FTS (no model)
qkb embed [--full]           # vectors for chunks that lack them (resumable)
qkb watch [--interval S]     # re-run ingest + embed on changes + a timer

# Search (four tiers)
qkb search "query"              [filters] [--limit N]
qkb vsearch "query"             [filters] [--limit N]
qkb query "query"               [filters] [--limit N]
qkb query "query" --rerank      [--expand]  [filters] [--limit N]

# Filters (apply to any search command)
--type TYPE    --tags T1,T2    --date-from YYYY-MM-DD    --date-to YYYY-MM-DD
--vault NAME   (repeatable)    --all-vaults (include vaults with include_by_default = false)
--field key=value (repeatable, AND)
--context / --source           (deprecated shorthands for --field)

# Output formats
--json          # structured JSON
--files         # document_id,score,file_path,vault (for piping)

# Retrieval
qkb get <UUID>               # metadata + paths + obsidian URI
qkb get <UUID> --raw         # include full markdown body
qkb get <UUID> --open        # open in Obsidian

# Declared fields (replaces `qkb contexts` / `qkb context describe`, ADR-016/017)
qkb fields [--json]          # declared fields, descriptions, top values

# Status
qkb status [--json]          # index health, counts, pending vectors, last ingestion
```

### 9.2 MCP Server

Exposes search and retrieval as MCP tools for LLM agents, over two transports: stdio (the client spawns qkb as a subprocess) and Streamable HTTP (one long-lived process, one model load, any number of clients). Both serve the same tools (`src/server/mcp.ts`); `--watch` on either re-indexes on file changes and on a timer while serving.

```yaml
# Bare verbs: clients namespace tools by server (mcp__qkb__search), ADR-022.
tools:
  - search:
      description: "Hybrid BM25 + vector search; lists configured vaults (and which are left out by default) and declared fields"
      params:
        query: string (required)
        type: string (optional)
        tags: list[string] (optional)
        date_from: string (optional)
        date_to: string (optional)
        vaults: list[string] (optional; must name configured vaults)
        all_vaults: bool (optional; include vaults with include_by_default = false)
        fields: map[string, string] (optional, AND)
        limit: int (optional, default 10)
        rerank: bool (optional, default from rerank.enabled)
        expand: bool (optional, default from expansion.enabled)
        context / source: string (optional, deprecated shorthands for fields)

  - get:
      description: "Retrieve a document by UUID, with every stored property and all related notes"
      params:
        document_id: string (required — full or prefix)
        include_raw: bool (optional, default false)
        include_related: bool (optional, default true)

  - status:
      description: "Index health: counts, per-vault counts and include_by_default, declared fields and their common values"
```

```bash
qkb mcp                                 # stdio (subprocess per client)
qkb mcp --http                          # Streamable HTTP at http://127.0.0.1:8181/mcp
qkb mcp --http --port 9000 --watch      # custom port, re-index on changes + every watch.interval
qkb mcp --http --host 0.0.0.0           # all interfaces (containers, LAN)
```

### 9.3 HTTP Transport

`qkb mcp --http` (`src/server/http.ts`) is the only HTTP surface; there is no separate REST API. It is stateless: every `POST /mcp` gets a fresh MCP server over one shared context (connection, models), with no streaming. Tool calls run concurrently; calls to the same model run one at a time, as do model loads, at most three reranking searches are in progress at once, and `/health` waits for none of them. A search that was waiting for a model when a full rebuild started is refused like one that starts during it. The SDK's `createMcpHandler` serves protocol revision 2026-07-28 (no handshake, no session; plain JSON responses) and falls back to stateless serving for clients on a 2025 revision, answered as a single-message `text/event-stream` (ADR-024); stdio goes through `serveStdio`, which picks the revision from the client's opening message. `GET /health` serves container probes. `POST /embed` returns one query's vector to a CLI search or stdio MCP session that has `embedding.server_url` set (`src/embed/server.ts`), so it need not load the model (after one failure the caller uses its own model until it exits; the HTTP server itself never asks); the caller sends its qkb version and embedding settings, and gets no vector if they differ. It binds to loopback by default (`mcp.host`/`mcp.port`, `QKB_MCP_HOST`/`QKB_MCP_PORT`). Requests carrying a browser `Origin` are refused unless it is loopback or listed in `mcp.allowed_origins` / `QKB_ALLOWED_ORIGINS` (DNS-rebinding guard). There is no authentication; on a shared network put it behind a firewall or an authenticating reverse proxy.

```
POST /mcp       # MCP JSON-RPC (Streamable HTTP, stateless)
GET  /health    # liveness probe
POST /embed     # one query's vector, for the CLI and stdio MCP (`embedding.server_url`)
```

One second after it starts, it loads the embedding model in the background so the first search doesn't wait for it; this only happens for the `llama` provider, when the model file is already downloaded and the index has been embedded. A stdio server loads the model on its first search instead, because a client may spawn one per session and never search.

---

## 10. Project Structure

```
qkb/
├── package.json                # npm package @miguelarios/qkb, bin `qkb` -> dist/cli.js
├── tsconfig.json / tsconfig.build.json / biome.json / vitest.config.ts
├── Dockerfile                  # HTTP MCP service image (`qkb mcp --http --watch`)
├── docker/entrypoint.sh        # image entrypoint: PUID/PGID, starter config
├── docker/obsidian-sync.mjs    # optional Obsidian Sync sidecar (`obsidian-sync` command)
├── docker-compose.example.yml
├── Formula/qkb.rb              # Homebrew formula wrapping the npm tarball
├── CHANGELOG.md / README.md / CLAUDE.md / LICENSE
├── .github/
│   └── workflows/
│       ├── ci.yml              # tests + biome + tsc + build (Node 20/22), docker build + smoke run
│       ├── release.yml         # release on merge: npm trusted publishing, image, tag, GitHub Release
│       ├── docker-publish.yml  # multi-arch image to ghcr.io (called by release.yml, or by hand for :edge)
│       ├── gitleaks.yml        # secret scan
│       └── claude-code-review.yml
├── docs/
│   ├── PRD.md
│   ├── DESIGN.md               # this document
│   ├── GUIDE.md                # how qkb reads your notes
│   ├── adr/                    # decision log
│   └── plans/                  # implementation plans (historical)
├── scripts/
│   └── golden-queries.ts       # PRD acceptance benchmark (+ .example.yaml schema)
├── src/
│   ├── cli.ts                  # entry point: assembles the commander program
│   ├── config.ts               # layered config: defaults, YAML file, env, flags
│   ├── types.ts                # shared types: ParsedNote, results, etc.
│   ├── threadpool.ts           # libuv pool size, reads in flight
│   │
│   ├── cli/                    # one module per command group
│   │   ├── ingest.ts           # `ingest` (structural) + `embed` (vectors)
│   │   ├── search.ts           # `search` / `vsearch` / `query`
│   │   ├── get.ts              # `get`
│   │   ├── fields.ts           # `fields` (+ hidden `contexts`/`context` pointers)
│   │   ├── status.ts           # `status`
│   │   ├── mcp.ts              # `mcp` (stdio / --http) + `watch`
│   │   ├── progress.ts         # TTY progress bars
│   │   └── shared.ts           # filter flags, output formats, error exits
│   │
│   ├── db/
│   │   ├── schema.ts           # SQLite connection + DDL, schema version
│   │   └── storage.ts          # write operations, one transaction each
│   │
│   ├── ingest/                 # Subsystem 1
│   │   ├── parser.ts           # frontmatter -> ParsedNote (lenient dates, aliases, fields)
│   │   ├── chunker.ts          # break-point-scored chunking
│   │   ├── file-state.ts       # which notes to skip because their stat is unchanged
│   │   ├── vault-files.ts      # vault walk, reading notes ahead on a slow disk
│   │   ├── pipeline.ts         # walk, diff, chunk, store, embed (multi-vault)
│   │   ├── changes.ts          # filesystem events that bring the next re-index forward
│   │   └── watch.ts            # timed re-index for long-running processes
│   │
│   ├── search/                 # Subsystem 2
│   │   ├── bm25.ts             # FTS5 document search (weighted columns)
│   │   ├── vector.ts           # sqlite-vec chunk search + document dedup
│   │   ├── hybrid.ts           # RRF fusion + tier orchestration
│   │   ├── filters.ts          # metadata / field / vault filter builder
│   │   ├── hydrate.ts          # result JSON contract + related notes
│   │   ├── retrieval.ts        # document get by UUID (3 formats)
│   │   ├── service.ts          # shared orchestration for CLI and MCP
│   │   └── errors.ts           # user-facing validation errors
│   │
│   ├── llm/                    # optional tier-4 stages (ADR-020)
│   │   ├── rerank.ts           # reranker + position-aware blending
│   │   └── expand.ts           # query expansion
│   │
│   ├── embed/                  # embedding provider abstraction
│   │   ├── types.ts            # EmbeddingProvider interface
│   │   ├── provider.ts         # getProvider dispatch
│   │   ├── llama.ts            # node-llama-cpp in-process GGUF (default)
│   │   ├── models.ts           # GGUF download + cache
│   │   ├── ollama.ts           # Ollama HTTP provider
│   │   ├── openai.ts           # OpenAI-compatible remote provider
│   │   ├── templates.ts        # per-model prompt templates
│   │   └── fake.ts             # deterministic test provider
│   │
│   └── server/                 # interface layer
│       ├── mcp.ts              # MCP tool server (stdio + shared context)
│       └── http.ts             # Streamable HTTP transport + /health
│
└── test/                       # vitest; *.test.ts per module, plus cli/, embed/, helpers/
    └── integration/            # real-model tests, `npm run test:integration` only
```

Fixtures and tests use synthetic notes only (no real personal data).

---

## 11. Configuration

Layered resolution, later wins: built-in defaults → config file (`~/.config/qkb/config.yaml`, overridable via `QKB_CONFIG`) → environment variables (`QKB_*`, for a subset of keys; the README lists them) → CLI flags. Everything below is a default; the README's configuration reference is the full list. The file is YAML (ADR-023); if the config `.yaml` path doesn't exist but a `.toml` file of the same name sits beside it, that file is read with a deprecation warning, so an existing `config.toml` keeps working until TOML support is removed.

```yaml
# ~/.config/qkb/config.yaml — all values shown are the defaults

vault:                                # shorthand for a one-entry vaults list (ADR-015)
  path: ~/Notes
  name: Notes                         # for Obsidian URI construction

# Several vaults, one index: replace vault with
# vaults:
#   - name: Notes
#     path: ~/Notes
#   - name: Wiki
#     path: ~/Wiki
#     include_by_default: false       # optional (default true): searched only when named or with --all-vaults

database:
  path: ~/.local/share/qkb/qkb.db

embedding:
  provider: llama                     # llama | ollama | openai | fake
  model: embeddinggemma-300M-Q8_0     # for ollama: e.g. embeddinggemma
  dimension: 768
  ollama_host: http://localhost:11434
  # ollama_keep_alive: 24h            # optional; unset = the Ollama server's own setting
  local_gguf_repo: ggml-org/embeddinggemma-300M-GGUF
  local_gguf_file: embeddinggemma-300M-Q8_0.gguf
  model_cache_dir: ~/.cache/qkb/models
  openai_base_url: ""                 # empty = unset; API key from env only (QKB_OPENAI_API_KEY), never in the file
  server_url: ""                      # empty = unset; running `qkb mcp --http` whose loaded model CLI and stdio MCP searches borrow
  query_timeout: 120                  # ollama/openai: seconds, retries included (max 300)
  doc_timeout: 300                    # ollama/openai: seconds per batch of 32, retries included (max 300)
  retries: 4                          # ollama/openai: dropped connection or HTTP 429/502/503/504
  # doc_template / query_template: optional "{t}" prompt templates

chunking:
  target_tokens: 500
  overlap_percent: 15                 # 15% of target = 75 tokens

search:
  default_limit: 10
  rrf_k: 60
  vec_candidates: 30
  fts_candidates: 30
  fts_weights:                        # per FTS column, 0 = ignore (ADR-018, ADR-021)
    title: 5.0
    aliases: 5.0
    headings: 3.0
    tags: 3.0
    sibling_fields: 3.0
    fields: 2.0
    body: 1.0
    type: 0.5

frontmatter:                          # user-remappable (see §4); list = aliases, first present wins
  id:       [id]
  type:     [type]
  title:    [title]                   # falls back to the file name
  aliases:  [aliases, alias]
  date:     [date]
  created:  [created, date created]
  modified: [modified, updated, date modified]
  tags:     [tags, tag]
  fields:                             # declared extra properties (ADR-016/021); none by default
    # project: Project this note belongs to
    # source: { description: Recording a note came from, siblings: true }

mcp:                                  # HTTP transport only (`qkb mcp --http`)
  host: 127.0.0.1
  port: 8181
  allowed_origins: []                 # browser origins besides loopback; ["*"] disables the check

watch:
  interval: 300                       # seconds between re-index runs (`--watch`, `qkb watch`)
  events: true                        # also re-index soon after files change; false = timer only

rerank:                               # tier 4, optional (ADR-020)
  enabled: false
  provider: llama                     # llama | fake
  gguf_repo: ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF
  gguf_file: qwen3-reranker-0.6b-q8_0.gguf
  candidates: 30

expansion:                            # tier 4, optional (ADR-020)
  enabled: false
  provider: llama                     # llama | fake
  gguf_repo: tobil/qmd-query-expansion-1.7B-gguf
  gguf_file: qmd-query-expansion-1.7B-q4_k_m.gguf
  max_variants: 4
```

---

## 12. Packaging, CI/CD & Distribution

### Packaging

- **npm package `@miguelarios/qkb`** (scoped; `qkb` on npm is unrelated), **bin `qkb`** → `dist/cli.js`. ESM, `engines.node >= 20`; `tsc -p tsconfig.build.json` builds `dist/`, which is all that ships (plus README).
- Version single-sourced in `package.json`; `CHANGELOG.md` has a `## X.Y.Z (YYYY-MM-DD)` section per release.
- Install paths: `npm install -g @miguelarios/qkb`, `npx @miguelarios/qkb`, Homebrew (`Formula/qkb.rb`, `depends_on "node"`, installs the published npm tarball), or the container image `ghcr.io/miguelarios/qkb` built from `Dockerfile` (§13).
- The original Python package (`qkb-search` on PyPI, last `v0.3.0`) is superseded and gets no further releases.

### CI workflow (`.github/workflows/ci.yml`)

On every push to `main` and every pull request:

- **vitest** (`npm test`), **biome** (lint + format), **tsc --noEmit** (types), `npm run build`, on Node {20, 22}
- `docker build` of the service image, then a run of it that must seed a config and index a one-note vault (nothing pushed)

Unit tests never require a model or network: they use the `fake` provider. Tests that need a real model live in `test/integration/` and run only with `npm run test:integration`. This keeps CI fast and forces the provider abstraction to stay honest. `gitleaks.yml` scans for secrets.

### Release workflow (`.github/workflows/release.yml`)

Release on merge. A release is a PR titled `chore(release): X.Y.Z` that bumps `package.json` / `package-lock.json` and adds the CHANGELOG section. On every push to `main` the workflow checks whether `package.json`'s version has a `vX.Y.Z` tag; if not it:

1. Checks that `CHANGELOG.md` has a section for the version, and fails before publishing anything if not.
2. Runs the checks and builds (`npm ci`, test, tsc, biome, build), publishes to npm via **trusted publishing** (OIDC) with provenance — no npm token is stored in the repo — and waits until npm serves the version.
3. Builds the container image from the same commit for `linux/amd64` and `linux/arm64` and pushes `ghcr.io/miguelarios/qkb:X.Y.Z`, `:X.Y` and `:latest` (`docker-publish.yml`, authenticated with the workflow's own token).
4. Creates the `vX.Y.Z` tag and a GitHub Release whose notes are the CHANGELOG section, with the npm tarball attached.

The tag comes last, so it always means the version shipped; nobody pushes one by hand. A release that failed partway is finished by running the workflow by hand on `main`: whatever is already published is skipped. That only finishes the version `main` has now; once a newer one has merged, use "Re-run failed jobs" on the original run. A prerelease (`X.Y.Z-rc.1`) is published under npm's `next` tag and gets only its exact image tag; `:X.Y` and `:latest` never move to a prerelease or an older version. After a release, `Formula/qkb.rb` is bumped to the new tarball and checksum.

### Public repo hygiene

The repo is public. All docs, examples, tests, and fixtures use synthetic data only (RFC 2606 domains, reserved IPs, fiction-range phone numbers, synthetic names/contexts). Real vault content only ever exists in the local runtime database, which is never committed. `.gitignore` covers `*.db`, local config, and build output; the repo owner's global gitleaks pre-commit hook provides a second line of defense.

---

## 13. Deployment

qkb runs in multiple environments with the same codebase.

### Local (macOS)

```bash
npm install -g @miguelarios/qkb      # or the Homebrew formula
qkb ingest && qkb embed
qkb query "traefik certificate renewal"
qkb mcp  # stdio for Claude Code / Claude Desktop
```

### Docker (home server / NAS, or a Mac)

The image (`ghcr.io/miguelarios/qkb`, amd64 + arm64) runs `qkb mcp --http --watch`: Streamable HTTP MCP on port 8181 plus a timed re-index, with a `/health` healthcheck. `docker-compose.example.yml` is the reference setup (ADR-025):

```yaml
services:
  qkb:
    image: ghcr.io/miguelarios/qkb:latest
    restart: unless-stopped
    ports:
      - "8181:8181"                  # http://<host>:8181/mcp
    environment:
      PUID: "1000"                   # the user qkb runs as
      PGID: "1000"
    volumes:
      - ./config:/config             # config.yaml (a starter is written on first start)
      - qkb-data:/data               # index + model cache
      - /path/to/Notes:/vaults/Notes:ro
```

- **Entrypoint** (`docker/entrypoint.sh`, installed as `qkb` on `PATH`): started as root, it makes `/config` and `/data` owned by `PUID:PGID` and re-executes itself as that user with `setpriv`; with `user:` set it skips that. Then, when starting the server with no config file and no `QKB_VAULT_PATH`, it runs `qkb init`, which writes a starter `/config/config.yaml` listing each folder under `/vaults` (or the single vault at `/vault`). A failure to write it is logged and the server starts on defaults. Because the entrypoint is `qkb`, `docker exec <container> qkb ingest` runs as the same user.
- **Models**: `provider: llama` runs in the container on the CPU (CUDA builds are dropped, no Vulkan drivers). For a GPU the container embeds through Ollama: on the host (`host.docker.internal`; the only way to reach the Apple GPU, since Docker Desktop's VM has no Metal), as the compose file's `ollama` profile service with an NVIDIA GPU, or on another machine. Reranking and query expansion are in-process only, so CPU in a container.

- **Obsidian Sync** (optional, ADR-026): the same image started with the command `obsidian-sync` runs `docker/obsidian-sync.mjs`, which installs Obsidian's `obsidian-headless` client from npm into its `/data` volume and runs `ob sync --continuous` for each vault set up with `ob sync-setup`. It writes `./vaults`; qkb mounts that folder read-only and indexes changes on its normal watch pass. The two services share nothing but the folder.

No cron job is needed: the server re-indexes every `watch.interval` seconds (default 300), and sooner when the filesystem reports changes (`watch.events`; such a pass adds, updates and moves notes but leaves deletions to the timer, because a sync may write a deleted file again; the timer is the baseline because network and Docker Desktop bind mounts often report none). A one-off `docker exec qkb qkb ingest` also works while it serves (the database runs in WAL mode).

---

## 14. Phased Implementation

### Phase 1: Core (MVP) — shipped

Both subsystems with tiers 1-3, CLI, MCP stdio server, packaging, and CI/CD. Built first in Python (`qkb-search` 0.1–0.3 on PyPI), then rewritten in TypeScript and published to npm as `@miguelarios/qkb` 0.4.

- Layered configuration (YAML file + env + flags) with user-remappable frontmatter keys
- Frontmatter parser (lenient dates, alias keys, blank-value handling)
- Smart chunker (break-point scoring with transcript awareness)
- Embedding provider abstraction (`llama` default, `ollama`, `openai`, `fake`; embeddinggemma default)
- SQLite schema + storage with content-hash diffing; two-phase `ingest` / `embed` (ADR-014)
- BM25 document search (FTS5 weighted columns), vector search (sqlite-vec) with document dedup, document-level RRF fusion
- Metadata filtering (type, tags, date range) and document retrieval (file path, Obsidian URI, raw text)
- CLI (commander) and MCP server (stdio)

### Phase 2: Enhanced Search — shipped (0.5–0.6)

- MCP over Streamable HTTP (`qkb mcp --http`) alongside stdio, with `/health` (0.5); no separate REST API
- Watch mode (`qkb mcp --watch`, `qkb watch`) and WAL-mode SQLite for a long-running server (0.5)
- Multiple vaults in one index (`vaults`, `--vault`, ADR-015) (0.5)
- Declared extra frontmatter properties (`frontmatter.fields`, `--field`, ADR-016) (0.5)
- Container image (`Dockerfile`) and compose example (0.5), published to ghcr.io with a seeded config; Homebrew formula; release on merge to npm
- Every note with an `id` indexed; `context`/`source` become ordinary properties (ADR-017) (0.6)
- Title, aliases and headings as ranking signals (ADR-018); related notes from wikilinks, backlinks and declared sibling fields (ADR-019/021) (0.6)
- Optional local reranking with position-aware blending and optional query expansion, via node-llama-cpp (ADR-020) (0.6)

### Phase 3: Attachment Extraction (Future)

Extend the ingestion pipeline to resolve and extract content from attachments referenced in notes (`![[photo.png]]`, `![[scan.pdf]]`). The attachment is resolved relative to the vault, its content extracted, and stored as additional chunks linked to the parent document. Extracted content lives in the database only — the note stays clean.

The `chunk_source` column distinguishes body chunks from attachment chunks: `"body"` vs `"attachment:scan.pdf"`. Search results indicate when a match came from an attachment.

Extraction by file type:
- **Images** (PNG, JPEG): Vision model (LLaVA, Qwen-VL via Ollama) generates a text description; that text is chunked and embedded normally
- **PDFs**: Extract embedded text if available; fall back to OCR (Azure Document Intelligence or local alternative)
- **Videos**: Not in scope

### Phase 4: Additional Enhancements (Future)

- Web search UI served from the home server
- Domain-specific extensions (e.g., recipe-aware chunking for a dedicated context)
- Fine-tuned query expansion model (following QMD's approach)

---

## Appendix A: Glossary

| Term | Definition |
|------|-----------|
| **BM25** | Best Matching 25 — a keyword relevance scoring algorithm. Considers term frequency, inverse document frequency, and document length normalization. Implemented by SQLite FTS5. |
| **RRF** | Reciprocal Rank Fusion — merges multiple ranked lists using `score = Σ(1/(k+rank))`. Ignores raw scores, uses only rank positions. Standard `k=60`. |
| **FTS5** | SQLite's full-text search extension. Provides BM25 scoring out of the box. |
| **sqlite-vec** | SQLite extension for vector similarity search. Stores embeddings and performs nearest-neighbor lookups. |
| **Position-aware blending** | After RRF + re-ranking, the blend ratio between retrieval and re-ranker scores varies by rank position. High-ranked results trust retrieval more; low-ranked results trust the re-ranker more. |
| **Query expansion** | An LLM generates alternative phrasings of a query before search. All variants run through both search backends, with the original weighted higher in fusion. |
| **Sibling documents** | Documents sharing the same `source` slug — e.g., a transcript and its AI notes from the same recording. |
| **Effective date** | Resolved date for a document: `frontmatter["date"]` if present, otherwise `frontmatter["date created"]`. |
| **Smart chunking** | Break-point-scored text splitting that respects markdown structure (headings, paragraphs, code blocks, speaker turns). |
| **Trusted publishing** | npm's OIDC-based release mechanism — GitHub Actions authenticates directly to npm without a stored API token. |

## Appendix B: QMD Feature Comparison

| Feature | QMD | qkb |
|---------|-----|------------|
| **Language** | TypeScript (node-llama-cpp) | TypeScript (node-llama-cpp; also Ollama / OpenAI-compatible) |
| **Metadata model** | Collections (dirs) + user-added context descriptions | Frontmatter: type, context, source, date, tags |
| **Indexing trigger** | All files in a collection | Opt-in via `context` or `source` in frontmatter |
| **BM25 granularity** | Document-level, weighted columns | Document-level, weighted columns (ADR-005) |
| **Sibling documents** | Not supported | Automatic via shared `source` slug |
| **Date handling** | File modification date | `date` > `created` priority resolution |
| **Filtering** | By collection | By context, source, type, tags, date range |
| **Embedding** | embeddinggemma-300M (GGUF, in-process) | embeddinggemma-300M in-process by default; Ollama or OpenAI-compatible |
| **Search tiers** | 3 (search, vsearch, query) | 4 (search, vsearch, query, query --rerank) |
| **Re-ranking** | Always on for `query` | Optional: `--rerank` or `rerank.enabled` (Qwen3-Reranker-0.6B) |
| **Query expansion** | Fine-tuned 1.7B model | Optional: `--expand` or `expansion.enabled` (same QMD model) |
| **Document retrieval** | By path or 6-char docid | By frontmatter UUID → file path + Obsidian URI + raw text |
| **MCP server** | Yes (stdio + HTTP) | Yes (stdio + Streamable HTTP) |
| **Distribution** | npm | npm (`@miguelarios/qkb`), Homebrew formula, Docker image; release on merge |
| **Attachment extraction** | No | Planned (Phase 3) |
