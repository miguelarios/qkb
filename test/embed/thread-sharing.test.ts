import { cpus } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadsSplitter } from "../../node_modules/node-llama-cpp/dist/utils/ThreadsSplitter.js";

// The real thread bookkeeping of node-llama-cpp (plain JavaScript, no native
// code or model) under a fake instance, on a quiet machine.
const { getLlama } = vi.hoisted(() => ({ getLlama: vi.fn() }));
vi.mock("node-llama-cpp", () => ({ getLlama }));
const machine = vi.hoisted(() => ({ usable: 4, total: 4 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => machine.usable,
  cpus: vi.fn(() =>
    new Array(machine.total).fill({ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }),
  ),
}));

interface Threads {
  ideal: number;
  min?: number;
}

/** The two contexts of an embed and a rerank, created and driven the way
 * node-llama-cpp does it. `start` takes threads for one evaluation and returns
 * how many it got; the evaluation runs until `end`. */
async function setUp(usable: number, total: number) {
  Object.assign(machine, { usable, total });
  const splitter = new ThreadsSplitter(4);
  const llama = {
    gpu: false,
    get maxThreads() {
      return splitter.maxThreads;
    },
    set maxThreads(n: number) {
      splitter.maxThreads = n;
    },
  };
  getLlama.mockResolvedValue(llama);
  vi.resetModules();
  const { sharedLlama, evaluate, rerankThreads } = await import("../../src/embed/runtime.js");
  await sharedLlama();
  const context = ({ ideal, min = 1 }: Threads) => {
    const wanted = splitter.normalizeThreadsValue(ideal);
    const least = Math.max(1, splitter.normalizeThreadsValue(min));
    let end = () => {};
    return {
      start: () =>
        new Promise<number>((got) => {
          void evaluate(async () => {
            const consumer = splitter.createConsumer(wanted, least);
            const [threads, handle] = await consumer.getAllocationToConsume();
            const ended = new Promise<void>((r) => {
              end = r;
            });
            got(threads);
            await ended;
            handle.dispose();
            consumer.dispose();
          });
        }),
      end: async () => {
        end();
        await new Promise((r) => setImmediate(r));
      },
    };
  };
  return {
    llama,
    embed: context({ ideal: 6 }),
    rerank: context(rerankThreads() as unknown as Threads),
  };
}

let now = 0;
beforeEach(() => {
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.mocked(cpus).mockClear();
});

describe("an embed and a rerank at the same time", () => {
  it("the embed starts at once, though the rerank has every core", async () => {
    const { embed, rerank } = await setUp(4, 4);
    now = 3000;
    expect(await rerank.start()).toBe(4);
    expect(await embed.start()).toBe(1);
    await embed.end();
    await rerank.end();
  });

  it("the extra thread is only there while they overlap", async () => {
    const { embed, rerank, llama } = await setUp(4, 4);
    await rerank.start();
    expect(llama.maxThreads).toBe(3); // can't tell yet if the machine is quiet
    await embed.start();
    expect(llama.maxThreads).toBe(5);
    await embed.end();
    expect(llama.maxThreads).toBe(3);
    await rerank.end();
  });

  it("a candidate waits for a running embed rather than starting on what it left", async () => {
    const { embed, rerank } = await setUp(4, 4);
    now = 3000;
    expect(await embed.start()).toBe(4);
    const threads = rerank.start();
    await embed.end();
    expect(await threads).toBeGreaterThanOrEqual(3);
    await rerank.end();
  });

  it.each([
    [1, 1],
    [2, 2],
    [1, 4],
    [2, 4],
    [3, 4],
    [4, 4],
    [8, 8],
  ])("%i of %i CPUs: neither ever waits for good", async (usable, total) => {
    const { embed, rerank } = await setUp(usable, total);
    for (let i = 0; i < 20; i++) {
      now += i * 100;
      const [a, b] = i % 2 ? [embed, rerank] : [rerank, embed];
      const first = a.start();
      const second = b.start();
      expect(await first).toBeGreaterThan(0);
      await a.end();
      expect(await second).toBeGreaterThan(0);
      // While a candidate is being scored, an embed never has to wait.
      if (a === embed) expect(await embed.start()).toBeGreaterThan(0);
      await b.end();
      await a.end();
    }
  });
});
