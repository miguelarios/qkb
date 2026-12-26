import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Database from "better-sqlite3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMBED_ABORT_MESSAGE,
  INGEST_ABORT_MESSAGE,
  reportAbortAndExit,
  summarizeSkips,
} from "../src/cli/ingest.js";
import { createProgram } from "../src/cli.js";
import { FakeProvider } from "../src/embed/fake.js";
import { raiseThreadPoolSize } from "../src/threadpool.js";
import { readVersion } from "../src/version.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const distCli = join(repoRoot, "dist", "cli.js");

const packageJson = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8")) as {
  version: string;
};

describe("qkb --version", () => {
  it("readVersion() returns the version from package.json", () => {
    expect(readVersion()).toBe(packageJson.version);
    expect(readVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("prints the package version to stdout when passed --version", () => {
    const program = createProgram();
    program.exitOverride();

    let output = "";
    program.configureOutput({
      writeOut: (str) => {
        output += str;
      },
    });

    let thrown: unknown;
    try {
      program.parse(["node", "qkb", "--version"]);
    } catch (err) {
      thrown = err;
    }

    // Commander's version action exits (via _exit) after printing; with
    // exitOverride() that surfaces as a thrown CommanderError instead of a
    // real process.exit, which is what makes this testable in-process.
    expect(thrown).toBeDefined();
    expect(output.trim()).toBe(packageJson.version);
  });
});

// Ports legacy/python/tests/test_cli.py — runs the REAL compiled CLI as a
// subprocess (spawnSync of `node dist/cli.js ...`), same spirit as Python's
// `CliRunner().invoke(cli, args, env=env, catch_exceptions=False)`: an
// offline, isolated run against a temp vault/db with the `fake` embedding
// provider (env-only overrides — see src/config.ts's ENV_MAP), asserting on
// exit code and captured output.
//
// Why a real subprocess instead of importing src/cli.ts's exports directly:
// (1) SIGINT/exit-code behavior is only observable at the process boundary;
// (2) it exercises the exact artifact a user runs (`npm run build` + `node
// dist/cli.js`), not just the TS source under vitest's esbuild transform —
// which matters here: this task's port of parser.ts's `js-yaml` import
// (`import * as yaml from "js-yaml"`) type-checked fine and passed under
// vitest, but crashed with a real `TypeError` under plain Node, because
// esbuild's CJS/ESM interop synthesizes named exports more permissively
// than Node's own does for this package. See src/ingest/parser.ts's import
// comment for the fix; this whole test file would not have caught that bug
// if it drove `createProgram()` in-process instead of a subprocess.
describe("qkb CLI (subprocess)", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
  }, 60_000);

  let tmpDir: string;
  let vault: string;
  let env: Record<string, string>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qkb-cli-test-"));
    vault = join(tmpDir, "vault");
    mkdirSync(vault, { recursive: true });
    env = {
      QKB_VAULT_PATH: vault,
      QKB_DB_PATH: join(tmpDir, "qkb.db"),
      QKB_EMBEDDING_PROVIDER: "fake",
      QKB_EMBEDDING_DIM: "8",
      QKB_CONFIG: join(tmpDir, "missing.yaml"),
    };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  interface RunResult {
    exitCode: number;
    output: string; // stdout + stderr merged, mirroring Click's CliRunner default (mix_stderr=True)
  }

  function run(args: string[], runEnv: Record<string, string> = env): RunResult {
    const result = spawnSync(process.execPath, [distCli, ...args], {
      env: { ...process.env, ...runEnv },
      encoding: "utf-8",
    });
    return {
      exitCode: result.status ?? -1,
      output: (result.stdout ?? "") + (result.stderr ?? ""),
    };
  }

  const ID1 = "f47ac10b-58cc-4372-a567-0e02b2c3d401";
  const ID2 = "f47ac10b-58cc-4372-a567-0e02b2c3d402";

  interface WriteOpts {
    context?: string;
    body?: string;
    extra?: string;
  }

  /** Spawn the CLI and send it a real SIGINT once `ready()` holds (polled
   * every 5 ms); resolves with the exit code + merged output once the process
   * exits. Unlike `run()` (spawnSync), this needs the child running
   * concurrently with the poll, hence a real `spawn` + Promise. Readiness is
   * observed, not timed: a fixed delay raced the child's own progress — under
   * a loaded parallel test run it could fire before a single note was indexed,
   * and on a fast machine (WAL made ingest ~2x faster) after the last one. */
  function runWithSigintWhen(
    args: string[],
    ready: () => boolean,
    runEnv: Record<string, string> = env,
  ): Promise<RunResult> {
    const child = spawn(process.execPath, [distCli, ...args], {
      env: { ...process.env, ...runEnv },
    });
    let output = "";
    child.stdout?.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      output += d.toString();
    });
    const poll = setInterval(() => {
      if (child.exitCode === null && ready()) {
        clearInterval(poll);
        child.kill("SIGINT");
      }
    }, 5);
    return new Promise((resolve) => {
      child.on("exit", (code) => {
        clearInterval(poll);
        resolve({ exitCode: code ?? -1, output });
      });
    });
  }

  /** Documents committed so far, read straight from the DB file (WAL lets
   * this read run alongside the child's writes); 0 before it exists. */
  function committedDocuments(): number {
    let db: Database.Database | undefined;
    try {
      db = new Database(env.QKB_DB_PATH as string, { readonly: true, fileMustExist: true });
      return (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c;
    } catch {
      return 0;
    } finally {
      db?.close();
    }
  }

  function writeNote(name: string, noteId: string, opts: WriteOpts = {}): string {
    const { context = "homelab", body = "Some body text.", extra = "" } = opts;
    const p = join(vault, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(
      p,
      `---\nid: ${noteId}\ncontext: ${context}\ncreated: 2026-01-01T00:00:00-06:00\n${extra}---\n\n${body}\n`,
    );
    return p;
  }

  it("runs when invoked through a symlink to dist/cli.js — the npm global-install shape", () => {
    // `npm i -g` installs the `qkb` bin as a SYMLINK into dist/cli.js.
    // Node's ESM loader resolves the *entry point* to its realpath before
    // setting import.meta.url, but process.argv[1] stays the symlink path
    // — so src/cli.ts's main-module check must resolve the symlink too
    // (realpathSync), or `main()` silently never runs: exit 0, no output,
    // no error, and a globally-installed `qkb` does nothing at all.
    // Empirically confirmed failing (silent no-op) before that fix.
    const binDir = join(tmpDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const symlinkPath = join(binDir, "qkb");
    symlinkSync(distCli, symlinkPath);

    const result = spawnSync(process.execPath, [symlinkPath, "--version"], {
      env: { ...process.env, ...env },
      encoding: "utf-8",
    });
    expect(result.status).toBe(0);
    expect((result.stdout ?? "").trim()).toBe(packageJson.version);
  });

  it("ingest then query --json", () => {
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    const ingested = run(["ingest"]);
    expect(ingested.exitCode).toBe(0);
    expect(ingested.output.toLowerCase()).toContain("indexed");

    const queried = run(["query", "traefik", "--json"]);
    expect(queried.exitCode).toBe(0);
    const results = JSON.parse(queried.output) as Array<Record<string, unknown>>;
    expect(results[0]?.document_id).toBe(ID1);
    expect(results[0]).toHaveProperty("obsidian_uri");
  });

  // Issue #14: human search output shows per-result match evidence, a
  // relative-percentage score column, and a context-name tip — all
  // presentation-only; --json/--files must stay byte-identical (pinned
  // separately below).
  describe("human search output (issue #14)", () => {
    it("shows a clipped evidence line with [markers] kept for a real body match", () => {
      writeNote("a.md", ID1, {
        body: "Renewing traefik certificates for the homelab reverse proxy.",
      });
      run(["ingest"]);

      const result = run(["search", "traefik", "--context", "homelab"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("[traefik]");
      // no raw-score column and no old "Title: snippet" trailing block
      expect(result.output).not.toMatch(/^a: /m);
    });

    it("shows a match attribution (not document-head noise) for a metadata-column-only match", () => {
      // "homelab-traefik" only appears in frontmatter (a tag), never in the
      // body, so the FTS5 body snippet degrades to the document's opening
      // words with no [markers] — the result must attribute the hit instead.
      writeNote("a.md", ID1, {
        extra: "tags: [homelab-traefik]\n",
        body: "Some unrelated body text about DNS and adguard configuration.",
      });
      run(["ingest"]);

      const result = run(["search", "homelab-traefik"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('matched: tag "homelab-traefik"');
      // must NOT print the useless body-head snippet
      expect(result.output).not.toContain("Some unrelated body text");
    });

    it("does not mistake a body's literal markdown brackets for match markers (checklist + wikilink opening, tag-only match)", () => {
      // A body that OPENS with `- [ ]` checklist syntax and a `[[wikilink]]`
      // contains literal `[`/`]` that have nothing to do with the match (the
      // query only matches a tag) — real match markers must be an internal
      // signal the document's own content can never produce.
      writeNote("a.md", ID1, {
        extra: "tags: [homelab-traefik]\n",
        body: "- [ ] buy milk\nSee [[grocery list]] for more.",
      });
      run(["ingest"]);

      const result = run(["search", "homelab-traefik"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('matched: tag "homelab-traefik"');
      expect(result.output).not.toContain("buy milk");
      expect(result.output).not.toContain("grocery list");
    });

    it("strips marker brackets around stopwords in a natural-language query, keeping brackets only on content words", () => {
      // Owner-feedback follow-up: a real-vault natural-language query like
      // "what did the doctor say about alice" highlights EVERY matched
      // token, including function words — `[what] [the] [doctor] [did]
      // [say] [about] [alice]` — most of which are informationless
      // confetti. Only "doctor", "say", and "alice" are content words; the
      // rest (what/did/the/about) are on the stopword list and should lose
      // their markers at render time while keeping their own text.
      writeNote("a.md", ID1, {
        body: "What the doctor did say about Alice was concerning.",
      });
      run(["ingest"]);

      const result = run(["search", "what did the doctor say about alice"]);
      expect(result.exitCode).toBe(0);
      // content words keep their markers
      expect(result.output).toContain("[doctor]");
      expect(result.output).toContain("[say]");
      expect(result.output).toContain("[Alice]");
      // stopwords lose theirs (case-insensitive: body capitalizes "What")
      expect(result.output).not.toMatch(/\[what\]/i);
      expect(result.output).not.toMatch(/\[did\]/i);
      expect(result.output).not.toMatch(/\[the\]/i);
      expect(result.output).not.toMatch(/\[about\]/i);
      // the stopwords' own text is still there, just unmarked
      expect(result.output).toContain("What the");
    });

    it("an inflected form of a stopword (not itself on the list) keeps its markers — exact-token match only, no stemming", () => {
      // Deliberate conservative-stripping decision: "saying" is an
      // inflection of "say", but "saying" itself is not in the stopword
      // list, so it must stay marked. Only an exact (lowercased) token
      // match on the list strips a marker.
      writeNote("a.md", ID1, { body: "Alice keeps saying the same thing about the doctor." });
      run(["ingest"]);

      const result = run(["search", "saying"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("[saying]");
    });

    it("a query matching ONLY stopwords falls back exactly like a marker-less match: attribution when identifiable, otherwise nothing — never prints the stopword-only snippet as evidence", () => {
      writeNote("a.md", ID1, {
        context: "homelab-traefik",
        body: "What is that on the counter over there.",
      });
      run(["ingest"]);

      // None of "what"/"is"/"that" appear in title/context/type/tags, so
      // there's no attribution either — the fallback path (issue #14's
      // existing marker-less behavior) prints nothing for bm25.
      const result = run(["search", "what is that"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).not.toContain("matched:");
      expect(result.output).not.toMatch(/\[what\]/i);
      expect(result.output).not.toMatch(/\[is\]/i);
      expect(result.output).not.toMatch(/\[that\]/i);
      // the obsidian URI line still prints regardless (see below) — this
      // isn't "no output for the result", just "no evidence line".
      expect(result.output).toContain("obsidian://open");
    });

    it("prints the full obsidian:// URI as an indented line under each result (human output only)", () => {
      writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
      run(["ingest"]);

      const result = run(["search", "traefik"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toMatch(/^\s{2}obsidian:\/\/open\?vault=.*&file=.*$/m);
    });

    it("prints the matching file:line above the URI (#15)", () => {
      // frontmatter is lines 1-5, a blank line 6, so the match is on line 9
      writeNote("dir/a.md", ID1, { body: "Intro paragraph.\n\nRenewing traefik certificates." });
      run(["ingest"]);

      const result = run(["search", "traefik"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toMatch(/^\s{2}dir\/a\.md:9\n\s{2}obsidian:\/\//m);
      expect(JSON.parse(run(["search", "traefik", "--json"]).output)[0].line).toBe(9);
    });

    it("prints relative percentage scores (top result = 100%), not raw scores", () => {
      writeNote("a.md", ID1, { body: "traefik traefik traefik certificate renewal notes" });
      writeNote("b.md", ID2, { body: "a passing mention of traefik once" });
      run(["ingest"]);

      const result = run(["search", "traefik"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("100%");
      // no raw BM25 float (e.g. "0.0000") anywhere in the table
      expect(result.output).not.toMatch(/\b\d+\.\d{4,}\b/);
    });

    it("--json matched_text round-trips a real match byte-exact to public [markers], with no internal control-char markers leaked, even with unrelated literal brackets in the body (checklist/wikilink)", () => {
      // searchBm25 marks a real hit internally with control chars, not
      // literal `[`/`]` (issue #14 critical fix), specifically so a body's
      // own literal brackets (checklist/wikilink markdown, here placed
      // right next to the real match so both land in the same snippet
      // window) can never be confused with a match marker. The public
      // `--json` contract must still show plain `[traefik]` (Python
      // parity) — and must never leak the raw internal control bytes.
      writeNote("a.md", ID1, {
        context: "homelab-traefik",
        body: "- [ ] buy milk. Renewing traefik [[cert-tracker]] certificates for the homelab reverse proxy.",
      });
      run(["ingest"]);

      const result = run(["search", "traefik", "--json"]);
      expect(result.exitCode).toBe(0);
      const results = JSON.parse(result.output) as Array<{ matched_text: string }>;
      expect(results[0]?.matched_text).toContain("[traefik]");
      // the body's own literal brackets pass through untouched too
      expect(results[0]?.matched_text).toContain("[[cert-tracker]]");
      // No raw internal control-char markers ever leak into public bytes.
      // Plain substring checks built via String.fromCharCode, not a regex
      // literal -- biome's noControlCharactersInRegex rule (rightly)
      // disallows control chars inside a regex pattern.
      expect(result.output.includes(String.fromCharCode(1))).toBe(false);
      expect(result.output.includes(String.fromCharCode(2))).toBe(false);
    });

    it("--json matched_text for a marker-less (metadata-only) match stays the plain document-head snippet — no stray brackets inserted, no leaked control chars", () => {
      writeNote("a.md", ID1, {
        extra: "tags: [homelab-traefik]\n",
        body: "Some unrelated body text about DNS and adguard configuration.",
      });
      run(["ingest"]);

      const result = run(["search", "homelab-traefik", "--json"]);
      expect(result.exitCode).toBe(0);
      const results = JSON.parse(result.output) as Array<{ matched_text: string | null }>;
      expect(results[0]?.matched_text).toContain("Some unrelated body text");
      const text = results[0]?.matched_text ?? "";
      expect(text.includes(String.fromCharCode(1))).toBe(false);
      expect(text.includes(String.fromCharCode(2))).toBe(false);
    });

    it("--files output is unaffected by the evidence/score/tip changes (byte-identical contract)", () => {
      writeNote("a.md", ID1, {
        context: "homelab-traefik",
        body: "Renewing traefik certificates for the homelab reverse proxy.",
      });
      run(["ingest"]);

      const result = run(["search", "traefik", "--files"]);
      expect(result.exitCode).toBe(0);
      const line = result.output.trim();
      expect(line.split(",")[0]).toBe(ID1);
      expect(line).not.toContain("%");
      expect(line).not.toContain("matched:");
    });
  });

  it("search --files format, --field filter, and the deprecated --context shorthand", () => {
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    run(["ingest"]);

    const hit = run(["search", "traefik", "--files", "--field", "context=homelab"]);
    expect(hit.exitCode).toBe(0);
    expect(hit.output.trim().split(",")[0]).toBe(ID1);
    expect(hit.output.trim().split(",")[3]).toBe("Notes"); // 4th column: vault

    const miss = run(["search", "traefik", "--files", "--field", "context=nonexistent"]);
    expect(miss.output.trim()).toBe("");

    // --context still works for one release, with a note on stderr
    const legacy = run(["search", "traefik", "--files", "--context", "homelab"]);
    expect(legacy.output).toContain("--context is deprecated");
    expect(legacy.output).toContain(ID1);
  });

  it("search --vault rejects unknown names; --all-vaults reaches include_by_default = false vaults", () => {
    const wiki = join(tmpDir, "wiki");
    mkdirSync(wiki, { recursive: true });
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    writeFileSync(
      join(wiki, "b.md"),
      `---\nid: ${ID2}\ncreated: 2026-01-01\n---\n\nTraefik routing rules.\n`,
    );
    const cfgPath = join(tmpDir, "config.yaml");
    writeFileSync(
      cfgPath,
      `vaults:\n  - name: Personal\n    path: "${vault}"\n` +
        `  - name: Wiki\n    path: "${wiki}"\n    include_by_default: false\n`,
    );
    const { QKB_VAULT_PATH: _, ...rest } = env;
    const vaultsEnv = { ...rest, QKB_CONFIG: cfgPath };
    expect(run(["ingest"], vaultsEnv).exitCode).toBe(0);

    const ids = (args: string[]) =>
      run(["search", "traefik", "--files", ...args], vaultsEnv)
        .output.trim()
        .split("\n")
        .map((l) => l.split(",")[0])
        .sort();
    expect(ids([])).toEqual([ID1]);
    expect(ids(["--vault", "Wiki"])).toEqual([ID2]);
    expect(ids(["--all-vaults"])).toEqual([ID1, ID2]);

    const typo = run(["search", "traefik", "--vault", "wiki"], vaultsEnv);
    expect(typo.exitCode).not.toBe(0);
    expect(typo.output).toContain('unknown vault "wiki" (configured: Personal, Wiki)');

    expect(run(["status"], vaultsEnv).output).toMatch(/Wiki: .*searched only when named/);
    const statusJson = JSON.parse(run(["status", "--json"], vaultsEnv).output) as {
      vaults: { name: string; include_by_default: boolean }[];
    };
    expect(statusJson.vaults.map((v) => [v.name, v.include_by_default])).toEqual([
      ["Personal", true],
      ["Wiki", false],
    ]);
  });

  it("get, fields, and status", () => {
    writeFileSync(
      env.QKB_CONFIG as string,
      "frontmatter:\n  fields:\n    context: Area of life a note belongs to\n",
    );
    writeNote("a.md", ID1);
    run(["ingest"]);

    // `get` and `status` always emit JSON now (the dead --json flag on
    // `get` was removed — see the dedicated test below).
    const got = run(["get", ID1.slice(0, 8)]);
    const doc = JSON.parse(got.output) as { document_id: string; fields: Record<string, string> };
    expect(doc.document_id).toBe(ID1);
    expect(doc.fields).toEqual({ context: "homelab" });

    const fields = run(["fields", "--json"]);
    const rows = JSON.parse(fields.output) as Array<{
      field: string;
      description: string;
      documents: number;
    }>;
    expect(rows).toEqual([
      {
        field: "context",
        description: "Area of life a note belongs to",
        siblings: false,
        documents: 1,
        top_values: [{ value: "homelab", count: 1 }],
      },
    ]);

    const statusJson = run(["status", "--json"]);
    expect((JSON.parse(statusJson.output) as { documents: number }).documents).toBe(1);

    const statusHuman = run(["status"]);
    expect(statusHuman.exitCode).toBe(0);
    expect(statusHuman.output).toContain("Provider:");
    expect(statusHuman.output).toContain("fake");
  });

  it("the removed context commands point at their replacements", () => {
    writeNote("a.md", ID1);
    run(["ingest"]);
    const contexts = run(["contexts", "--json"]);
    expect(contexts.exitCode).toBe(0);
    expect(contexts.output).toContain("`qkb contexts` is now `qkb fields`");
    const describe = run(["context", "describe", "homelab", "Home server notes"]);
    expect(describe.exitCode).toBe(2);
    expect(describe.output).toContain("frontmatter.fields");
  });

  it("get rejects the removed --json flag (exit code 2, like Click's UsageError); status still accepts it", () => {
    writeNote("a.md", ID1);
    run(["ingest"]);

    const got = run(["get", ID1.slice(0, 8), "--json"]);
    expect(got.exitCode).toBe(2);
    expect(got.output.toLowerCase()).toContain("no such option");

    const status = run(["status", "--json"]);
    expect(status.exitCode).toBe(0);
    expect((JSON.parse(status.output) as { documents: number }).documents).toBe(1);
  });

  it("an unknown command exits with code 2, like Click's UsageError (fix round 1)", () => {
    const result = run(["nonexistent-command"]);
    expect(result.exitCode).toBe(2);
    expect(result.output.toLowerCase()).not.toContain("traceback");
  });

  it("query --rerank --expand runs both stages (fake models)", () => {
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    run(["ingest"]);
    const fakeEnv = { ...env, QKB_RERANK_PROVIDER: "fake", QKB_EXPANSION_PROVIDER: "fake" };
    const result = run(["query", "traefik", "--rerank", "--expand", "--files"], fakeEnv);
    expect(result.exitCode).toBe(0);
    expect(result.output.trim().split(",")[0]).toBe(ID1);
  });

  it("an unknown rerank provider is reported, not crashed on", () => {
    writeNote("a.md", ID1);
    run(["ingest"]);
    const result = run(["query", "anything", "--rerank"], { ...env, QKB_RERANK_PROVIDER: "nope" });
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("unknown rerank provider");
  });

  it("--source filter", () => {
    writeNote("a.md", ID1, { body: "Renewing traefik certificates.", extra: "source: proj-a\n" });
    writeNote("b.md", ID2, { body: "Renewing traefik certificates.", extra: "source: proj-b\n" });
    run(["ingest"]);

    const hit = run(["search", "traefik", "--files", "--source", "proj-a"]);
    expect(hit.exitCode).toBe(0);
    const lines = hit.output
      .trim()
      .split("\n")
      .filter((l) => l.length > 0 && !l.startsWith("note:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.split(",")[0]).toBe(ID1);

    const miss = run(["search", "traefik", "--files", "--field", "source=nonexistent"]);
    expect(miss.output.trim()).toBe("");
  });

  it("rejects --limit 0 and negative limits with a clean error (no traceback)", () => {
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    run(["ingest"]);

    const zero = run(["search", "traefik", "--limit", "0"]);
    expect(zero.exitCode).toBe(2);
    expect(zero.output.toLowerCase()).not.toContain("traceback");

    const negative = run(["search", "traefik", "--limit", "-1"]);
    expect(negative.exitCode).toBe(2);
    expect(negative.output.toLowerCase()).not.toContain("traceback");
  });

  it("applies config's search.default_limit when --limit is omitted", () => {
    writeFileSync(join(tmpDir, "config.yaml"), "search:\n  default_limit: 1\n");
    const envWithConfig = { ...env, QKB_CONFIG: join(tmpDir, "config.yaml") };
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    writeNote("b.md", ID2, { body: "Renewing traefik certificates too." });
    run(["ingest"], envWithConfig);

    const result = run(["search", "traefik", "--json"], envWithConfig);
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(result.output) as unknown[]).length).toBe(1);
  });

  it("get --raw on a note whose file moved/was deleted since ingest: clean error", () => {
    const notePath = writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    run(["ingest"]);
    unlinkSync(notePath);

    const result = run(["get", ID1.slice(0, 8), "--raw"]);
    expect(result.exitCode).toBe(1); // typed retrieval error, not a usage error — Click's ClickException convention
    expect(result.output.toLowerCase()).not.toContain("traceback");
    expect(result.output.toLowerCase()).toContain("qkb ingest");
  });

  it("status surfaces the index's built-with model and warns only on a real mismatch (#29)", () => {
    writeNote("a.md", ID1);
    run(["ingest"]);
    run(["embed"]); // embedding is what commits the model/dim

    // Built by the configured provider (fake, dim 8 -> "fake-8d"): no warning,
    // even though the config's `embedding.model` string is something else.
    const status = run(["status"]);
    expect(status.output).toContain("Built with: fake-8d");
    expect(status.output).not.toContain("⚠");
    const d = JSON.parse(run(["status", "--json"]).output) as {
      index_model: string;
      index_dim: number;
      model_mismatch: boolean;
    };
    expect(d.index_model).toBe("fake-8d");
    expect(d.index_dim).toBe(8);
    expect(d.model_mismatch).toBe(false);

    // A genuinely different embedding (dim 16 -> "fake-16d") warns, and the
    // remedy is the command that actually re-embeds.
    const env16 = { ...env, QKB_EMBEDDING_DIM: "16" };
    const status16 = run(["status"], env16);
    expect(status16.output).toContain("⚠");
    expect(status16.output).toContain("'fake-16d' (dim 16)");
    expect(status16.output).toContain("qkb embed --full");
    const d16 = JSON.parse(run(["status", "--json"], env16).output) as { model_mismatch: boolean };
    expect(d16.model_mismatch).toBe(true);
  });

  it("status: no false mismatch for the llama provider, whose index key is the GGUF stem (#29)", () => {
    writeNote("a.md", ID1);
    run(["ingest"]);
    // What `qkb embed` commits for provider=llama with the default GGUF.
    const db = new Database(env.QKB_DB_PATH as string);
    db.prepare("DELETE FROM embedding_config").run();
    db.prepare(
      "INSERT INTO embedding_config (key, value) VALUES ('model_name', ?), ('embedding_dim', '768')",
    ).run("embeddinggemma-300M-Q8_0");
    db.close();

    // The issue's config: provider llama, model "embeddinggemma", dim 768.
    // status builds the provider only to read its identity — no model load.
    const llamaEnv = {
      ...env,
      QKB_EMBEDDING_PROVIDER: "llama",
      QKB_EMBEDDING_MODEL: "embeddinggemma",
      QKB_EMBEDDING_DIM: "768",
      QKB_MODEL_CACHE_DIR: join(tmpDir, "no-models"),
    };
    const status = run(["status"], llamaEnv);
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain("Built with: embeddinggemma-300M-Q8_0");
    expect(status.output).not.toContain("⚠");
    const d = JSON.parse(run(["status", "--json"], llamaEnv).output) as { model_mismatch: boolean };
    expect(d.model_mismatch).toBe(false);
  });

  it("qkb embed with nothing pending never warms the provider — safe offline even with provider=llama (the network-touching default)", () => {
    // Deliberately builds its own env WITHOUT `QKB_EMBEDDING_PROVIDER: fake`
    // (every other test in this file sets it) and pins `provider: llama`
    // explicitly instead — llama is also config.ts's actual default, so this
    // doubles as "the out-of-the-box config never surprises a fully-embedded
    // vault with a model load/download". Provider CONSTRUCTION
    // (`getProvider()`) is always I/O-free; LlamaProvider only resolves/
    // downloads its GGUF on the first real `embed()`/warmup call (see
    // src/embed/llama.ts's docstring) — so this test would hang/fail offline
    // in CI without the pending-check-before-warmup fix, since the old code
    // unconditionally called `provider.embed(["warmup"])` before checking
    // whether there was anything to embed.
    const envWithLlama: Record<string, string> = {
      QKB_VAULT_PATH: vault,
      QKB_DB_PATH: join(tmpDir, "qkb.db"),
      QKB_CONFIG: join(tmpDir, "missing.yaml"),
      QKB_EMBEDDING_PROVIDER: "llama",
    };
    // Empty vault -> `ingest` produces zero chunks -> nothing pending.
    const ingested = run(["ingest"], envWithLlama);
    expect(ingested.exitCode).toBe(0);

    const embedded = run(["embed"], envWithLlama);
    expect(embedded.exitCode).toBe(0);
    expect(embedded.output).toContain("✓ all chunks already embedded");
    expect(embedded.output).not.toContain("Loading embedding model");
  });

  it("qkb embed with nothing pending but a CHANGED model still fails the model/dim guard (exit 1, --full remedy) — no warmup attempted", () => {
    // The pending-work optimization above must never shortcut the
    // model/dim consistency guard: it lives inside embedPending() and has
    // to run unconditionally (mirrors pipeline.py's embed_pending
    // ordering — guard first, then the 0-pending no-op), so a config
    // change with nothing NEW to embed still surfaces as a loud error
    // instead of a silent, wrong "already embedded". Uses the `fake`
    // provider on both sides purely so the guard failure itself is
    // reachable offline in CI; changing `QKB_EMBEDDING_DIM` changes
    // FakeProvider's reported modelName (`fake-${dim}d`), which is enough
    // to trigger the same mismatch a real model swap would.
    writeNote("a.md", ID1, { body: "Renewing traefik certificates." });
    run(["ingest"]);
    const firstEmbed = run(["embed"]); // commits "fake-8d" @ dim 8, 0 pending left
    expect(firstEmbed.exitCode).toBe(0);

    const changedModelEnv = { ...env, QKB_EMBEDDING_DIM: "16" };
    const result = run(["embed"], changedModelEnv);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Embedding model/dim changed");
    expect(result.output).toContain("qkb embed --full");
    expect(result.output).not.toContain("Loading embedding model");
  });

  it("ingest -v lists every skipped note; without -v it prints a hint instead; notes without an id are counted", () => {
    // Unparseable frontmatter -> skipped with a reason.
    writeFileSync(join(vault, "broken.md"), "---\nid: [unclosed\n---\n\nbody\n");
    // No id -> not indexed, counted (not a skip reason).
    writeFileSync(join(vault, "no-id.md"), "---\ncreated: 2026-01-01\n---\n\nbody\n");
    const quiet = run(["ingest"]);
    expect(quiet.exitCode).toBe(0);
    expect(quiet.output).toContain("1 note(s) have no `id`");
    expect(quiet.output).toContain("1 note(s) skipped");
    expect(quiet.output).toContain("qkb ingest -v");
    expect(quiet.output).not.toContain("broken.md");

    writeFileSync(join(vault, "broken2.md"), "---\nid: [unclosed\n---\n\nbody2\n");
    const verbose = run(["ingest", "-v"]);
    expect(verbose.exitCode).toBe(0);
    expect(verbose.output).toContain("broken2.md");
  });

  it("real SIGINT during a large ingest run stops it partway, exits 130, and is resumable", async () => {
    for (let i = 0; i < 1500; i++) {
      writeNote(`note-${i}.md`, `aaaaaaaa-bbbb-cccc-dddd-${String(i).padStart(12, "0")}`, {
        body: `Note number ${i}.`,
      });
    }

    // SIGINT as soon as the first notes are committed — well before 1500.
    const aborted = await runWithSigintWhen(["ingest"], () => committedDocuments() > 0);
    expect(aborted.exitCode).toBe(130);
    expect(aborted.output).toContain("Aborted");
    expect(aborted.output).toContain("qkb ingest");

    const partial = JSON.parse(run(["status", "--json"]).output) as { documents: number };
    expect(partial.documents).toBeGreaterThan(0);
    // Genuinely stopped mid-run, not just slow to print+exit after
    // finishing everything.
    expect(partial.documents).toBeLessThan(1500);

    // Resuming with a plain ingest completes the rest — proves the abort
    // didn't corrupt anything and every already-processed file's commit
    // survived the interrupt (each upsert is its own transaction).
    const resumed = run(["ingest"]);
    expect(resumed.exitCode).toBe(0);
    const final = JSON.parse(run(["status", "--json"]).output) as { documents: number };
    expect(final.documents).toBe(1500);
  }, 20_000);

  // Task 16 replaced the seam stub with the real MCP server (src/server/mcp.ts)
  // — test/mcp.test.ts covers tool behavior in-process over an InMemoryTransport
  // pair (fast, no subprocess). This test instead proves the OTHER half of the
  // acceptance criterion — "`qkb mcp` starts the stdio server" — by spawning
  // the real compiled CLI and talking to it as a genuine MCP client would:
  // over stdio, real JSON-RPC framing, real process boundary. `run()`
  // (spawnSync) can't drive this: `qkb mcp` is long-lived and never exits on
  // its own, so this uses the SDK's own `StdioClientTransport` (spawns the
  // command, speaks the wire protocol) instead.
  // Run once per protocol era: the 2025 `initialize` handshake, and
  // 2026-07-28 (per-request envelope, no handshake).
  it.each([
    ["legacy", undefined],
    ["modern", { versionNegotiation: { mode: { pin: "2026-07-28" } } }],
  ] as const)(
    "qkb mcp starts a real stdio server exposing search/get/status (Task 16, %s era)",
    async (era, clientOptions) => {
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...process.env, ...env })) {
        if (v !== undefined) childEnv[k] = v;
      }
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [distCli, "mcp"],
        env: childEnv,
      });
      const client = new Client({ name: "qkb-cli-test-client", version: "0.1.0" }, clientOptions);
      try {
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe(era);
        const { tools } = await client.listTools();
        const names = new Set(tools.map((t) => t.name));
        expect(names.has("search")).toBe(true);
        expect(names.has("get")).toBe(true);
        expect(names.has("status")).toBe(true);

        const result = await client.callTool({ name: "status", arguments: {} });
        const content = result.content as { type: string; text: string }[];
        const payload = JSON.parse(content[0]?.text ?? "null") as { documents: number };
        expect(payload.documents).toBe(0);
      } finally {
        await client.close();
      }
    },
    15_000,
  );

  // The pool's size is fixed at its first use, so what counts is the thread
  // count of the real process, not the variable: Node releases differ in
  // whether they use the pool before the entry point's code runs.
  it.skipIf(process.platform !== "linux")(
    "starts with a larger thread pool, unless the user set its size",
    async () => {
      writeNote("a.md", ID1);
      const threads = async (extra: Record<string, string>): Promise<number> => {
        const dbPath = join(tmpDir, `pool-${extra.UV_THREADPOOL_SIZE ?? "default"}.db`);
        env.QKB_DB_PATH = dbPath;
        const { UV_THREADPOOL_SIZE: _, ...inherited } = process.env;
        const child = spawn(process.execPath, [distCli, "watch"], {
          env: { ...inherited, ...env, ...extra },
          stdio: "ignore",
        });
        try {
          await vi.waitFor(() => expect(committedDocuments()).toBe(1), 10_000);
          return readdirSync(`/proc/${child.pid}/task`).length;
        } finally {
          const exited = new Promise((resolve) => child.on("exit", resolve));
          child.kill("SIGTERM");
          await exited;
        }
      };
      const node: NodeJS.ProcessEnv = {};
      raiseThreadPoolSize(node);
      const expected = Number(node.UV_THREADPOOL_SIZE ?? 4);
      const withFour = await threads({ UV_THREADPOOL_SIZE: "4" });
      expect((await threads({})) - withFour).toBe(expected - 4);
    },
    30_000,
  );

  it("qkb mcp --http serves Streamable HTTP and shuts down cleanly on SIGTERM (#21)", async () => {
    const child = spawn(process.execPath, [distCli, "mcp", "--http", "--port", "0"], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let err = "";
        child.stderr.on("data", (d: Buffer) => {
          err += d.toString();
          const m = err.match(/listening on (http:\/\/\S+\/mcp)/);
          if (m?.[1]) resolve(m[1]);
        });
        child.on("exit", (code) => reject(new Error(`exited ${code}: ${err}`)));
      });
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const client = new Client({ name: "qkb-cli-http-client", version: "0.1.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      const result = await client.callTool({ name: "status", arguments: {} });
      const content = result.content as { type: string; text: string }[];
      expect(JSON.parse(content[0]?.text ?? "null").documents).toBe(0);
      await client.close();

      const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 15_000);

  describe("embedding.server_url in qkb mcp", () => {
    // Stands in for the lending server: echoes the caller's settings, so its
    // vectors are accepted, and records each query it is asked for.
    let lender: Server;
    let lenderUrl: string;
    let asked: string[];
    let mode: "ok" | "broken" | "hung";

    beforeEach(async () => {
      asked = [];
      mode = "ok";
      const fake = new FakeProvider(8);
      lender = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const { query, embedding } = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        asked.push(query);
        if (mode === "hung") return;
        if (mode === "broken") res.statusCode = 503;
        res.end(JSON.stringify({ embedding, vector: await fake.embedQuery(query) }));
      });
      await new Promise<void>((resolve) => lender.listen(0, "127.0.0.1", resolve));
      lenderUrl = `http://127.0.0.1:${(lender.address() as AddressInfo).port}`;
      writeNote("n1.md", ID1, { body: "Notes about traefik." });
      writeNote("n2.md", ID2, { body: "Notes about dns." });
      await runAsync(["ingest"]);
      await runAsync(["embed"]);
    });

    afterEach(() => {
      lender.closeAllConnections();
      lender.close();
    });

    /** `run()` blocks this process, which has to serve the lender. */
    const runAsync = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [distCli, ...args], {
          env: { ...process.env, ...env },
          stdio: "ignore",
        });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
      });

    async function search(client: Client, query: string): Promise<string> {
      const result = await client.callTool({ name: "search", arguments: { query } });
      return (result.content as { text: string }[])[0]?.text ?? "";
    }

    /** One stdio session; `errors` holds anything on stdout that is not MCP. */
    async function session(url: string, use: (client: Client) => Promise<string[]>) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [distCli, "mcp"],
        env: { ...(process.env as Record<string, string>), ...env, QKB_SERVER_URL: url },
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const errors: Error[] = [];
      const client = new Client({ name: "qkb-cli-test-client", version: "0.1.0" });
      client.onerror = (e) => errors.push(e);
      try {
        await client.connect(transport);
        const results = await use(client);
        expect(errors).toEqual([]);
        return { results, stderr };
      } finally {
        await client.close();
      }
    }

    it("a stdio session uses the server's vectors, with the same results", async () => {
      const use = async (c: Client) => [await search(c, "traefik"), await search(c, "dns")];
      const local = await session("", use);
      expect(asked).toEqual([]);
      expect(local.results[0]).toContain(ID1);
      expect(await session(lenderUrl, use)).toEqual(local);
      expect(asked).toEqual(["traefik", "dns"]);
    }, 15_000);

    it("a stdio session whose server fails warns once and stays local", async () => {
      const use = async (c: Client) => {
        const first = await search(c, "traefik");
        mode = "broken";
        const second = await search(c, "dns");
        mode = "ok";
        return [first, second, await search(c, "notes")];
      };
      const local = await session("", use);
      const { results, stderr } = await session(lenderUrl, use);
      expect(results).toEqual(local.results);
      expect(stderr.match(/embedding\.server_url not used.*HTTP 503/g)).toHaveLength(1);
      expect(asked).toEqual(["traefik", "dns"]);
    }, 15_000);

    it("closing a stdio session drops the query instead of embedding it here", async () => {
      mode = "hung";
      const child = spawn(process.execPath, [distCli, "mcp"], {
        env: { ...process.env, ...env, QKB_SERVER_URL: lenderUrl },
        stdio: ["pipe", "ignore", "pipe"],
      });
      try {
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString();
        });
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
        const clientInfo = { name: "qkb-cli-test-client", version: "0.1.0" };
        const messages = [
          {
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
          },
          { method: "notifications/initialized" },
          {
            id: 2,
            method: "tools/call",
            params: { name: "search", arguments: { query: "traefik" } },
          },
        ];
        for (const m of messages) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
        }
        await vi.waitFor(() => expect(asked).toEqual(["traefik"]), 10_000);
        child.stdin.end();
        expect(await exited).toBe(0);
        // The fallback would have said so.
        expect(stderr).toBe("");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }, 15_000);

    it("qkb mcp --http never asks another server", async () => {
      const child = spawn(process.execPath, [distCli, "mcp", "--http", "--port", "0"], {
        env: { ...process.env, ...env, QKB_SERVER_URL: lenderUrl },
        stdio: ["ignore", "ignore", "pipe"],
      });
      try {
        const url = await new Promise<string>((resolve, reject) => {
          let err = "";
          child.stderr.on("data", (d: Buffer) => {
            err += d.toString();
            const m = err.match(/listening on (http:\/\/\S+\/mcp)/);
            if (m?.[1]) resolve(m[1]);
          });
          child.on("exit", (code) => reject(new Error(`exited ${code}: ${err}`)));
        });
        const client = new Client({ name: "qkb-cli-http-client", version: "0.1.0" });
        await client.connect(new StreamableHTTPClientTransport(new URL(url)));
        expect(await search(client, "traefik")).toContain(ID1);
        await client.close();
        expect(asked).toEqual([]);
      } finally {
        child.kill("SIGKILL");
      }
    }, 15_000);
  });
});

// Unit tests for the CLI-level half of Ctrl-C handling: once the pipeline
// call (ingestVault/embedPending — see the deterministic cooperative-abort
// tests in test/pipeline.test.ts for the loop-level half) returns having
// stopped early, `reportAbortAndExit` is what decides to print the
// command-specific message and exit 130 instead of the normal success
// summary. Deterministic, no real signal or timing involved.
describe("reportAbortAndExit (unit)", () => {
  it("prints the ingest abort message and exits 130", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit:${code}__`);
    }) as never);

    expect(() => reportAbortAndExit(INGEST_ABORT_MESSAGE)).toThrow("__exit:130__");
    expect(logSpy).toHaveBeenCalledWith(INGEST_ABORT_MESSAGE);
    expect(logSpy.mock.calls[0]?.[0]).toContain("Re-run `qkb ingest`");

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("prints the embed abort message and exits 130", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit:${code}__`);
    }) as never);

    expect(() => reportAbortAndExit(EMBED_ABORT_MESSAGE)).toThrow("__exit:130__");
    expect(logSpy.mock.calls[0]?.[0]).toContain("Progress is saved");
    expect(logSpy.mock.calls[0]?.[0]).toContain("qkb embed");

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });
});

describe("summarizeSkips (unit)", () => {
  it("groups by reason, most-frequent first, and hints at -v", () => {
    const lines = summarizeSkips(
      [
        ["a.md", "no id"],
        ["b.md", "no date"],
        ["c.md", "no id"],
      ],
      false,
    );
    expect(lines[0]).toContain("3 note(s) skipped");
    expect(lines[1]).toContain("2 × no id");
    expect(lines[2]).toContain("1 × no date");
    expect(lines.some((l) => l.includes("qkb ingest -v"))).toBe(true);
    expect(lines.some((l) => l.includes("a.md"))).toBe(false);
  });

  it("lists every skipped file when verbose", () => {
    const lines = summarizeSkips([["a.md", "no id"]], true);
    expect(lines.some((l) => l.includes("a.md"))).toBe(true);
  });

  it("returns no lines when nothing was skipped", () => {
    expect(summarizeSkips([], false)).toEqual([]);
  });
});
