import { availableParallelism, cpus } from "node:os";
import type { Llama } from "node-llama-cpp";

let shared: Promise<Llama> | undefined;
/** Set once the instance is loaded, when its thread budget can change. */
let setBudget: ((all: boolean) => void) | undefined;
let creating = 0;
let evaluating = 0;
let minRerankThreads: number | undefined;

/**
 * The one node-llama-cpp instance every local model in this process uses.
 *
 * Shared because each `getLlama()` call returns an instance with its own
 * thread budget: with one per model, an embed during a rerank runs twice as
 * many threads as there are cores. Within one instance, contexts that are
 * busy at the same time split the budget, and a lone one gets all of it.
 *
 * On CPU the budget is every CPU this process may use (node-llama-cpp's own
 * default ignores pinning and container limits), but never more than that
 * default. `fitThreads` takes one away while other programs are busy. GPU
 * builds (no limit) are left alone.
 *
 * Never dispose the instance: other models may be using it. Disposing a
 * model or context frees its memory. The memo is cleared on failure so a
 * failed load can be retried. `build: "never"` makes a missing llama.cpp binary
 * an error instead of a download and compile; it has no effect once loaded.
 */
export function sharedLlama(build?: "never"): Promise<Llama> {
  shared ??= (async () => {
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama(build && { build });
    if (llama.gpu === false) {
      // Empty where a sandbox hides the CPU list.
      const total = cpus().length || availableParallelism();
      const most = Math.max(1, Math.min(llama.maxThreads, availableParallelism()));
      // One core of the whole machine free. A process limited to some of the
      // CPUs already leaves the others free.
      const least = Math.max(1, Math.min(most, total - 1));
      llama.maxThreads = most;
      minRerankThreads = least;
      const busy = least < most ? busyDetector() : () => false;
      setBudget = (all) => {
        const leaveOne = busy();
        // While calls overlap, one thread more than any of them can hold: a
        // query embed then starts at once instead of waiting seconds for the
        // candidate being reranked.
        if (evaluating > 1 && !all) llama.maxThreads = most + 1;
        else llama.maxThreads = leaveOne && !all ? least : most;
      };
    }
    return llama;
  })().catch((e: unknown) => {
    shared = undefined;
    throw e;
  });
  return shared;
}

/**
 * Call before each evaluation (one text, one candidate, one token): picks the
 * number of threads it runs on.
 *
 * llama.cpp's threads busy-wait for each other at every step, so with a thread
 * on every core, any other busy program stalls all of them (10x and more).
 * Leaving one core free prevents that but costs a fifth of the throughput on
 * an otherwise idle 4-core machine, so it is done only while something else is
 * busy. The thread count does not change the results.
 */
export function fitThreads(): void {
  setBudget?.(creating > 0);
}

/** Runs one model call. Calls of different models may overlap: they then share
 * the budget as described in `sharedLlama` and `rerankThreads`. */
export async function evaluate<T>(run: () => Promise<T>): Promise<T> {
  evaluating++;
  try {
    fitThreads();
    return await run();
  } finally {
    evaluating--;
    fitThreads(); // a longer call may still be running: no extra thread for it
  }
}

/**
 * The `threads` option for the reranker's context. An evaluation keeps the
 * threads it starts with, and a candidate takes seconds: without a minimum, one
 * that starts during a 30 ms query embed would run on a single thread to its
 * end. With it, the candidate waits for the embed. The budget is never below
 * this minimum, so the wait always ends.
 *
 * The cast: a ranking context hands `threads` to `createContext`, which takes
 * this form, but its own type only names the number.
 */
export function rerankThreads(): number | undefined {
  if (minRerankThreads === undefined) return undefined;
  return { ideal: MAX_RERANK_THREADS, min: minRerankThreads } as unknown as number;
}

/** node-llama-cpp's default for a ranking context. */
const MAX_RERANK_THREADS = 6;

/** Creates a context with the full budget in place: the budget at creation is
 * the most threads a context will ever use. */
export async function withAllThreads<T>(create: () => Promise<T>): Promise<T> {
  creating++;
  setBudget?.(true);
  try {
    return await create();
  } finally {
    creating--;
  }
}

/** CPU time (ms) used so far by everything on the machine but this process.
 * In a container `cpus()` still covers the whole host, as it should here. */
function otherCpuTime(): number {
  const own = process.cpuUsage();
  let used = -(own.user + own.system) / 1000;
  for (const { times } of cpus()) used += times.user + times.nice + times.sys + times.irq;
  return used;
}

/** Cores' worth of other work that counts as busy. Below this, a thread on
 * every core is still at least as fast. */
const BUSY_CORES = 0.3;
/** CPU times advance in steps of about 10 ms: shorter spans say too little. */
const MIN_SPAN_MS = 250;
/** Averaged over longer than this, a program that just started is missed. */
const MAX_SPAN_MS = 10_000;
/** How long the machine must stay quiet before the last core is used. */
const QUIET_MS = 2000;

/**
 * Tells whether other programs keep the CPU busy, from the CPU time they used
 * since it was last asked (no timer, so nothing keeps the process alive).
 * "Busy" also when it can't tell: at first, after a long pause, or when the
 * counters make no sense (other programs used less than nothing).
 */
export function busyDetector(
  otherMs: () => number = otherCpuTime,
  now: () => number = () => performance.now(),
): () => boolean {
  let at = now();
  let used = otherMs();
  let quietMs = 0;
  return () => {
    const span = now() - at;
    if (span >= MIN_SPAN_MS) {
      const before = used;
      at += span;
      used = otherMs();
      const quiet = span <= MAX_SPAN_MS && Math.abs(used - before) < BUSY_CORES * span;
      quietMs = quiet ? quietMs + span : 0;
    }
    return quietMs < QUIET_MS;
  };
}
