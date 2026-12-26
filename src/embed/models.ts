/**
 * GGUF model resolution for the `llama` embedding provider.
 *
 * QMD-style: models are fetched once from HuggingFace into a local cache
 * dir and reused forever after. The download goes to a `.part` file and is
 * renamed into place atomically so an interrupted download never leaves a
 * truncated GGUF for llama.cpp to choke on.
 *
 * Ported from `legacy/python/src/qkb/embed/models.py`.
 */
import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { Llama, LlamaModel } from "node-llama-cpp";
import { sharedLlama } from "./runtime.js";

export function ggufUrl(repo: string, filename: string): string {
  return `https://huggingface.co/${repo}/resolve/main/${filename}`;
}

/** Called as the download streams: `receivedBytes` is the running total,
 * `totalBytes` comes from the response `content-length` header (`null` when
 * the server doesn't send one). Fired once per chunk — throttling for
 * rendering is the consumer's job (see src/cli/progress.ts). */
export type DownloadProgressFn = (receivedBytes: number, totalBytes: number | null) => void;

export type FetchFn = (
  url: string,
  dest: string,
  onDownloadProgress?: DownloadProgressFn,
) => Promise<void>;

/** Streams `url` to `dest` via `fetchImpl` (defaults to the global `fetch`),
 * reporting progress to `onDownloadProgress` as chunks arrive. */
export async function download(
  url: string,
  dest: string,
  fetchImpl: typeof fetch = fetch,
  onDownloadProgress?: DownloadProgressFn,
): Promise<void> {
  let resp: Response;
  try {
    resp = await fetchImpl(url, { redirect: "follow" });
  } catch (e) {
    throw new Error(`model download failed for ${url}: ${e}`);
  }
  if (!resp.ok) {
    throw new Error(`model download failed for ${url}: HTTP ${resp.status} ${resp.statusText}`);
  }
  if (!resp.body) {
    throw new Error(`model download failed for ${url}: empty response body`);
  }
  const contentLength = resp.headers.get("content-length");
  const totalBytes =
    contentLength !== null && contentLength !== "" && Number.isFinite(Number(contentLength))
      ? Number(contentLength)
      : null;
  try {
    let receivedBytes = 0;
    const trackProgress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        // Best-effort only: this Transform sits inside the pipeline()
        // below, so an uncaught throw here would reject the whole
        // pipeline(), get wrapped as "model download failed" by the catch
        // below, and ensureModel()'s finally would then rm the still-good
        // .part file — a bug in the progress renderer must never look
        // indistinguishable from a real network failure and discard a
        // ~310MB download over it.
        try {
          onDownloadProgress?.(receivedBytes, totalBytes);
        } catch {
          // swallowed — see above.
        }
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(resp.body as NodeWebReadableStream<Uint8Array>),
      trackProgress,
      createWriteStream(dest),
    );
  } catch (e) {
    throw new Error(`model download failed for ${url}: ${e}`);
  }
}

/** Returns the local path of the GGUF, downloading it on first use.
 * `onDownloadProgress` (forwarded to `fetchFn`) is only invoked while an
 * actual download happens — never on a cache hit. */
export async function ensureModel(
  repo: string,
  filename: string,
  cacheDir: string,
  fetchFn: FetchFn = (url, dest, onDownloadProgress) =>
    download(url, dest, fetch, onDownloadProgress),
  onDownloadProgress?: DownloadProgressFn,
): Promise<string> {
  const target = join(cacheDir, filename);
  if (existsSync(target) && statSync(target).isFile()) {
    return target;
  }
  await mkdir(cacheDir, { recursive: true });
  const url = ggufUrl(repo, filename);
  process.stderr.write(`qkb: downloading model ${filename} to ${cacheDir} ...\n`);
  const tmp = `${target}.part`;
  try {
    await fetchFn(url, tmp, onDownloadProgress);
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
  process.stderr.write(`qkb: model cached at ${target}\n`);
  return target;
}

let lastLoad: Promise<unknown> = Promise.resolve();

/** Loads a GGUF and runs `setup` (its context, session, ...) on it, one load
 * at a time across the embedder, reranker and expander. `"auto"` sizes a model
 * against the GPU memory free at that moment, so a second model loading before
 * the first has its context would count the same memory twice. If `setup`
 * fails the model is freed again. A model that is already loaded never waits
 * here, and neither do downloads. `setup` must not load another model.
 * `build` is passed to `sharedLlama`. */
export function loadGguf<T>(
  modelPath: string,
  setup: (model: LlamaModel, llama: Llama) => Promise<T>,
  build?: "never",
): Promise<T> {
  const load = lastLoad.then(async () => {
    const llama = await sharedLlama(build);
    // `gpuLayers: "auto"` (node-llama-cpp's own default — offload as many
    // layers as fit in available VRAM, computed against the model's actual
    // size). Do NOT use `-1`: that's llama-cpp-python's "offload all
    // layers" convention (the PLAN text this was ported from carried it
    // over from the Python provider), but node-llama-cpp v3 does not
    // special-case -1 — it isn't `"auto"`/`"max"`/a valid non-negative
    // layer count, and empirically resolves to 0 layers offloaded, i.e.
    // pure CPU inference (confirmed on real hardware: `model.gpuLayers`
    // came back `0 of 24` with `-1`, and a real `qkb embed --full` ran at
    // CPU-band throughput, ~4 chunks/s). `"auto"` was chosen over the
    // alternative explicit `"max"` ("store all layers in VRAM. If there's
    // not enough VRAM, an error will be thrown. Use with caution." — see
    // node_modules/node-llama-cpp/dist/evaluator/LlamaModel/LlamaModel.d.ts)
    // specifically for `"auto"`'s graceful degradation on machines with
    // less VRAM than this one; `"max"` would hard-fail there instead.
    const model = await llama.loadModel({ modelPath, gpuLayers: "auto" });
    try {
      return await setup(model, llama);
    } catch (e) {
      await model.dispose().catch(() => {});
      throw e;
    }
  });
  lastLoad = load.catch(() => {});
  return load;
}
