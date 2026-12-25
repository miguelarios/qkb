import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { Storage } from "../src/db/storage.js";
import { FakeProvider } from "../src/embed/fake.js";
import { ingestVault } from "../src/ingest/pipeline.js";
import { FakeExpander } from "../src/llm/expand.js";
import { FakeReranker } from "../src/llm/rerank.js";
import { originAllowed, type RunningHttpServer, startHttpServer } from "../src/server/http.js";
import { createContext, type QkbContext } from "../src/server/mcp.js";

// Streamable HTTP transport (#21): a real HTTP listener on an ephemeral
// loopback port, driven by the SDK's own HTTP client — no mocks between the
// client and the tool bodies.

const ID1 = "f47ac10b-58cc-4372-a567-0e02b2c3d401";

function makeCfg(tmpPath: string): Config {
  const vault = join(tmpPath, "vault");
  mkdirSync(vault, { recursive: true });
  const cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
  cfg.vaultPath = vault;
  cfg.dbPath = join(tmpPath, "qkb.db");
  cfg.embeddingProvider = "fake";
  cfg.embeddingDim = 8;
  cfg.rerankProvider = "fake";
  cfg.expansionProvider = "fake";
  return cfg;
}

async function seed(cfg: Config): Promise<void> {
  writeFileSync(
    join(cfg.vaultPath, "a.md"),
    `---\nid: ${ID1}\ncontext: homelab-traefik\ncreated: 2026-01-01\n---\n\nRenewing traefik certificates.\n`,
  );
  const conn = connect(cfg.dbPath, cfg.embeddingDim);
  await ingestVault(conn, cfg, { provider: new FakeProvider(cfg.embeddingDim) });
  conn.close();
}

