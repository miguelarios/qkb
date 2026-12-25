import { availableParallelism, cpus } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlamaProvider } from "../../src/embed/llama.js";
import type { sharedLlama } from "../../src/embed/runtime.js";
import { LlamaExpander } from "../../src/llm/expand.js";
import { LlamaReranker } from "../../src/llm/rerank.js";

// No native code, model or network: node-llama-cpp, the CPU count and the
// model download are all faked.
const { getLlama } = vi.hoisted(() => ({ getLlama: vi.fn() }));
vi.mock("node-llama-cpp", () => ({ getLlama, LlamaChatSession: class {} }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: vi.fn(() => 4),
  cpus: vi.fn(() => new Array(4).fill({})),
}));
vi.mock("../../src/embed/models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/embed/models.js")>()),
  ensureModel: async () => "/unused/model.gguf",
}));

interface FakeLlama {
  gpu: false | "metal";
  maxThreads: number;
  loadModel: () => Promise<unknown>;
  createGrammar: () => Promise<unknown>;
  dispose: () => Promise<void>;
}

function fakeLlama(over: Partial<FakeLlama> = {}): FakeLlama {
  const context = {
    getEmbeddingFor: async () => ({ vector: [1, 0] }),
    rankAll: async (_q: string, docs: string[]) => docs.map(() => 0.5),
    getSequence: () => ({}),
    dispose: vi.fn(async () => undefined),
  };
  return {
    gpu: false,
    maxThreads: 4,
    loadModel: vi.fn(async () => ({
      trainContextSize: 2048,
      tokenize: (t: string) => [...t].map((_, i) => i),
      detokenize: () => "",
      createEmbeddingContext: async () => context,
      createRankingContext: async () => context,
      createContext: async () => context,
      dispose: vi.fn(async () => undefined),
    })),
    createGrammar: async () => ({}),
    dispose: vi.fn(async () => undefined),
    ...over,
  };
}

/** A fresh, un-memoised copy of the helper. */
async function freshSharedLlama(): Promise<typeof sharedLlama> {
  vi.resetModules();
  return (await import("../../src/embed/runtime.js")).sharedLlama;
}

beforeEach(() => {
  getLlama.mockReset();
});

describe("sharedLlama", () => {
  it.each([
    // CPUs usable by this process, CPUs in the machine, node-llama-cpp's own
    // limit, expected. The whole machine: one core stays free.
    [4, 4, 4, 3],
    [8, 8, 8, 7],
    [2, 2, 4, 1],
    [1, 1, 4, 1],
    // limited by pinning or a container quota: all that was given
    [3, 4, 4, 3],
    [2, 4, 4, 2],
    [1, 4, 4, 1],
    // hyperthreads or efficiency cores: never above what it picked itself
    [16, 16, 8, 8],
    [12, 16, 8, 8],
  ])("%i of %i CPUs usable, own limit %i: %i threads", async (usable, total, own, expected) => {
    vi.mocked(availableParallelism).mockReturnValue(usable);
    vi.mocked(cpus).mockReturnValue(new Array(total).fill({}));
    getLlama.mockResolvedValue(fakeLlama({ maxThreads: own }));
    const llama = await (await freshSharedLlama())();
    expect(llama.maxThreads).toBe(expected);
  });

  it("leaves a GPU build's unlimited setting (0) alone", async () => {
    getLlama.mockResolvedValue(fakeLlama({ gpu: "metal", maxThreads: 0 }));
    const llama = await (await freshSharedLlama())();
    expect(llama.maxThreads).toBe(0);
  });

  it("retries after a failed load, and shares the load that works", async () => {
    getLlama.mockRejectedValueOnce(new Error("no binary")).mockResolvedValue(fakeLlama());
    const shared = await freshSharedLlama();
    await expect(shared()).rejects.toThrow("no binary");
    const [a, b] = await Promise.all([shared(), shared()]);
    expect(a).toBe(b);
    expect(getLlama).toHaveBeenCalledTimes(2);
  });

  it("is one instance for embedder, reranker and expander, and outlives each of them", async () => {
    const llama = fakeLlama();
    getLlama.mockImplementation(async () => llama);
    const embedder = new LlamaProvider("org/repo", "e.gguf", "/unused", 2);
    const reranker = new LlamaReranker("org/repo", "r.gguf", "/unused");
    const expander = new LlamaExpander("org/repo", "x.gguf", "/unused", 4);
    await Promise.all([
      embedder.embed(["a"]),
      reranker.rank("q", ["a"]),
      // The fake session cannot prompt: loading is all this needs.
      expander.expand("q").catch(() => undefined),
    ]);
    expect(llama.loadModel).toHaveBeenCalledTimes(3);
    expect(getLlama).toHaveBeenCalledTimes(1);

    await reranker.close();
    await expander.close();
    embedder.close();
    expect(llama.dispose).not.toHaveBeenCalled();
  });
});
