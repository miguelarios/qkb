import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { FakeProvider } from "../src/embed/fake.js";
import { LlamaProvider } from "../src/embed/llama.js";
import { OllamaProvider } from "../src/embed/ollama.js";
import { OpenAIProvider } from "../src/embed/openai.js";
import { MAX_QUERIES_IN_A_ROW, serializeProvider } from "../src/server/mcp.js";

/** Fake provider that logs each call ("d:a,b" for documents, "q:x" for a
 * query), yields to the event loop inside it, and tracks overlap. */
class RecordingProvider extends FakeProvider {
  readonly calls: string[] = [];
  active = 0;
  maxActive = 0;
  onCall: (call: string) => void = () => {};

  constructor(readonly batchSize?: number) {
    super(8);
  }

  private async record<T>(call: string, result: () => Promise<T>): Promise<T> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.calls.push(call);
    try {
      this.onCall(call);
      await new Promise((r) => setImmediate(r));
      if (call.includes("bad")) throw new Error(`failed on ${call}`);
      return await result();
    } finally {
      this.active--;
    }
  }

  override embed(texts: string[]): Promise<number[][]> {
    return this.record(`d:${texts.join()}`, () => super.embed(texts));
  }

  override embedQuery(query: string): Promise<number[]> {
    return this.record(`q:${query}`, () => super.embedQuery(query));
  }
}

const texts = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

