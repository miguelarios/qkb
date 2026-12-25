import { availableParallelism, cpus } from "node:os";
import type { Llama } from "node-llama-cpp";

let shared: Promise<Llama> | undefined;

/**
 * The one node-llama-cpp instance every local model in this process uses.
 *
 * Shared because each `getLlama()` call returns an instance with its own
 * thread budget: with one per model, an embed during a rerank runs twice as
 * many threads as there are cores. Within one instance, contexts that are
 * busy at the same time split the budget, and a lone one gets all of it.
 *
 * On CPU the budget leaves one core free. llama.cpp's threads busy-wait for
 * each other at every step, so with a thread on every core, any other busy
 * process stalls all of them (10x and more). The price is about a fifth of
 * the embedding throughput on an otherwise idle 4-core machine.
 *
 * When this process was given only some of the machine's CPUs (pinning, a
 * container limit), it uses all of those: the limit already leaves cores for
 * others, and giving up one of two costs a third of the throughput. (Node 20
 * reports pinning but not container limits, so there it leaves one core free.)
 * node-llama-cpp's own default ignores such limits. It stays the upper bound,
 * and GPU builds (no limit) are left alone.
 *
 * Never dispose the instance: other models may be using it. Disposing a
 * model or context frees its memory. The memo is cleared on failure so a
 * failed load can be retried.
 */
export function sharedLlama(): Promise<Llama> {
  shared ??= (async () => {
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama();
    if (llama.gpu === false) {
      const usable = availableParallelism();
      const budget = usable < cpus().length ? usable : usable - 1;
      llama.maxThreads = Math.max(1, Math.min(llama.maxThreads, budget));
    }
    return llama;
  })().catch((e: unknown) => {
    shared = undefined;
    throw e;
  });
  return shared;
}
