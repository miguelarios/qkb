import { describe, expect, it } from "vitest";
import { LlamaReranker, SCORE_CACHE_SIZE } from "../src/llm/rerank.js";

/** A LlamaReranker over a stand-in model that records what it is asked to
 * score. Words are tokens. */
function setup() {
  const scored: string[] = [];
  const state = { fail: false, disposed: 0 };
  const score = (query: string, doc: string) => (query.length * 31 + doc.length * 7) / 1e6;
  const vocabulary: string[] = [];
  const model = {
    tokenize: (text: string) => text.split(" ").map((w) => vocabulary.push(w) - 1),
    detokenize: (tokens: readonly number[]) => tokens.map((t) => vocabulary[t]).join(" "),
    dispose: async () => {},
  };
  const ctx = {
    rankAll: async (query: string, docs: string[]) => {
      scored.push(...docs);
      await new Promise((r) => setImmediate(r));
      if (state.fail) throw new Error("model failed");
      return docs.map((d) => score(query, d));
    },
    // The same for a caller that goes one passage at a time.
    rank: async (query: string, doc: string) => (await ctx.rankAll(query, [doc]))[0],
    dispose: async () => {
      state.disposed++;
    },
  };
  const reranker = new LlamaReranker("owner/repo", "model.gguf", "/nonexistent");
  const load = () => {
    (reranker as unknown as { loading: unknown }).loading = Promise.resolve({ ctx, model });
  };
  load();
  return { reranker, scored, state, score, load };
}

describe("LlamaReranker score cache", () => {
  it("scores only passages it has not seen for this query", async () => {
    const { reranker, scored, score } = setup();
    const first = await reranker.rank("q", ["a", "bb"]);
    expect(await reranker.rank("q", ["a", "bb"])).toEqual(first);
    expect(scored).toEqual(["a", "bb"]);

    // A larger limit, in another order and with a duplicate.
    const docs = ["ccc", "bb", "dddd", "a", "ccc"];
    expect(await reranker.rank("q", docs)).toEqual(docs.map((d) => score("q", d)));
    expect(scored).toEqual(["a", "bb", "ccc", "dddd"]);
  });

  it("keeps queries apart", async () => {
    const { reranker, scored, score } = setup();
    await reranker.rank("q", ["a"]);
    expect(await reranker.rank("other", ["a"])).toEqual([score("other", "a")]);
    expect(scored).toEqual(["a", "a"]);
  });

  it("matches on the passage as the model sees it, after truncation", async () => {
    const { reranker, scored } = setup();
    const long = "word ".repeat(3000);
    await reranker.rank("q", [`${long}one ending`]);
    await reranker.rank("q", [`${long}another ending`]);
    expect(scored).toHaveLength(1);
  });

  it("shares scores between concurrent calls", async () => {
    const { reranker, scored, score } = setup();
    const [x, y] = await Promise.all([
      reranker.rank("q", ["a", "bb"]),
      reranker.rank("q", ["bb", "ccc"]),
    ]);
    expect(x).toEqual([score("q", "a"), score("q", "bb")]);
    expect(y).toEqual([score("q", "bb"), score("q", "ccc")]);
    expect([...scored].sort()).toEqual(["a", "bb", "ccc"]);
  });

  it("does not remember a failure", async () => {
    const { reranker, state, score } = setup();
    state.fail = true;
    await expect(reranker.rank("q", ["a", "bb"])).rejects.toThrow("model failed");
    state.fail = false;
    expect(await reranker.rank("q", ["a"])).toEqual([score("q", "a")]);
  });

  it("holds a bounded number of scores, dropping the least recently used", async () => {
    const { reranker, scored } = setup();
    await reranker.rank("q", ["old", "used"]);
    const filler = Array.from({ length: SCORE_CACHE_SIZE - 1 }, (_, i) => `filler${i}`);
    await reranker.rank("q", ["used"]);
    await reranker.rank("q", filler);
    scored.length = 0;
    await reranker.rank("q", ["used"]);
    expect(scored).toEqual([]);
    await reranker.rank("q", ["old"]);
    expect(scored).toEqual(["old"]);
    const { scores } = reranker as unknown as { scores: Map<string, unknown> };
    expect(scores.size).toBe(SCORE_CACHE_SIZE);
  });

  it("forgets everything on close", async () => {
    const { reranker, scored, state, load } = setup();
    await reranker.rank("q", ["a"]);
    await reranker.close();
    expect(state.disposed).toBe(1);
    load();
    await reranker.rank("q", ["a"]);
    expect(scored).toEqual(["a", "a"]);
  });
});