describe("serializeProvider", () => {
  it("runs a query between slices of an embed() already in progress", async () => {
    const inner = new RecordingProvider(1);
    const provider = serializeProvider(inner);
    const docs = provider.embed(["a", "b", "c"]);
    const query = provider.embedQuery("x");
    await Promise.all([docs, query]);
    expect(inner.calls).toEqual(["d:a", "q:x", "d:b", "d:c"]);
  });

  it("runs queries ahead of document work that was waiting first", async () => {
    const inner = new RecordingProvider();
    const provider = serializeProvider(inner);
    await Promise.all([
      provider.embed(["a"]),
      provider.embed(["b"]),
      ...["1", "2", "3", "4", "5"].map((q) => provider.embedQuery(q)),
    ]);
    expect(inner.calls).toEqual(["d:a", "q:1", "q:2", "q:3", "q:4", "q:5", "d:b"]);
  });

  it("returns the same vectors in the same order as the unwrapped provider", async () => {
    const plain = new FakeProvider(8);
    for (const size of [1, 32, undefined]) {
      const inner = new RecordingProvider(size);
      const provider = serializeProvider(inner);
      const [docs, query, more, none] = await Promise.all([
        provider.embed(texts(70)),
        provider.embedQuery("x"),
        provider.embed(["other", "call"]),
        provider.embed([]),
      ]);
      expect(docs).toEqual(await plain.embed(texts(70)));
      expect(query).toEqual(await plain.embedQuery("x"));
      expect(more).toEqual(await plain.embed(["other", "call"]));
      expect(none).toEqual([]);
      expect(inner.maxActive).toBe(1);
    }
  });

  it("never drives the provider with two calls at once, even when calls arrive mid-call", async () => {
    const inner = new RecordingProvider(1);
    const provider = serializeProvider(inner);
    const late: Promise<unknown>[] = [];
    inner.onCall = (call) => {
      if (call.startsWith("d:t")) {
        late.push(provider.embedQuery(call), provider.embed([`late-${call}`]));
      }
    };
    await provider.embed(texts(10));
    await Promise.all(late);
    expect(inner.calls).toHaveLength(30);
    expect(inner.maxActive).toBe(1);
  });

  it("keeps document work moving while queries never stop", async () => {
    const inner = new RecordingProvider(1);
    const provider = serializeProvider(inner);
    let searching = true;
    // More searchers than the limit, each asking again as soon as it is
    // answered. The cap only ends the test if documents are starved.
    const searchers = Array.from({ length: MAX_QUERIES_IN_A_ROW + 2 }, async () => {
      while (searching && inner.calls.length < 500) await provider.embedQuery("x");
    });
    await provider.embed(texts(10));
    searching = false;
    const callsWhenDone = inner.calls.length;
    await Promise.all(searchers);

    expect(callsWhenDone).toBeLessThan(500);
    const order = inner.calls.map((c) => c[0]).join("");
    const runs = order.slice(order.indexOf("d"), order.lastIndexOf("d")).match(/q+/g) ?? [];
    expect(runs).toHaveLength(9);
    expect(Math.max(...runs.map((r) => r.length))).toBe(MAX_QUERIES_IN_A_ROW);
  });

  it("rejects the whole embed() on a mid-way failure, and only that call", async () => {
    const inner = new RecordingProvider(1);
    const provider = serializeProvider(inner);
    const [docs, badQuery, query, other] = await Promise.allSettled([
      provider.embed(["a", "bad", "never"]),
      provider.embedQuery("bad"),
      provider.embedQuery("x"),
      provider.embed(["b"]),
    ]);
    expect(docs).toMatchObject({ status: "rejected", reason: new Error("failed on d:bad") });
    expect(badQuery).toMatchObject({ status: "rejected", reason: new Error("failed on q:bad") });
    expect(query.status).toBe("fulfilled");
    expect(other.status).toBe("fulfilled");
    expect(inner.calls).not.toContain("d:never");
    // Still usable afterwards.
    await expect(provider.embed(["c"])).resolves.toHaveLength(1);
  });

  it("rejects, and stays usable, when the provider throws synchronously", async () => {
    const inner = new FakeProvider(8);
    vi.spyOn(inner, "embedQuery").mockImplementationOnce(() => {
      throw new Error("sync");
    });
    const provider = serializeProvider(inner);
    await expect(provider.embedQuery("x")).rejects.toThrow("sync");
    await expect(provider.embedQuery("x")).resolves.toHaveLength(8);
  });

  it("gives llama one text per slice", async () => {
    const seen: string[] = [];
    const inner = new LlamaProvider("repo", "model.gguf", "/nonexistent", 1, {
      docTemplate: "{t}",
      queryTemplate: "q:{t}",
      context: {
        contextSize: 2048,
        tokenize: (t) => Array.from(t, (c) => c.charCodeAt(0)),
        detokenize: (t) => String.fromCharCode(...t),
        async getEmbeddingFor(t) {
          seen.push(t);
          await new Promise((r) => setImmediate(r));
          return { vector: [1] };
        },
      },
    });
    const provider = serializeProvider(inner);
    await Promise.all([provider.embed(["a", "b", "c"]), provider.embedQuery("x")]);
    expect(seen).toEqual(["a", "q:x", "b", "c"]);
  });

  it("sends the HTTP providers' documents in the same requests as unwrapped", async () => {
    const make = (kind: "ollama" | "openai", requests: string[][]) => {
      const fetchImpl = (async (_url: unknown, init: RequestInit) => {
        const input = (JSON.parse(String(init.body)) as { input: string[] }).input;
        requests.push(input);
        return Response.json({
          embeddings: input.map(() => [1]),
          data: input.map((_, index) => ({ index, embedding: [1] })),
        });
      }) as typeof fetch;
      return kind === "ollama"
        ? new OllamaProvider("http://localhost", "m", 1, { fetchImpl })
        : new OpenAIProvider("http://localhost", null, "m", 1, { fetchImpl });
    };
    for (const kind of ["ollama", "openai"] as const) {
      const plain: string[][] = [];
      const wrapped: string[][] = [];
      const provider = serializeProvider(make(kind, wrapped));
      for (const n of [64, 40, 5]) {
        await make(kind, plain).embed(texts(n));
        await provider.embed(texts(n));
      }
      expect(plain.map((r) => r.length)).toEqual([32, 32, 32, 8, 5]);
      expect(wrapped).toEqual(plain);

      // A query goes out next to the request in progress.
      wrapped.length = 0;
      await Promise.all([provider.embed(texts(64)), provider.embedQuery("x")]);
      expect(wrapped.map((r) => r.length)).toEqual([32, 1, 32]);
    }
  });

  describe("with a remote provider (concurrentQueries)", () => {
    /** Document calls, and the query "stuck", never end until `release()`. */
    class RemoteProvider extends RecordingProvider {
      readonly concurrentQueries: boolean | undefined = true;
      release: () => void = () => {};
      private readonly stuck = new Promise<void>((r) => {
        this.release = r;
      });
      activeDocs = 0;
      maxActiveDocs = 0;
      override async embed(texts: string[]): Promise<number[][]> {
        this.maxActiveDocs = Math.max(this.maxActiveDocs, ++this.activeDocs);
        await this.stuck;
        this.activeDocs--;
        return super.embed(texts);
      }
      override async embedQuery(query: string): Promise<number[]> {
        if (query === "stuck") await this.stuck;
        return super.embedQuery(query);
      }
    }

    it("answers queries while a document call and another query are stuck", async () => {
      const inner = new RemoteProvider(1);
      const provider = serializeProvider(inner);
      const docs = provider.embed(["a", "b"]);
      const stuck = provider.embedQuery("stuck");
      expect(await provider.embedQuery("x")).toEqual(await new FakeProvider(8).embedQuery("x"));
      expect(inner.calls).toEqual(["q:x"]);
      inner.release();
      await Promise.all([docs, stuck]);
    });

    it("still runs document calls one at a time", async () => {
      const inner = new RemoteProvider(1);
      const provider = serializeProvider(inner);
      const docs = Promise.all([provider.embed(["a", "b"]), provider.embed(["c"])]);
      inner.release();
      await docs;
      expect(inner.maxActiveDocs).toBe(1);
    });

    it("keeps queries queued for a provider that does not allow it", async () => {
      class LocalProvider extends RemoteProvider {
        override readonly concurrentQueries = undefined;
      }
      const inner = new LocalProvider(1);
      const provider = serializeProvider(inner);
      const docs = provider.embed(["a", "b"]);
      const query = provider.embedQuery("x");
      await new Promise((r) => setTimeout(r, 20));
      expect(inner.calls).toEqual([]);
      inner.release();
      await Promise.all([docs, query]);
      expect(inner.calls).toEqual(["d:a", "q:x", "d:b"]);
      expect(inner.maxActive).toBe(1);
    });

    it.each(["stall", "503"])("searches during a document request that hits a %s", async (mode) => {
      let sawDocument = () => {};
      const documentArrived = new Promise<void>((r) => {
        sawDocument = r;
      });
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (body.includes("some note")) {
          // A 503 leaves qkb in the 30 s pause before its retry.
          if (mode === "503") res.writeHead(503, { "retry-after": "30" }).end();
          sawDocument();
          return;
        }
        res.end(JSON.stringify({ embeddings: [[1]] }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const provider = serializeProvider(new OllamaProvider(url, "m", 1));
        const stop = new AbortController();
        const docs = provider.embed(["some note"], stop.signal).catch((e: Error) => e.message);
        await documentArrived;
        expect(await provider.embedQuery("x")).toEqual([1]);
        // Shutting down does not wait for the document request either.
        stop.abort();
        expect(await docs).toContain("Ollama embed failed (stopped)");
      } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
    });
  });
});
