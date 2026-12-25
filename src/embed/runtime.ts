import { availableParallelism } from "node:os";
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
 * `availableParallelism()` also respects CPU pinning, which node-llama-cpp's
 * own default does not. That default stays the upper limit, and GPU builds
 * (no limit) are left alone.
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
      llama.maxThreads = Math.max(1, Math.min(llama.maxThreads, availableParallelism() - 1));
    }
    return llama;
  })().catch((e: unknown) => {
    shared = undefined;
    throw e;
  });
  return shared;
}