async function connectClient(url: string): Promise<Client> {
  const client = new Client({ name: "http-test-client", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  return JSON.parse(content[0]?.text ?? "null");
}

describe("MCP over Streamable HTTP", () => {
  let tmpPath: string;
  let ctx: QkbContext;
  let http: RunningHttpServer;

  beforeEach(async () => {
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-http-"));
    const cfg = makeCfg(tmpPath);
    await seed(cfg);
    ctx = await createContext(cfg);
    http = await startHttpServer(ctx, { host: "127.0.0.1", port: 0, allowedOrigins: [] });
  });

  afterEach(async () => {
    await http.close();
    ctx.close();
    rmSync(tmpPath, { recursive: true, force: true });
  });

  it("initializes, lists tools, and answers a search", async () => {
    const client = await connectClient(http.url);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get", "search", "status"]);

    const out = await call(client, "search", { query: "traefik" });
    expect(out.result[0].document_id).toBe(ID1);
    expect(out.result[0].vault).toBe("Notes");

    const status = await call(client, "status");
    expect(status.documents).toBe(1);
    expect(status.vaults).toEqual([{ name: "Notes", documents: 1, include_by_default: true }]);
    await client.close();
  });

  it("serves protocol revision 2026-07-28 without a handshake or session", async () => {
    const client = new Client(
      { name: "http-test-client", version: "0.1.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`)));
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const out = await call(client, "search", { query: "traefik" });
    expect(out.result[0].document_id).toBe(ID1);
    await client.close();
  });

  it("answers a 2025-era initialize statelessly, with no session id", async () => {
    const res = await fetch(`${http.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "raw", version: "0" },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    // The stateless fallback answers as a one-message SSE stream.
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toContain('"protocolVersion":"2025-11-25"');
  });

  it("refuses a request body over 1 MiB", async () => {
    const res = await fetch(`${http.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x", pad: "a".repeat(1024 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("serves several independent clients from one process", async () => {
    const [a, b] = await Promise.all([connectClient(http.url), connectClient(http.url)]);
    const [ra, rb] = await Promise.all([
      call(a, "search", { query: "traefik" }),
      call(b, "get", { document_id: ID1.slice(0, 8) }),
    ]);
    expect(ra.result[0].document_id).toBe(ID1);
    expect(rb.document_id).toBe(ID1);
    await Promise.all([a.close(), b.close()]);
  });

  it("GET /health reports ok with the document count", async () => {
    const res = await fetch(`${http.url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", documents: 1 });
  });

  it("refuses a non-loopback browser Origin (DNS-rebinding guard)", async () => {
    const res = await fetch(`${http.url}/mcp`, {
      method: "POST",
      headers: {
        origin: "https://evil.example.com",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects GET /mcp (stateless: no standalone stream) and unknown paths", async () => {
    expect((await fetch(`${http.url}/mcp`)).status).toBe(405);
    expect((await fetch(`${http.url}/nope`)).status).toBe(404);
  });

  it("answers malformed JSON with a JSON-RPC parse error", async () => {
    const res = await fetch(`${http.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

/** Replace a model method so each call waits for `release()`; counts how many
 * calls are inside the model at once. */
function gate<A extends unknown[], R>(
  proto: Record<string, unknown>,
  method: string,
  result?: (...args: A) => R,
) {
  const real = proto[method] as (...args: A) => Promise<R>;
  const waiting: (() => void)[] = [];
  const seen = { started: 0, active: 0, maxActive: 0 };
  let open = false;
  vi.spyOn(proto as Record<string, (...args: A) => Promise<R>>, method).mockImplementation(
    async function (this: unknown, ...args: A) {
      seen.started++;
      seen.maxActive = Math.max(seen.maxActive, ++seen.active);
      try {
        if (open) await new Promise((r) => setImmediate(r));
        else await new Promise<void>((r) => waiting.push(r));
        return result ? result(...args) : await real.apply(this, args);
      } finally {
        seen.active--;
      }
    },
  );
  return {
    seen,
    release() {
      open = true;
      for (const r of waiting.splice(0)) r();
    },
  };
}

describe("concurrent tool calls", () => {
  let tmpPath: string;
  let ctx: QkbContext;
  let http: RunningHttpServer;
  let client: Client;
  const release: (() => void)[] = [];

  function hold(...args: Parameters<typeof gate>) {
    const g = gate(...args);
    release.push(g.release);
    return g;
  }
  const embedder = FakeProvider.prototype as unknown as Record<string, unknown>;
  const reranker = FakeReranker.prototype as unknown as Record<string, unknown>;
  const expander = FakeExpander.prototype as unknown as Record<string, unknown>;

  beforeEach(async () => {
    tmpPath = mkdtempSync(join(tmpdir(), "qkb-http-"));
    const cfg = makeCfg(tmpPath);
    await seed(cfg);
    ctx = await createContext(cfg);
    http = await startHttpServer(ctx, { host: "127.0.0.1", port: 0, allowedOrigins: [] });
    client = await connectClient(http.url);
  });

  afterEach(async () => {
    for (const r of release.splice(0)) r();
    await client.close();
    await http.close();
    await ctx.closeWhenIdle();
    vi.restoreAllMocks();
    rmSync(tmpPath, { recursive: true, force: true });
  });

  it.each([
    ["reranker", reranker, "rank", { rerank: true }],
    ["expander", expander, "expand", { expand: true }],
  ])("other calls finish while one waits on the %s", async (_name, proto, method, args) => {
    const model = hold(proto, method);
    let done = false;
    const slow = call(client, "search", { query: "traefik", ...args }).then((out) => {
      done = true;
      return out;
    });
    await vi.waitFor(() => expect(model.seen.active).toBe(1));

    expect((await call(client, "search", { query: "traefik" })).result[0].document_id).toBe(ID1);
    expect((await call(client, "get", { document_id: ID1 })).document_id).toBe(ID1);
    expect((await call(client, "status")).documents).toBe(1);
    expect((await fetch(`${http.url}/health`)).status).toBe(200);
    expect(done).toBe(false);

    model.release();
    expect((await slow).result[0].document_id).toBe(ID1);
  });

  it("a stalled embedder does not hold up get, status or /health", async () => {
    const model = hold(embedder, "embedQuery");
    const slow = call(client, "search", { query: "traefik" });
    await vi.waitFor(() => expect(model.seen.active).toBe(1));

    expect((await call(client, "get", { document_id: ID1 })).document_id).toBe(ID1);
    expect((await call(client, "status")).documents).toBe(1);
    expect(await (await fetch(`${http.url}/health`)).json()).toEqual({
      status: "ok",
      documents: 1,
    });

    model.release();
    expect((await slow).result[0].document_id).toBe(ID1);
  });

  it("never drives one model with two calls at once, and answers as if serial", async () => {
    const queries = ["traefik", "certificates", "renewing", "nothing"];
    const args = queries.map((query) => ({ query, rerank: true, expand: true }));
    const serial = [];
    for (const a of args) serial.push(await call(client, "search", a));

    const models = [hold(embedder, "embedQuery"), hold(expander, "expand"), hold(reranker, "rank")];
    for (const m of models) m.release();
    const jobs = [...args, ...args, ...args, ...args];
    const together = await Promise.all(jobs.map((a) => call(client, "search", a)));

    expect(together).toEqual([...serial, ...serial, ...serial, ...serial]);
    expect(models.map((m) => m.seen.maxActive)).toEqual([1, 1, 1]);
  });

  it("a model that throws falls back for its own call and frees the next one", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    let calls = 0;
    const model = hold(reranker, "rank", () => {
      if (++calls % 2 === 1) throw new Error("out of memory");
      return [1];
    });
    model.release();
    const out = await Promise.all(
      [1, 2, 3, 4].map(() => call(client, "search", { query: "traefik", rerank: true })),
    );
    expect(model.seen.started).toBe(4);
    for (const o of out) expect(o.result[0].document_id).toBe(ID1);
  });

  it("failed searches and clients that leave hold nothing up", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const args = { query: "traefik", rerank: true };
    const embed = vi
      .spyOn(FakeProvider.prototype, "embedQuery")
      .mockRejectedValue(new Error("connection refused"));
    const failed = await Promise.allSettled(
      [1, 2, 3, 4].map(() => client.callTool({ name: "search", arguments: args })),
    );
    expect(embed).toHaveBeenCalledTimes(4);
    for (const f of failed) expect(f).toMatchObject({ value: { isError: true } });
    embed.mockRestore();
    expect((await call(client, "search", args)).result[0].document_id).toBe(ID1);

    const ranking = hold(reranker, "rank");
    const leaver = await connectClient(http.url);
    const left = Promise.allSettled([1, 2, 3, 4].map(() => call(leaver, "search", args)));
    await vi.waitFor(() => expect(ranking.seen.active).toBe(1));
    await leaver.close();
    await left;
    ranking.release();
    expect((await call(client, "search", args)).result[0].document_id).toBe(ID1);
    await ctx.closeWhenIdle();
    expect(ranking.seen.active).toBe(0);
  });

  it("names a bad filter even when the embedder is down", async () => {
    const embed = vi
      .spyOn(FakeProvider.prototype, "embedQuery")
      .mockRejectedValue(new Error("connection refused"));
    const out = await call(client, "search", { query: "traefik", date_from: "notadate" });
    expect(out.error).toContain("date_from: unparseable date");
    expect(embed).not.toHaveBeenCalled();
  });

  it.each([
    ["at the same dimension", 0, true],
    ["at a new dimension", 8, true],
    ["at a new dimension, already finished", 8, false],
  ])("refuses searches that were waiting when a rebuild started %s", async (_n, extra, running) => {
    const model = hold(embedder, "embedQuery");
    // The filtered search reaches the vector table even while that is empty.
    const waiting = [{}, { context: "homelab-traefik" }].map((filter) =>
      call(client, "search", { query: "traefik", ...filter }),
    );
    await vi.waitFor(() => expect(model.seen.active).toBe(1));
    const dim = ctx.cfg.embeddingDim + extra;
    const writer = connect(ctx.cfg.dbPath, ctx.cfg.embeddingDim);
    const storage = new Storage(writer);
    storage.markIngestInProgress();
    storage.rebuildVectorIndex(dim);
    if (!running) storage.clearIngestInProgress();
    writer.close();
    model.release();
    const message = running ? "index rebuild in progress" : "embedding dimension changed";
    for (const out of await Promise.all(waiting)) expect(out.error).toContain(message);
  });

  it("searches queued for the embedder have not queried the index yet", async () => {
    const prepare = vi.spyOn(ctx.conn, "prepare");
    const model = hold(embedder, "embedQuery");
    const queued = [1, 2, 3, 4].map(() => call(client, "search", { query: "traefik" }));
    await vi.waitFor(() => expect(model.seen.active).toBe(1));
    await call(client, "status");
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("MATCH"))).toEqual([]);
    model.release();
    for (const out of await Promise.all(queued)) expect(out.result[0].document_id).toBe(ID1);
  });

  it("few reranking searches start at once, and they hold up no other search", async () => {
    const ranking = hold(reranker, "rank");
    const embedQuery = vi.spyOn(FakeProvider.prototype, "embedQuery");
    const slow = Array.from({ length: 8 }, () =>
      call(client, "search", { query: "traefik", rerank: true }),
    );
    await vi.waitFor(() => expect(embedQuery).toHaveBeenCalledTimes(3));
    expect((await call(client, "search", { query: "traefik" })).result[0].document_id).toBe(ID1);
    expect(embedQuery).toHaveBeenCalledTimes(4); // 3 reranking, 1 plain
    ranking.release();
    for (const out of await Promise.all(slow)) expect(out.result[0].document_id).toBe(ID1);
    expect(ranking.seen.started).toBe(8);
  });

  it("closeWhenIdle waits for calls in flight and calls that arrive meanwhile", async () => {
    const model = hold(reranker, "rank");
    const first = call(client, "search", { query: "traefik", rerank: true });
    await vi.waitFor(() => expect(model.seen.active).toBe(1));

    const closing = ctx.closeWhenIdle();
    let finishLate = () => {};
    const late = ctx.track(async () => {
      await new Promise<void>((r) => {
        finishLate = r;
      });
      return new Storage(ctx.conn).stats().documents;
    });
    model.release();
    expect((await first).result[0].document_id).toBe(ID1);
    expect(ctx.conn.open).toBe(true);
    finishLate();
    expect(await late).toBe(1);
    await closing;
    expect(ctx.conn.open).toBe(false);
  });
});

describe("originAllowed", () => {
  it("allows requests without an Origin (non-browser MCP clients)", () => {
    expect(originAllowed(undefined, [])).toBe(true);
  });

  it("allows loopback origins and configured ones, refuses others", () => {
    expect(originAllowed("http://localhost:3000", [])).toBe(true);
    expect(originAllowed("http://127.0.0.1:8181", [])).toBe(true);
    expect(originAllowed("http://[::1]:8181", [])).toBe(true);
    expect(originAllowed("https://notes.example.com", [])).toBe(false);
    expect(originAllowed("https://notes.example.com", ["https://notes.example.com"])).toBe(true);
    expect(originAllowed("https://anything.example.com", ["*"])).toBe(true);
    expect(originAllowed("not a url", [])).toBe(false);
  });
});
