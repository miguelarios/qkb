/**
 * Optional cross-encoder reranking (#37). Off by default; `rerank.enabled:
 * true` or `qkb query --rerank` turns it on.
 *
 * A reranker reads the query and a candidate's text together and scores how
 * well the text answers the query — slower than BM25/vector retrieval, so it
 * only re-scores the top `rerank.candidates` hybrid hits. The default model
 * is the same local GGUF QMD uses (Qwen3-Reranker-0.6B), run in-process by
 * node-llama-cpp; nothing leaves the machine.
 */
import { createHash } from "node:crypto";
import { parse } from "node:path";
import type { Config } from "../config.js";
import type { DownloadProgressFn } from "../embed/models.js";
import { ensureModel, loadGguf } from "../embed/models.js";
import { evaluate, rerankThreads, withAllThreads } from "../embed/runtime.js";

export interface Reranker {
  /** Relevance of each doc to `query`, in [0, 1], same order as `docs`. */
  rank(query: string, docs: string[]): Promise<number[]>;
  readonly modelName: string;
  close?(): Promise<void>;
}

const WORD = /[\p{L}\p{N}]+/gu;

export function words(text: string): string[] {
  return (text.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 1);
}

/** Deterministic, offline reranker for tests: the share of query words the
 * doc contains. */
export class FakeReranker implements Reranker {
  readonly modelName = "fake-reranker";

  async rank(query: string, docs: string[]): Promise<number[]> {
    const q = new Set(words(query));
    return docs.map((d) => {
      if (q.size === 0) return 0;
      const have = new Set(words(d));
      return [...q].filter((w) => have.has(w)).length / q.size;
    });
  }
}

/** Structural shape of node-llama-cpp's `LlamaRankingContext` we use. */
interface RankingContextLike {
  rank(query: string, document: string): Promise<number>;
  dispose(): Promise<void>;
}

interface ModelLike {
  tokenize(text: string): readonly number[];
  detokenize(tokens: readonly number[]): string;
  dispose(): Promise<void>;
}

/** Context size for reranking. Candidates are passages, not whole notes. */
const RERANK_CONTEXT_SIZE = 2048;
/** Tokens reserved for the reranker's prompt template (QMD's figure). */
const TEMPLATE_OVERHEAD = 512;
/** Scores remembered per reranker: over 300 queries at the default 30
 * candidates, in a few MB. */
export const SCORE_CACHE_SIZE = 10_000;

function scoreKey(query: string, text: string): string {
  return createHash("sha256")
    .update(JSON.stringify([query, text]))
    .digest("base64");
}

export class LlamaReranker implements Reranker {
  readonly modelName: string;
  private loading: Promise<{ ctx: RankingContextLike; model: ModelLike }> | undefined;
  /** Score by `scoreKey`, least recently used first. The model scores a
   * (query, passage) pair the same every time, so a repeated query, or the
   * same one with another limit, only pays for passages it hasn't seen.
   * Holding promises lets concurrent calls share a score being computed. */
  private readonly scores = new Map<string, Promise<number>>();

  constructor(
    private readonly repo: string,
    private readonly file: string,
    private readonly cacheDir: string,
    private readonly onDownloadProgress?: DownloadProgressFn,
  ) {
    this.modelName = parse(file).name;
  }

  private load(): Promise<{ ctx: RankingContextLike; model: ModelLike }> {
    this.loading ??= (async () => {
      const modelPath = await ensureModel(
        this.repo,
        this.file,
        this.cacheDir,
        undefined,
        this.onDownloadProgress,
      );
      return loadGguf(modelPath, async (model) => {
        const ctx = await withAllThreads(() =>
          model.createRankingContext({
            contextSize: Math.min(model.trainContextSize, RERANK_CONTEXT_SIZE),
            threads: rerankThreads(),
          }),
        );
        return { ctx, model: model as unknown as ModelLike };
      });
    })().catch((e: unknown) => {
      this.loading = undefined;
      throw e;
    });
    return this.loading;
  }

  async rank(query: string, docs: string[]): Promise<number[]> {
    if (docs.length === 0) return [];
    const { ctx, model } = await this.load();
    // The ranking context throws on over-long input instead of truncating.
    const budget = Math.max(
      64,
      RERANK_CONTEXT_SIZE - TEMPLATE_OVERHEAD - model.tokenize(query).length,
    );
    const fitted = docs.map((d) => {
      const tokens = model.tokenize(d);
      return tokens.length <= budget ? d : model.detokenize(tokens.slice(0, budget));
    });
    // Identical passages (duplicated notes, templates) are scored once.
    const byText = new Map<string, Promise<number>>();
    const unseen: { text: string; key: string }[] = [];
    for (const text of new Set(fitted)) {
      const key = scoreKey(query, text);
      const known = this.scores.get(key);
      if (known) {
        this.remember(key, known);
        byText.set(text, known);
      } else {
        unseen.push({ text, key });
      }
    }
    let last: Promise<unknown> = Promise.resolve();
    for (const { text, key } of unseen) {
      const score = last.then(() => evaluate(() => ctx.rank(query, text)));
      last = score;
      this.remember(key, score);
      byText.set(text, score);
      // A failure is not a score: let the next call try again.
      score.catch(() => {
        if (this.scores.get(key) === score) this.scores.delete(key);
      });
    }
    return Promise.all(fitted.map((t) => byText.get(t) as Promise<number>));
  }

  /** Store a score as the most recently used, evicting the oldest. */
  private remember(key: string, score: Promise<number>): void {
    this.scores.delete(key);
    this.scores.set(key, score);
    if (this.scores.size > SCORE_CACHE_SIZE) {
      this.scores.delete(this.scores.keys().next().value as string);
    }
  }

  async close(): Promise<void> {
    if (!this.loading) return;
    const { ctx, model } = await this.loading;
    await ctx.dispose();
    await model.dispose();
    this.loading = undefined;
    this.scores.clear();
  }
}

export function getReranker(cfg: Config, onDownloadProgress?: DownloadProgressFn): Reranker {
  switch (cfg.rerankProvider) {
    case "fake":
      return new FakeReranker();
    case "llama":
      return new LlamaReranker(
        cfg.rerankGgufRepo,
        cfg.rerankGgufFile,
        cfg.modelCacheDir,
        onDownloadProgress,
      );
    default:
      throw new Error(`unknown rerank provider: ${JSON.stringify(cfg.rerankProvider)}`);
  }
}

/**
 * Blend retrieval rank with the reranker's score, position-aware (QMD's
 * scheme): the top of the fused list is trusted more, so a confident
 * reranker can lift a deep candidate but can't casually bury an exact hit.
 * `rrfRank` is 1-based.
 */
export function blendScore(rrfRank: number, rerankScore: number): number {
  const w = rrfRank <= 3 ? 0.75 : rrfRank <= 10 ? 0.6 : 0.4;
  return w * (1 / rrfRank) + (1 - w) * rerankScore;
}
