# Changelog

Release PRs (`chore(release): X.Y.Z`) add a section here; the release
workflow uses it as the GitHub Release notes and refuses to publish without it.

## 0.9.0 (2026-11-11)

### Features

- The config file is now YAML: `~/.config/qkb/config.yaml` (or `config.yml`), the same syntax as note frontmatter. Sections and keys are unchanged, so converting is a syntax change only; see the README's configuration reference. String values that YAML would read as a number must be quoted (`name: "2024"`), and mistakes that used to load defaults silently, such as a misindented key or an empty list item, are now errors naming the setting (#63)

### Deprecations

- `config.toml` is deprecated. When no YAML config exists, a `config.toml` beside it (including a container's `/config/config.toml` mount) is still read, with a warning on stderr. TOML support will be removed in a future release (#63)

## 0.8.0 (2026-10-31)

### Breaking changes

- The MCP tools are renamed to bare verbs: `qkb` → `search`, `qkb_get` → `get`, `qkb_status` → `status`. In Claude Code they appear as `mcp__qkb__search`, `mcp__qkb__get` and `mcp__qkb__status`; update permission allowlists and prompts that name `mcp__qkb__qkb*`. Arguments and results are unchanged (#52)
- A vault name in `--vault` / MCP `vaults` must match a configured vault exactly. An unknown or wrong-case name is now an error listing the configured vaults, instead of an empty result (#53)

### Features

- `include_by_default = false` on a `[[vaults]]` entry keeps that vault indexed but out of searches that don't name it. Name it, or pass `--all-vaults` (MCP `all_vaults: true`), to search it; the MCP `search` description and `status` show which vaults are left out (#54)

## 0.7.1 (2026-10-27)

### Bug fixes

- The MCP server reports the installed qkb version to clients instead of `0.1.0` (#55)

## 0.7.0 (2026-10-17)

### Features

- Search results point at the matching line: every result carries `line` (`--json`, MCP), and the CLI prints `path:line` above each `obsidian://` link. The next `qkb ingest` fills line numbers in for an existing index; nothing re-embeds (#15)

### Bug fixes

- qkb runs under any Node ≥20, not only the one that installed it. When the SQLite addon doesn't fit the running Node, qkb fetches the matching prebuilt once into `~/.cache/qkb/native`; where none exists (e.g. Node 20) or offline, it says which Node versions are involved and how to fix it. `QKB_NATIVE_CACHE_DIR` and `QKB_NATIVE_DOWNLOAD=0` control this (#41, #42)

### Docs

- `docs/DESIGN.md` and `docs/PRD.md` describe the TypeScript implementation (#26)

## 0.6.0 (2026-09-24)

### Breaking changes

- The index format changed. The first 0.6 command resets an older index and says so; rebuild it with `qkb ingest && qkb embed`
- `[search.fts_weights]` is now a table keyed by field name (`title = 5.0`, …); the old array form is rejected with a message (#34)
- `context` and `source` are no longer built in. Declare them in `[frontmatter.fields]` to search and embed them; `--context`/`--source` still work as shorthands for `--field` (#35)
- `qkb contexts` is replaced by `qkb fields` (#35)
- Related notes sharing a `source` now require `source` to be declared with `siblings = true`

### Features

- Every note with an `id` is indexed; the date falls back to `created`, `modified`, then the file's modification time, and the title to the file name (#33)
- Title, aliases and headings are ranking signals of their own (#34)
- Related notes from wikilinks in both directions, plus sibling fields: any declared field marked `siblings = true` (e.g. `source`, `author`) relates notes sharing a value and ranks like tags (#36)
- Optional local reranking: `qkb query --rerank`, MCP `rerank`, `[rerank]` (#37)
- Optional query expansion: `qkb query --expand`, MCP `expand`, `[expansion]` (#38)
- `--field` filters on any stored frontmatter property; `qkb_status` returns each declared field's most common values
- New guide: `docs/GUIDE.md`, how qkb reads your notes

## 0.5.1 (2026-09-23)

### Bug fixes

- `qkb status` no longer reports a false model mismatch for the `llama` provider right after a full re-embed; it now compares the provider's own model identity, as `qkb embed` does (#29)
- The model-mismatch warning and the search-time "embedding dimension changed" error now point to `qkb embed --full`, the command that actually re-embeds (#29)

### Changes

- Releases publish when a `chore(release): X.Y.Z` PR merges; no hand-pushed tag needed
- Homebrew formula points at 0.5.0

## 0.5.0 (2026-09-23)

### Features

- MCP over Streamable HTTP (`qkb mcp --http`), alongside stdio (#21)
- Watch mode (`qkb mcp --watch`, `qkb watch`) and WAL-mode SQLite for a long-running server (#22)
- Multiple vaults (`[[vaults]]`, `--vault`) (#23)
- Declared extra frontmatter properties (`[frontmatter.fields]`, `--field`) (#24)
- Container image and compose example (#25)

### Changes

- The legacy Python implementation was removed from the repo (#20)
- A config file that exists but doesn't parse is now an error instead of silently falling back to defaults
