import { availableParallelism, cpus } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlamaProvider } from "../../src/embed/llama.js";
import { busyDetector } from "../../src/embed/runtime.js";
import { LlamaExpander } from "../../src/llm/expand.js";
import { LlamaReranker } from "../../src/llm/rerank.js";

// No native code, model or network: node-llama-cpp, the CPU count and the
// model download are all faked.
const { getLlama, cores } = vi.hoisted(() => ({
  getLlama: vi.fn(),
  /** What `os.cpus()` reports after `user` ms of work on each core. */
  cores: (n: number, user = 0) =>
    new Array(n).fill({ model: "", speed: 0, times: { user, nice: 0, sys: 0, idle: 0, irq: 0 } }),
}));
vi.mock("node-llama-cpp", () => ({ getLlama, LlamaChatSession: class {} }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: vi.fn(() => 4),
  cpus: vi.fn(() => cores(4)),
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
    rank: async () => 0.5,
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
async function freshRuntime(): Promise<typeof import("../../src/embed/runtime.js")> {
  vi.resetModules();
  return import("../../src/embed/runtime.js");
}

beforeEach(() => {
  vi.restoreAllMocks();
  getLlama.mockReset();
  vi.mocked(availableParallelism).mockReturnValue(4);
  vi.mocked(cpus).mockReturnValue(cores(4));
});

describe("busyDetector", () => {
  /** Runs a detector over steps of [ms passed, cores others kept busy]. */
  function detect(steps: [number, number][]): boolean[] {
    let now = 0;
    let used = 0;
    const busy = busyDetector(
      () => used,
      () => now,
    );
    return steps.map(([ms, load]) => {
      now += ms;
      used += ms * load;
      return busy();
    });
  }

  it("is busy until the machine has been quiet for two seconds", () => {
    expect(
      detect([
        [0, 0],
        [1000, 0.1],
        [900, 0.1],
        [300, 0.1],
      ]),
    ).toEqual([true, true, true, false]);
  });

  it("turns busy at once, and quiet again only after two more quiet seconds", () => {
    expect(
      detect([
        [2000, 0],
        [250, 1],
        [1900, 0],
        [250, 0],
      ]),
    ).toEqual([false, true, true, false]);
  });

  it("gathers short steps until there is enough to go by", () => {
    const steps: [number, number][] = new Array(5).fill([50, 1]);
    expect(detect([[2000, 0], ...steps])).toEqual([false, false, false, false, false, true]);
  });

  it("is busy when it can't tell: after a long pause, or when the counters make no sense", () => {
    expect(
      detect([
        [2000, 0],
        [60_000, 0],
        [2000, 0],
        [1000, -1],
      ]),
    ).toEqual([false, true, false, true]);
  });
});

describe("sharedLlama", () => {
  it.each([
    // CPUs usable by this process, CPUs in the machine, node-llama-cpp's own
    // limit; expected on a quiet machine, and while something else is busy.
    [4, 4, 4, 4, 3],
    [8, 8, 8, 8, 7],
    [2, 2, 4, 2, 1],
    [1, 1, 4, 1, 1],
    // limited by pinning or a container quota: always all that was given
    [3, 4, 4, 3, 3],
    [2, 4, 4, 2, 2],
    [1, 4, 4, 1, 1],
    // hyperthreads or efficiency cores: never above what it picked itself
    [16, 16, 8, 8, 8],
    [12, 16, 8, 8, 8],
  ])(
    "%i of %i CPUs usable, own limit %i: %i threads, %i when busy",
    async (usable, total, own, quiet, busy) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      const use = vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
      vi.mocked(availableParallelism).mockReturnValue(usable);
      vi.mocked(cpus).mockReturnValue(cores(total));
      getLlama.mockResolvedValue(fakeLlama({ maxThreads: own }));
      const { sharedLlama, fitThreads, withAllThreads } = await freshRuntime();
      fitThreads(); // nothing loaded yet: no effect
      const llama = await sharedLlama();
      expect(llama.maxThreads).toBe(quiet);
      fitThreads(); // no telling yet
      expect(llama.maxThreads).toBe(busy);

      // Its own work, on every core, does not count as busy.
      clock.mockReturnValue(3000);
      vi.mocked(cpus).mockReturnValue(cores(total, 3000));
      use.mockReturnValue({ user: total * 3_000_000, system: 0 });
      fitThreads();
      expect(llama.maxThreads).toBe(quiet);

      // Others now use half of every core.
      clock.mockReturnValue(4000);
      vi.mocked(cpus).mockReturnValue(cores(total, 4000));
      use.mockReturnValue({ user: total * 3_500_000, system: 0 });
      fitThreads();
      expect(llama.maxThreads).toBe(busy);

      // A context keeps the budget it is created with as its maximum, so an
      // evaluation that starts meanwhile must not lower it.
      await withAllThreads(async () => {
        fitThreads();
        expect(llama.maxThreads).toBe(quiet);
      });
      fitThreads();
      expect(llama.maxThreads).toBe(busy);
    },
  );

  it("goes by the usable CPUs when the machine's cannot be listed", async () => {
    vi.mocked(cpus).mockReturnValue([]);
    getLlama.mockResolvedValue(fakeLlama());
    const { sharedLlama, fitThreads } = await freshRuntime();
    const llama = await sharedLlama();
    expect(llama.maxThreads).toBe(4);
    fitThreads(); // no telling yet
    expect(llama.maxThreads).toBe(3);
  });

  it("leaves a GPU build's unlimited setting (0) alone", async () => {
    getLlama.mockResolvedValue(fakeLlama({ gpu: "metal", maxThreads: 0 }));
    const { sharedLlama, fitThreads } = await freshRuntime();
    const llama = await sharedLlama();
    fitThreads();
    expect(llama.maxThreads).toBe(0);
  });

  it("retries after a failed load, and shares the load that works", async () => {
    getLlama.mockRejectedValueOnce(new Error("no binary")).mockResolvedValue(fakeLlama());
    const { sharedLlama: shared } = await freshRuntime();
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

    // Each evaluation asks again how many threads it may use.
    llama.maxThreads = 99;
    await embedder.embed(["b"]);
    expect(llama.maxThreads).toBe(3);
    llama.maxThreads = 99;
    await reranker.rank("q", ["b"]);
    expect(llama.maxThreads).toBe(3);

    await reranker.close();
    await expander.close();
    embedder.close();
    expect(llama.dispose).not.toHaveBeenCalled();
  });
});
