import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpOptions } from "../../src/embed/http.js";
import { OllamaProvider } from "../../src/embed/ollama.js";
import { OpenAIProvider } from "../../src/embed/openai.js";
import type { EmbeddingProvider } from "../../src/embed/types.js";

// Time limits and retries, for both HTTP providers. Offline: an injected
// fetch with fake timers for the policy, a loopback server for the cases that
// depend on how the real fetch reports a broken connection.
type Options = Partial<HttpOptions> & { fetchImpl?: typeof fetch };
const VEC = [0.1, 0.2, 0.3, 0.4];

const PROVIDERS: [
  string,
  (url: string, o: Options) => EmbeddingProvider,
  (n: number) => unknown,
][] = [
  [
    "Ollama",
    (url, o) => new OllamaProvider(url, "m", 4, o),
    (n) => ({ embeddings: Array.from({ length: n }, () => VEC) }),
  ],
  [
    "OpenAI",
    (url, o) => new OpenAIProvider(url, "test-key", "m", 4, o),
    (n) => ({ data: Array.from({ length: n }, (_, index) => ({ index, embedding: VEC })) }),
  ],
];

const fetchFailed = (code: string) =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("cause"), { code }),
  });

describe.each(PROVIDERS)("embed/http via %s", (name, make, answer) => {
  describe("policy", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that plays `steps` in order, then succeeds; records when each
     * attempt started, in ms. */
    function script(steps: (() => Response | Promise<Response>)[]) {
      const t0 = performance.now();
      const at: number[] = [];
      const fetchImpl: typeof fetch = async (_url, init) => {
        const step = steps[at.length];
        at.push(Math.round(performance.now() - t0));
        if (step) return step();
        return Response.json(answer(JSON.parse(init?.body as string).input.length));
      };
      return { at, fetchImpl };
    }
    const status = (code: number, headers?: Record<string, string>) => () =>
      new Response("{}", { status: code, headers });
    const hang = () => new Promise<Response>(() => {});
    /** Settle `p` with all fake time run; returns its value or error message. */
    async function outcome(p: Promise<unknown>): Promise<unknown> {
      const settled = p.catch((e: Error) => e.message);
      await vi.runAllTimersAsync();
      return settled;
    }

    it.each([429, 502, 503, 504])("retries HTTP %i with doubling pauses", async (code) => {
      const s = script([status(code), status(code)]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toEqual([VEC]);
      expect(s.at).toEqual([0, 500, 1500]);
    });

    it("retries a dropped connection", async () => {
      const s = script([() => Promise.reject(fetchFailed("UND_ERR_SOCKET"))]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toEqual([VEC]);
      expect(s.at).toHaveLength(2);
    });

    it("tries an unreachable host once for a query, again for documents", async () => {
      const unreachable = () => Promise.reject(fetchFailed("UND_ERR_CONNECT_TIMEOUT"));
      const q = script([unreachable]);
      const p = make("http://testserver", { fetchImpl: q.fetchImpl });
      expect(await outcome(p.embedQuery("q"))).toContain(
        `${name} embed failed (TypeError: fetch failed: UND_ERR_CONNECT_TIMEOUT)`,
      );
      const d = script([unreachable]);
      const p2 = make("http://testserver", { fetchImpl: d.fetchImpl });
      expect(await outcome(p2.embed(["doc"]))).toEqual([VEC]);
    });

    it.each([400, 401, 404, 500])("does not retry HTTP %i", async (code) => {
      const s = script([status(code)]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toContain(`${name} embed failed (HTTP ${code}).`);
      expect(s.at).toHaveLength(1);
    });

    it("gives up after `retries`, and sooner for a query", async () => {
      const always = Array.from({ length: 20 }, () => status(503));
      const docs = script(always);
      const p = make("http://testserver", { fetchImpl: docs.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toContain(
        `${name} embed failed (HTTP 503 after 5 attempts).`,
      );
      const query = script(always);
      const q = make("http://testserver", { fetchImpl: query.fetchImpl });
      expect(await outcome(q.embedQuery("q"))).toContain("(HTTP 503 after 3 attempts)");
      const none = script(always);
      const r = make("http://testserver", { fetchImpl: none.fetchImpl, retries: 0 });
      expect(await outcome(r.embed(["doc"]))).toContain("(HTTP 503)");
      expect(none.at).toHaveLength(1);
    });

    it("waits as long as Retry-After asks (seconds or a date)", async () => {
      const inTenSeconds = new Date(Math.ceil(Date.now() / 1000) * 1000 + 10_000).toUTCString();
      const s = script([
        status(429, { "retry-after": "7" }),
        status(429, { "retry-after": inTenSeconds }),
      ]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toEqual([VEC]);
      expect(s.at[1]).toBe(7000);
      expect(s.at[2]).toBeGreaterThanOrEqual(10_000);
      expect(s.at[2]).toBeLessThanOrEqual(11_000);
    });

    it("fails at once, saying why, when Retry-After is too long to wait", async () => {
      const s = script([status(429, { "retry-after": "86400" })]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toContain("(HTTP 429; server asks to wait 86400 s)");
      const q = script([status(429, { "retry-after": "30" })]);
      const p2 = make("http://testserver", { fetchImpl: q.fetchImpl });
      expect(await outcome(p2.embedQuery("q"))).toContain("server asks to wait 30 s");
      expect([s.at, q.at]).toEqual([[0], [0]]);
    });

    it("times out a stalled query once, without retrying", async () => {
      const s = script([hang, hang, hang]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl, queryTimeout: 20 });
      const t0 = performance.now();
      expect(await outcome(p.embedQuery("q"))).toContain(
        `${name} embed failed (query timed out after 20 s; the limit is embedding.query_timeout)`,
      );
      expect(performance.now() - t0).toBe(20_000);
      expect(s.at).toHaveLength(1);
    });

    it("counts retries and pauses against the same limit", async () => {
      const s = script([status(503), hang]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl, queryTimeout: 20 });
      const t0 = performance.now();
      expect(await outcome(p.embedQuery("q"))).toContain(
        "query timed out after 20 s, last failure: HTTP 503",
      );
      expect(performance.now() - t0).toBe(20_000);
    });

    it("gives documents their own, longer limit", async () => {
      const slow = (ms: number) => () =>
        new Promise<Response>((r) => setTimeout(() => r(Response.json(answer(1))), ms));
      const ok = script([slow(290_000)]);
      const p = make("http://testserver", { fetchImpl: ok.fetchImpl });
      expect(await outcome(p.embed(["doc"]))).toEqual([VEC]);
      const s = script([hang]);
      const p2 = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p2.embed(["a", "b"]))).toContain(
        "batch of 2 document chunk(s) timed out after 300 s; the limit is embedding.doc_timeout",
      );
    });

    it.each([
      ["a request", hang],
      ["the pause before a retry", status(503, { "retry-after": "30" })],
    ])("stops at once when aborted during %s", async (_, step) => {
      const s = script([step]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      const controller = new AbortController();
      const t0 = performance.now();
      setTimeout(() => controller.abort(), 1000);
      expect(await outcome(p.embed(["doc"], controller.signal))).toContain(
        `${name} embed failed (stopped)`,
      );
      expect(performance.now() - t0).toBe(1000);
      expect(s.at).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("sends nothing when already aborted", async () => {
      const s = script([]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embed(["doc"], AbortSignal.abort()))).toContain("(stopped)");
      expect(s.at).toEqual([]);
    });

    it("leaves a cold model load alone: a 100 s first query succeeds by default", async () => {
      const s = script([
        () => new Promise((r) => setTimeout(() => r(Response.json(answer(1))), 100_000)),
      ]);
      const p = make("http://testserver", { fetchImpl: s.fetchImpl });
      expect(await outcome(p.embedQuery("q"))).toEqual(VEC);
    });
  });

  describe("over a real connection", () => {
    let server: Server;
    let requests: number;
    /** What the server does with its first request; later ones succeed. */
    let first: "stall-body" | "drop-body";
    let url: string;

    beforeEach(async () => {
      requests = 0;
      server = createServer((req, res) => {
        req.resume().on("end", () => {
          const body = JSON.stringify(answer(1));
          res.writeHead(200, { "content-length": Buffer.byteLength(body) });
          if (++requests > 1) return res.end(body);
          res.write(body.slice(0, 10));
          if (first === "drop-body") setTimeout(() => res.destroy(), 10);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });

    it("retries a connection dropped mid-body", async () => {
      first = "drop-body";
      expect(await make(url, {}).embedQuery("q")).toEqual(VEC);
      expect(requests).toBe(2);
    });

    it("times out a body that stalls after the headers", async () => {
      first = "stall-body";
      await expect(make(url, { queryTimeout: 0.2 }).embedQuery("q")).rejects.toThrow(
        /query timed out after 0.2 s/,
      );
      expect(requests).toBe(1);
    });

    it("reports a refused connection in the provider's words", async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await expect(make(url, {}).embedQuery("q")).rejects.toThrow(
        `${name} embed failed (TypeError: fetch failed: ECONNREFUSED after 3 attempts)`,
      );
    });
  });
});
