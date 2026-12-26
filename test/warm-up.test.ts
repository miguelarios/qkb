import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { connect } from "../src/db/schema.js";
import { FakeProvider } from "../src/embed/fake.js";
import { type LlamaEmbeddingContextLike, LlamaProvider } from "../src/embed/llama.js";
import * as embedProvider from "../src/embed/provider.js";
import { ingestVault } from "../src/ingest/pipeline.js";
import { createContext, runHttpServer, warmUpModel } from "../src/server/mcp.js";

// Loading the embedding model when the HTTP server starts, so the first
// search doesn't wait for it.

vi.mock("../src/embed/provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/embed/provider.js")>();
  return { ...actual, getProvider: vi.fn(actual.getProvider) };
});

const { getLlamaMock } = vi.hoisted(() => ({ getLlamaMock: vi.fn() }));
vi.mock("node-llama-cpp", () => ({ getLlama: getLlamaMock }));

const FILE = "embeddinggemma-300M-Q8_0.gguf";
const DIM = 8;

const CONTEXT: LlamaEmbeddingContextLike = {
  contextSize: 2048,
  tokenize: () => [1],
  detokenize: () => "",
  getEmbeddingFor: async () => ({ vector: Array(DIM).fill(0.5) }),
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qkb-warm-"));
  getLlamaMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("LlamaProvider.warmUp", () => {
  it("shares its load with a query that arrives meanwhile, and with later ones", async () => {
    writeFileSync(join(dir, FILE), "");
    let finish: (c: LlamaEmbeddingContextLike) => void = () => {};
    const contextLoader = vi.fn(
      () => new Promise<LlamaEmbeddingContextLike>((resolve) => (finish = resolve)),
    );
    const p = new LlamaProvider("unused/repo", FILE, dir, DIM, { contextLoader });

    const warm = p.warmUp();
    const query = p.embedQuery("a");
    finish(CONTEXT);
    await warm;
    expect(await query).toEqual(Array(DIM).fill(0.5));
    await p.embedQuery("b");
    await p.warmUp();
    expect(contextLoader).toHaveBeenCalledTimes(1);
  });

  it("does not start a second load when a query is already loading the model", async () => {
    writeFileSync(join(dir, FILE), "");
    const contextLoader = vi.fn(async () => CONTEXT);
    const p = new LlamaProvider("unused/repo", FILE, dir, DIM, { contextLoader });
    await Promise.all([p.embedQuery("a"), Promise.resolve().then(() => p.warmUp())]);
    expect(contextLoader).toHaveBeenCalledTimes(1);
  });

  it("swallows a failed load; a waiting query loads again and gets its own error", async () => {
    writeFileSync(join(dir, FILE), "");
    let loads = 0;
    const contextLoader = async () => {
      loads++;
      if (loads < 3) throw new Error(`corrupt model, load ${loads}`);
      return CONTEXT;
    };
    const p = new LlamaProvider("unused/repo", FILE, dir, DIM, { contextLoader });

    const warm = p.warmUp();
    await expect(p.embedQuery("a")).rejects.toThrow("corrupt model, load 2");
    await expect(warm).resolves.toBeUndefined();
    expect(await p.embedQuery("a")).toHaveLength(DIM);
  });

  it("does nothing, and downloads nothing, when the model file is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const p = new LlamaProvider("unused/repo", FILE, dir, DIM);
    await p.warmUp();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getLlamaMock).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never lets node-llama-cpp fetch and compile llama.cpp; the query after it may", async () => {
    writeFileSync(join(dir, FILE), "");
    getLlamaMock.mockRejectedValue(new Error("no binary"));
    const p = new LlamaProvider("unused/repo", FILE, dir, DIM);
    await p.warmUp();
    expect(getLlamaMock.mock.calls).toEqual([[{ build: "never" }]]);
    await expect(p.embedQuery("a")).rejects.toThrow("no binary");
    expect(getLlamaMock.mock.calls[1]).toEqual([undefined]);
  });
});

describe("warming up at server start", () => {
  class WarmableProvider extends FakeProvider {
    warmUp = vi.fn(async () => {});
  }

  function makeCfg(): Config {
    const cfg = loadConfig("/nonexistent/qkb-test-config.yaml", {});
    cfg.vaultPath = join(dir, "vault");
    cfg.dbPath = join(dir, "qkb.db");
    cfg.embeddingProvider = "fake";
    cfg.embeddingDim = DIM;
    mkdirSync(cfg.vaultPath);
    writeFileSync(
      join(cfg.vaultPath, "a.md"),
      "---\nid: f47ac10b-58cc-4372-a567-0e02b2c3d401\n---\n\nRenewing traefik certificates.\n",
    );
    return cfg;
  }

  async function seed(cfg: Config, provider: FakeProvider | null): Promise<void> {
    const conn = connect(cfg.dbPath, cfg.embeddingDim);
    await ingestVault(conn, cfg, { provider });
    conn.close();
  }

  function useProvider(): WarmableProvider {
    const provider = new WarmableProvider(DIM);
    vi.mocked(embedProvider.getProvider).mockResolvedValueOnce(provider);
    return provider;
  }

  it("warms up only an index that has been embedded, and never throws", async () => {
    const cfg = makeCfg();
    await seed(cfg, null);
    const provider = useProvider();
    const ctx = await createContext(cfg);
    await warmUpModel(ctx);
    expect(provider.warmUp).not.toHaveBeenCalled();

    await seed(cfg, new FakeProvider(DIM));
    await warmUpModel(ctx);
    expect(provider.warmUp).toHaveBeenCalledTimes(1);

    provider.warmUp.mockRejectedValueOnce(new Error("boom"));
    await expect(warmUpModel(ctx)).resolves.toBeUndefined();
    ctx.close();
    await expect(warmUpModel(ctx)).resolves.toBeUndefined();
  });

  it("the HTTP server warms up after it is listening, not before", async () => {
    const cfg = makeCfg();
    await seed(cfg, new FakeProvider(DIM));
    vi.stubEnv("QKB_CONFIG", "/nonexistent/qkb-test-config.yaml");
    vi.stubEnv("QKB_DB_PATH", cfg.dbPath);
    vi.stubEnv("QKB_VAULT_PATH", cfg.vaultPath);
    const events: string[] = [];
    const provider = useProvider();
    provider.warmUp.mockImplementation(async () => void events.push("warm-up"));
    const log = vi.spyOn(console, "error").mockImplementation((m) => {
      if (String(m).includes("listening")) events.push("listening");
    });
    const served = runHttpServer({ port: 0 });
    try {
      await vi.waitFor(() => expect(events).toContain("warm-up"), 5000);
      expect(events).toEqual(["listening", "warm-up"]);
    } finally {
      process.emit("SIGTERM");
      await served;
      log.mockRestore();
    }
  });
});
