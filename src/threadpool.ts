/** How many blocking file operations qkb may have in flight.
 *
 * Node runs async file calls on libuv's thread pool, which it shares with
 * DNS lookups and node-llama-cpp's native calls (one pool thread each;
 * llama.cpp's compute threads are its own and are not sized by the pool). The
 * default of 4 threads caps how much reading ahead can gain on a network
 * vault, so the CLI entry point asks for more.
 */

/** Most files read, or folders listed, at once. */
const MAX_READS = 16;
const DEFAULT_POOL_SIZE = 4;

/** Node reads its own modules through the pool while loading an ES module
 * entry point in older releases, so the pool has its final size before any of
 * our code runs. Verified by blocking 18 threads: 22.18+ and 24.5+ start it
 * later; 20.x, 22.16, 23.x and 24.0 do not. */
function poolSizeCanStillChange(nodeVersion: string): boolean {
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  if (major === 22) return minor >= 18;
  if (major === 24) return minor >= 5;
  return major > 24;
}

/** Call first thing in the process entry point: the size is fixed once the
 * pool is first used. A value the user set is left alone. */
export function raiseThreadPoolSize(
  env: NodeJS.ProcessEnv = process.env,
  nodeVersion: string = process.versions.node,
): void {
  if (poolSizeCanStillChange(nodeVersion)) {
    env.UV_THREADPOOL_SIZE ??= String(MAX_READS + DEFAULT_POOL_SIZE);
  }
}

/** Reads to keep in flight: always fewer than the pool has threads, so a
 * file server that stops answering cannot take the last one. */
export function readLimit(env: NodeJS.ProcessEnv = process.env): number {
  const size = Number.parseInt(env.UV_THREADPOOL_SIZE ?? "", 10) || DEFAULT_POOL_SIZE;
  return Math.max(1, Math.min(MAX_READS, size - 1));
}
