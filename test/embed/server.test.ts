import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../../src/cli.js";
import { type Config, loadConfig } from "../../src/config.js";
import { connect } from "../../src/db/schema.js";
import { FakeProvider } from "../../src/embed/fake.js";
import { MAX_EMBED_BODY_BYTES, viaServer } from "../../src/embed/server.js";
import { ingestVault } from "../../src/ingest/pipeline.js";
import { type RunningHttpServer, startHttpServer } from "../../src/server/http.js";
import { createContext, type QkbContext } from "../../src/server/mcp.js";

// `embedding.server_url`: a CLI search borrows a running server's model. The
// server is real; the CLI's own provider counts its calls, so "did it load a
// model here" is observable without one.

class CountingProvider extends FakeProvider {
  queries = 0;
  override async embedQuery(query: string): Promise<number[]> {
    this.queries++;
    return super.embedQuery(query);
  }
}

function baseCfg(env: Record<string, string> = {}): Config {
  return loadConfig("/nonexistent/qkb-test-config.yaml", {
    QKB_EMBEDDING_PROVIDER: "fake",
    QKB_EMBEDDING_DIM: "8",
    ...env,
  });
}

describe("embedding.server_url", () => {
  let tmpPath: string;
  let ctx: QkbContext;
  let http: RunningHttpServer;
  let serverQueries: string[];
  const extra: Server[] = [];

  beforeEach(async () => {
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-embed-server-"));
    const cfg = baseCfg({ QKB_DB_PATH: join(tmpPath, "server.db") });
    ctx = await createContext(cfg);
    serverQueries = [];
    const embedQuery = ctx.provider.embedQuery;
    ctx.provider.embedQuery = (q) => {
      serverQueries.push(q);
      return embedQuery(q);
    };
    http = await startHttpServer(ctx, { host: "127.0.0.1", port: 0, allowedOrigins: [] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const s of extra.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    await http.close();
    ctx.close();
    rmSync(tmpPath, { recursive: true, force: true });
  });

  async function serve(handler: RequestListener): Promise<string> {
    const s = createServer(handler);
    extra.push(s);
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  /** Embed twice through `url`, as query expansion does. */
  async function ask(url: string, env: Record<string, string> = {}) {
    const cfg = baseCfg({ QKB_SERVER_URL: url, ...env });
    const local = new CountingProvider(cfg.embeddingDim);
    const warnings: string[] = [];
    const provider = viaServer(local, cfg, {
      onWarning: (m) => warnings.push(m),
      answerTimeoutMs: 200,
    });
    const vectors = [await provider.embedQuery("traefik — ñ"), await provider.embedQuery("dns")];
    const expected = new FakeProvider(cfg.embeddingDim);
    // Whatever the server did, the vectors are the local model's.
    expect(vectors).toEqual([
      await expected.embedQuery("traefik — ñ"),
      await expected.embedQuery("dns"),
    ]);
    return { localQueries: local.queries, warnings };
  }

  it("is off unless set, by config or environment", () => {
    expect(baseCfg().serverUrl).toBeNull();
    expect(baseCfg({ QKB_SERVER_URL: "" }).serverUrl).toBeNull();
    const file = join(tmpPath, "config.yaml");
    writeFileSync(file, "embedding:\n  server_url: http://127.0.0.1:8181\n");
    expect(loadConfig(file, {}).serverUrl).toBe("http://127.0.0.1:8181");

    const local = new FakeProvider(8);
    const opts = { onWarning: () => {} };
    expect(viaServer(local, baseCfg(), opts)).toBe(local);
    // Already services: nothing to load here, so nothing to borrow.
    for (const name of ["ollama", "openai"]) {
      const cfg = baseCfg({ QKB_SERVER_URL: http.url, QKB_EMBEDDING_PROVIDER: name });
      expect(viaServer(local, cfg, opts)).toBe(local);
    }
  });

  it("takes the vector from the server and leaves the local model alone", async () => {
    expect(await ask(`${http.url}/`)).toEqual({ localQueries: 0, warnings: [] });
    expect(serverQueries).toEqual(["traefik — ñ", "dns"]);
  });

  it("falls back, warning once, when the server embeds differently", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ QKB_EMBEDDING_DIM: "16" }, "different model, dimension"],
      [{ QKB_EMBEDDING_QUERY_TEMPLATE: "q: {t}" }, "different query_template"],
      [{ QKB_LOCAL_GGUF_REPO: "example/other" }, "different gguf_repo"],
    ];
    for (const [env, reason] of cases) {
      const { localQueries, warnings } = await ask(http.url, env);
      expect(localQueries).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(reason);
    }
    // Refused before embedding, so a mismatch never makes the server load.
    expect(serverQueries).toEqual([]);
  });

  it("falls back, warning once, when there is no usable server", async () => {
    const vector = new Array(8).fill(0.5);
    const identity = (
      (await (
        await fetch(`${http.url}/embed`, {
          method: "POST",
          body: JSON.stringify({ query: "x", embedding: {} }),
        })
      ).json()) as { embedding: Record<string, unknown> }
    ).embedding;
    const json = (payload: unknown): Promise<string> =>
      serve((_, res) => res.end(JSON.stringify(payload)));
    let redirected = 0;
    const target = await serve((_, res) => {
      redirected++;
      res.end();
    });
    const cases: [string, string][] = [
      ["http://127.0.0.1:1", "ECONNREFUSED"],
      ["127.0.0.1:8181", "not an http(s) URL"],
      ["file:///tmp", "not an http(s) URL"],
      [await serve(() => {}), "no answer within 200 ms"],
      [await serve((_, res) => void res.write("{")), "no answer within 200 ms"],
      [await serve((_, res) => res.writeHead(404).end()), "HTTP 404"], // an older qkb
      [await serve((_, res) => res.writeHead(307, { location: target }).end()), "HTTP 307"],
      [await serve((req) => req.socket.destroy()), "ECONNRESET"],
      [await serve((_, res) => res.end("<html>")), "not a qkb server"],
      [await serve((_, res) => res.end("a".repeat(2 * 1024 * 1024))), "not a qkb server"],
      [await json(null), "not a qkb server"],
      [await json([vector]), "not a qkb server"],
      [await json({ embedding: { ...identity, version: "0.0.1" }, vector }), "different version"],
      [await json({ embedding: identity }), "no usable vector"],
      [await json({ embedding: identity, vector: vector.slice(1) }), "no usable vector"],
      [await json({ embedding: identity, vector: [...vector.slice(1), "1"] }), "no usable vector"],
    ];
    for (const [url, reason] of cases) {
      const { localQueries, warnings } = await ask(url);
      expect(localQueries).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(reason);
    }
    expect(redirected).toBe(0);
  });

  it("gives up on a connection that never opens, without echoing the URL", async () => {
    const cfg = baseCfg({ QKB_SERVER_URL: "http://user:secret@127.0.0.1:1" });
    const local = new CountingProvider(8);
    const warnings: string[] = [];
    // 0 ms fires before any connection can open; no unroutable address needed.
    const provider = viaServer(local, cfg, {
      onWarning: (m) => warnings.push(m),
      connectTimeoutMs: 0,
    });
    await provider.embedQuery("traefik");
    expect(local.queries).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("secret");
  });

  it("leaves no timer behind when the URL's credentials cannot be decoded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { localQueries, warnings } = await ask("http://user:%zz@127.0.0.1:1");
      expect(localQueries).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0); // it would delay the process's exit
    } finally {
      vi.useRealTimers();
    }
  });

  it("POST /embed does not embed for a client that left before its turn", async () => {
    const identity = (await (
      await fetch(`${http.url}/embed`, {
        method: "POST",
        body: JSON.stringify({ query: "x", embedding: {} }),
      })
    ).json()) as { embedding: Record<string, unknown> };
    const embedded: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.provider.embedQuery = async (q) => {
      embedded.push(q);
      await held;
      return new Array(8).fill(0.5);
    };
    let gone = 0;
    http.server.on("connection", (socket) => socket.on("close", () => gone++));
    const post = (query: string) => {
      const req = request(`${http.url}/embed`, { method: "POST", agent: false });
      const status = new Promise<number | undefined>((resolve) => {
        req.on("response", (res) => resolve(res.resume().statusCode));
        req.on("error", () => resolve(undefined));
      });
      req.end(JSON.stringify({ query, embedding: identity.embedding }));
      return { req, status };
    };
    const arrived = (n: number) => vi.waitFor(() => expect(requests).toBe(n));
    let requests = 0;
    http.server.on("request", (req) => req.on("end", () => requests++));

    const first = post("first");
    await vi.waitFor(() => expect(embedded).toEqual(["first"]));
    const left = post("left");
    await arrived(2);
    const last = post("last");
    await arrived(3);
    left.req.destroy();
    await vi.waitFor(() => expect(gone).toBe(1));
    release();
    expect(await Promise.all([first.status, left.status, last.status])).toEqual([
      200,
      undefined,
      200,
    ]);
    expect(embedded).toEqual(["first", "last"]);
  });

  it("POST /embed keeps the Origin check, bounds its input and rejects junk", async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${http.url}/embed`, { method: "POST", body, headers });
    const ok = JSON.stringify({ query: "x", embedding: {} });
    expect((await post(ok, { origin: "https://evil.example.com" })).status).toBe(403);
    const long = JSON.stringify({ query: "a".repeat(MAX_EMBED_BODY_BYTES), embedding: {} });
    expect((await post(long)).status).toBe(413);
    for (const junk of ["{not json", "null", "[]", '{"query":1,"embedding":{}}', '{"query":"x"}']) {
      expect((await post(junk)).status).toBe(400);
    }
    expect((await fetch(`${http.url}/embed`)).status).toBe(404);
    expect(serverQueries).toEqual([]);
  });

  it("prints the same results in every format; keyword search never asks", async () => {
    const vault = join(tmpPath, "vault");
    mkdirSync(vault);
    for (let i = 1; i <= 5; i++) {
      writeFileSync(
        join(vault, `n${i}.md`),
        `---\nid: f47ac10b-58cc-4372-a567-0e02b2c3d40${i}\n---\n\nNote ${i} about traefik.\n`,
      );
    }
    const dbPath = join(tmpPath, "cli.db");
    const cfg = baseCfg({ QKB_VAULT_PATH: vault, QKB_DB_PATH: dbPath });
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    await ingestVault(conn, cfg, { provider: new FakeProvider(cfg.embeddingDim) });
    conn.close();
    vi.stubEnv("QKB_CONFIG", join(tmpPath, "missing.yaml"));
    vi.stubEnv("QKB_VAULT_PATH", vault);
    vi.stubEnv("QKB_DB_PATH", dbPath);
    vi.stubEnv("QKB_EMBEDDING_PROVIDER", "fake");
    vi.stubEnv("QKB_EMBEDDING_DIM", "8");

    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
    const run = async (url: string, args: string[]): Promise<string> => {
      vi.stubEnv("QKB_SERVER_URL", url);
      out.length = 0;
      await createProgram().parseAsync(["node", "qkb", ...args]);
      return out.join("\n");
    };
    for (const cmd of ["search", "vsearch", "query"]) {
      for (const format of [[], ["--json"], ["--files"]]) {
        const args = [cmd, "traefik", ...format];
        const before = await run("", args);
        serverQueries.length = 0;
        const after = await run(http.url, args);
        expect(before).not.toBe("");
        expect(after).toBe(before);
        expect(serverQueries).toEqual(cmd === "search" ? [] : ["traefik"]);
      }
    }
    expect(err).toEqual([]);
  });
});
