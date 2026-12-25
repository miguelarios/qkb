import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LlamaProvider } from "../src/embed/llama.js";
import { LlamaExpander } from "../src/llm/expand.js";
import { LlamaReranker } from "../src/llm/rerank.js";

// A stand-in for node-llama-cpp with 100 units of GPU memory: a model takes up
// to 30 but leaves 10 for its context, going by what is free when it loads,
// like `gpuLayers: "auto"`. A context fails when fewer than 10 are left.
const gpu = vi.hoisted(() => ({
  free: 100,
  loading: 0,
  maxLoading: 0,
  loaded: [] as string[],
  disposed: [] as string[],
  failContext: false,
  hold: null as Promise<void> | null,
}));
vi.mock("node-llama-cpp", () => {
  const tick = () => new Promise((r) => setImmediate(r));
  return {
    LlamaChatSession: class {
      resetChatHistory() {}
      async prompt() {
        return "lex: traefik proxy\n";
      }
    },
    getLlama: async () => ({
      createGrammar: async () => ({}),
      loadModel: async ({ modelPath }: { modelPath: string }) => {
        const name = modelPath.split("/").at(-1) as string;
        gpu.maxLoading = Math.max(gpu.maxLoading, ++gpu.loading);
        const size = Math.max(0, Math.min(30, gpu.free - 10));
        gpu.free -= size;
        await tick();
        await gpu.hold;
        const context = async () => {
          await tick();
          gpu.loading--;
          if (gpu.failContext || gpu.free < 10) throw new Error("no memory for the context");
          gpu.free -= 10;
          gpu.loaded.push(name);
          return {
            getEmbeddingFor: async () => ({ vector: [1, 0] }),
            rankAll: async (_q: string, docs: string[]) => docs.map(() => 1),
            getSequence: () => ({}),
            dispose: async () => {},
          };
        };
        return {
          trainContextSize: 2048,
          tokenize: (t: string) => t.split(" "),
          detokenize: (t: string[]) => t.join(" "),
          createEmbeddingContext: context,
          createRankingContext: context,
          createContext: context,
          dispose: async () => {
            gpu.free += size;
            gpu.disposed.push(name);
          },
        };
      },
    }),
  };
});

describe("loading the local models", () => {
  let dir: string;
  let embedder: LlamaProvider;
  let reranker: LlamaReranker;
  let expander: LlamaExpander;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qkb-load-"));
    for (const f of ["emb.gguf", "rank.gguf", "exp.gguf"]) writeFileSync(join(dir, f), "");
    Object.assign(gpu, { free: 100, loading: 0, maxLoading: 0, loaded: [], disposed: [] });
    Object.assign(gpu, { failContext: false, hold: null });
    embedder = new LlamaProvider("org/repo", "emb.gguf", dir, 2);
    reranker = new LlamaReranker("org/repo", "rank.gguf", dir);
    expander = new LlamaExpander("org/repo", "exp.gguf", dir, 3);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads one model and its context at a time, so all three fit", async () => {
    await Promise.all([
      embedder.embedQuery("traefik"),
      reranker.rank("traefik", ["a note"]),
      expander.expand("traefik"),
    ]);
    expect(gpu.maxLoading).toBe(1);
    expect([...gpu.loaded].sort()).toEqual(["emb.gguf", "exp.gguf", "rank.gguf"]);
  });

  it.each([
    ["embedder", () => embedder.embedQuery("traefik")],
    ["reranker", () => reranker.rank("traefik", ["a note"])],
    ["expander", () => expander.expand("traefik")],
  ])("frees the %s's model when its context fails, and loads it on a retry", async (_n, use) => {
    gpu.failContext = true;
    await expect(use()).rejects.toThrow("no memory for the context");
    expect(gpu.disposed).toHaveLength(1);
    expect(gpu.free).toBe(100);
    gpu.failContext = false;
    await use();
    expect(gpu.loaded).toHaveLength(1);
  });

  it("a loaded model answers while another one loads", async () => {
    await embedder.embedQuery("traefik");
    let finish = () => {};
    gpu.hold = new Promise((r) => {
      finish = r;
    });
    const ranked = reranker.rank("traefik", ["a note"]);
    await vi.waitFor(() => expect(gpu.loading).toBe(1));
    expect(await embedder.embedQuery("traefik")).toEqual([1, 0]);
    expect(gpu.loaded).toEqual(["emb.gguf"]);
    finish();
    expect(await ranked).toEqual([1]);
  });
});
