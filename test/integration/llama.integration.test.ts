import { describe, expect, it } from "vitest";
import { LlamaProvider } from "../../src/embed/llama.js";
import { ensureModel } from "../../src/embed/models.js";
import { applyTemplate, defaultFormats } from "../../src/embed/templates.js";

// Ports legacy/python/tests/test_local_provider_integration.py. Real
// llama.cpp inference: downloads the ~310MB GGUF to ~/.cache/qkb/models on
// first run and loads it via node-llama-cpp/Metal. Never run in CI — only
// via `npm run test:integration` (QKB_INTEGRATION=1).
const REPO = "ggml-org/embeddinggemma-300M-GGUF";
const FILE = "embeddinggemma-300M-Q8_0.gguf";
const DIM = 768;

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
}

function cosine(a: number[], b: number[]): number {
  return dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
}

describe("embed/llama integration (real model)", () => {
  it("ranks a relevant document over an off-topic one", async () => {
    const provider = new LlamaProvider(REPO, FILE, `${process.env.HOME}/.cache/qkb/models`, DIM);
    try {
      const vecs = await provider.embed([
        "the quick brown fox",
        "totally different topic: sqlite chunking",
      ]);
      const q = await provider.embedQuery("fast animal jumping");
      expect(vecs).toHaveLength(2);
      for (const v of vecs) expect(v).toHaveLength(DIM);
      expect(q).toHaveLength(DIM);

      const [foxVec, sqliteVec] = vecs as [number[], number[]];
      expect(dot(q, foxVec)).toBeGreaterThan(dot(q, sqliteVec));
    } finally {
      provider.close?.();
    }
  }, 120_000);

  // Regression for the production crash this integration suite's absence
  // let ship: the real node-llama-cpp getEmbeddingFor() THROWS ("Input is
  // longer than the context size...") on input over embeddinggemma's
  // 2048-token trained context — the fake-context unit tests in
  // test/embed/llama.test.ts prove the truncate-before-embed *logic*, but
  // only a real model load proves the real tokenizer/detokenizer round
  // trip and the real context actually created stay under that ceiling.
  // 20k words of filler tokenizes to roughly 5-6x that many GGUF tokens
  // (see the probe run recorded in ts-dlprogress-report.md), comfortably
  // exceeding the 2048 budget without a truncate fix.
  it("embeds a deliberately over-long input instead of throwing", async () => {
    const provider = new LlamaProvider(REPO, FILE, `${process.env.HOME}/.cache/qkb/models`, DIM);
    try {
      const overLong = Array.from({ length: 20_000 }, (_, i) => `filler${i}`).join(" ");
      const vecs = await provider.embed([overLong]);
      expect(vecs).toHaveLength(1);
      expect(vecs[0]).toHaveLength(DIM);
      expect(vecs[0]?.some((x) => Number.isFinite(x))).toBe(true);
    } finally {
      provider.close?.();
    }
  }, 120_000);

  // Regression for the gpuLayers: -1 bug (src/embed/llama.ts's loadReal()
  // docstring): -1 isn't a value node-llama-cpp v3 recognizes as "offload
  // everything" (that's llama-cpp-python's convention, not this library's),
  // and empirically resolved to 0 layers offloaded — pure CPU inference.
  // LlamaProvider doesn't expose its internal `Llama`/`LlamaModel` objects,
  // so this drives getLlama()/loadModel() directly (the same two calls
  // loadReal() makes) to inspect `llama.gpu` and `model.gpuLayers` for
  // real, on whatever backend is actually available in this environment —
  // skips the assertion (rather than failing) on a machine with no GPU
  // backend at all, where 0 offloaded layers is correct, not a regression.
  it("offloads layers to the GPU when one is available", async () => {
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama();
    const model = await llama.loadModel({
      modelPath: `${process.env.HOME}/.cache/qkb/models/${FILE}`,
      gpuLayers: "auto",
    });
    try {
      console.log(`llama.gpu = ${String(llama.gpu)}, model.gpuLayers = ${model.gpuLayers}`);
      if (llama.gpu) {
        expect(model.gpuLayers).toBeGreaterThan(0);
      }
    } finally {
      await model.dispose();
    }
  }, 120_000);

  // Evidence of the Metal speedup over the prior CPU-band run (owner's
  // production `qkb embed --full`: 3838 chunks in 15m59s at 576% CPU ≈
  // 4 chunks/s under the -1/CPU-only bug). ~100 realistic-length chunk-ish
  // texts (a handful of sentences each, similar order of magnitude to the
  // ~500-token chunk_target_tokens default) through the real doc-template +
  // truncate + embed path, timed end to end (first call pays the one-time
  // model load, same as any real `qkb embed` run).
  it("embeds a batch of realistic-length texts and reports throughput", async () => {
    const provider = new LlamaProvider(REPO, FILE, `${process.env.HOME}/.cache/qkb/models`, DIM);
    try {
      const sentence =
        "The quick brown fox jumps over the lazy dog near the old stone bridge " +
        "while the autumn leaves drift slowly across the quiet, winding path. ";
      const texts = Array.from({ length: 100 }, (_, i) =>
        `Document ${i}: ${sentence.repeat(6)}`.trim(),
      );

      const start = performance.now();
      const vecs = await provider.embed(texts);
      const elapsedMs = performance.now() - start;

      expect(vecs).toHaveLength(100);
      for (const v of vecs) expect(v).toHaveLength(DIM);

      const chunksPerSec = (100 / elapsedMs) * 1000;
      console.log(
        `embedded 100 chunks in ${(elapsedMs / 1000).toFixed(2)}s ` +
          `(${chunksPerSec.toFixed(1)} chunks/s, incl. one-time model load)`,
      );
    } finally {
      provider.close?.();
    }
  }, 120_000);

  // Regression for #74: with node-llama-cpp's default batchSize (512), an
  // input over 512 tokens was encoded in 512-token slices and the vector
  // came only from the LAST slice. Two documents open with a few sentences
  // on clearly different topics, then share the same long filler. Both are
  // padded to the same token length, so without the fix their last slices
  // are the same pure-filler tokens at the same positions: their vectors
  // match and neither query can rank its own document first. With the fix
  // the whole input is pooled, so each query prefers its own document.
  // Token counts come from the model's own tokenizer and are asserted, so
  // the test can't silently stop exercising the >512-token path, or start
  // exercising truncation (embeddinggemma's context is 2048).
  it("reflects the start of an input longer than 512 tokens", async () => {
    const cacheDir = `${process.env.HOME}/.cache/qkb/models`;
    const provider = new LlamaProvider(REPO, FILE, cacheDir, DIM);
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama();
    const model = await llama.loadModel({ modelPath: await ensureModel(REPO, FILE, cacheDir) });
    try {
      const [docFmt] = defaultFormats(provider.modelName);
      const countTokens = (text: string): number =>
        model.tokenize(applyTemplate(docFmt, text)).length;

      const openingA =
        "Baking sourdough bread starts with a lively starter of flour and water. " +
        "Mix the dough, fold it every half hour, and let it proof overnight in the fridge. " +
        "Bake it in a preheated cast iron pot so the crust turns dark and crisp.";
      const openingB =
        "Adjusting a bicycle rear derailleur fixes chains that skip between gears. " +
        "Set the high and low limit screws, then turn the barrel adjuster on the cable. " +
        "Shift through every cog while pedaling until the chain moves cleanly.";
      const filler = (
        "The quick brown fox jumps over the lazy dog near the old stone bridge " +
        "while the autumn leaves drift slowly across the quiet, winding path. "
      ).repeat(40);

      // Pad the shorter opening, one short word at a time, until both full
      // inputs tokenize to the same length.
      let padA = "";
      let padB = "";
      const docA = () => `${openingA}${padA} ${filler}`;
      const docB = () => `${openingB}${padB} ${filler}`;
      for (let i = 0; i < 50 && countTokens(docA()) !== countTokens(docB()); i++) {
        if (countTokens(docA()) < countTokens(docB())) padA += " so";
        else padB += " so";
      }
      const lenA = countTokens(docA());
      const lenB = countTokens(docB());
      const openTokens = Math.max(countTokens(openingA + padA), countTokens(openingB + padB));
      // Start of the last 512-token slice the unfixed code pooled from.
      const lastSliceStart = Math.floor((lenA - 1) / 512) * 512;
      console.log(
        `tokens: A=${lenA}, B=${lenB}, opening<=${openTokens}, last slice starts at ${lastSliceStart}`,
      );
      expect(lenA).toBe(lenB);
      expect(openTokens).toBeGreaterThanOrEqual(40);
      expect(lenA).toBeGreaterThan(512);
      expect(lenA).toBeLessThan(1800);
      expect(lastSliceStart).toBeGreaterThan(openTokens);

      const [a, b] = (await provider.embed([docA(), docB()])) as [number[], number[]];
      const qBread = await provider.embedQuery("how long to proof sourdough dough overnight");
      const qBike = await provider.embedQuery("bike chain skipping gears derailleur adjustment");
      console.log(
        `bread query: A=${cosine(qBread, a).toFixed(4)} B=${cosine(qBread, b).toFixed(4)}; ` +
          `bike query: A=${cosine(qBike, a).toFixed(4)} B=${cosine(qBike, b).toFixed(4)}`,
      );
      expect(cosine(qBread, a)).toBeGreaterThan(cosine(qBread, b));
      expect(cosine(qBike, b)).toBeGreaterThan(cosine(qBike, a));
    } finally {
      provider.close?.();
      await model.dispose();
    }
  }, 120_000);
});
