/** Borrow a running qkb HTTP server's loaded model for a CLI search or a
 * stdio MCP session (`embedding.server_url` / `QKB_SERVER_URL`).
 *
 * A one-shot `qkb query` spends nearly all its time loading the embedding
 * model, and every stdio session holds its own copy of it. The server
 * (`qkb mcp --http`) already has it in memory, so only the
 * query's vector is asked for (`POST /embed`); the index, ranking and output
 * stay local, and results are the ones the local model would give.
 *
 * The server is never required: anything but a vector from the same qkb
 * version, model and settings means one warning and the local model.
 */
import type { Config } from "../config.js";
import { readVersion } from "../version.js";
import type { EmbeddingProvider } from "./types.js";

/** Largest `POST /embed` body the server reads. Longer than any query the
 * model would not truncate anyway; a bigger one is embedded locally. */
export const MAX_EMBED_BODY_BYTES = 64 * 1024;

/** Largest answer read back: a vector is about 20 bytes per dimension. */
const MAX_ANSWER_BYTES = 1024 * 1024;

/** How long to wait for a connection, and for the whole answer. The second
 * bounds what a hung, busy or still-loading server can add to a search. */
const CONNECT_TIMEOUT_MS = 500;
const ANSWER_TIMEOUT_MS = 2000;

/** Everything that decides a query's vector. The version is part of it
 * because a release can change how the same model is run (as #74 did). */
export function embeddingIdentity(
  cfg: Config,
  provider: EmbeddingProvider,
): Record<string, string | number | null> {
  return {
    version: readVersion(),
    provider: cfg.embeddingProvider,
    model: provider.modelName,
    dimension: provider.dimension,
    gguf_repo: cfg.localGgufRepo,
    query_template: cfg.embeddingQueryTemplate,
  };
}

export interface ServerQueryOptions {
  onWarning: (message: string) => void;
  /** Aborted when nobody wants the answer any more: a query waiting for the
   * server then fails at once instead of loading the model. */
  signal?: AbortSignal;
  /** Overridable for tests. */
  connectTimeoutMs?: number;
  answerTimeoutMs?: number;
}

/** Wrap `local` so queries are embedded by the server at `cfg.serverUrl`.
 * Returns `local` itself when no server is configured, or when the provider
 * is already a service (`ollama`, `openai`) with nothing to load here.
 *
 * After one failure the server is not asked again, also in a long session.
 * That search had to load the local model, which then stays loaded: going
 * back to the server would save neither time nor memory, and could cost
 * another timeout. */
export function viaServer(
  local: EmbeddingProvider,
  cfg: Config,
  opts: ServerQueryOptions,
): EmbeddingProvider {
  const { serverUrl } = cfg;
  if (!serverUrl || cfg.embeddingProvider === "ollama" || cfg.embeddingProvider === "openai") {
    return local;
  }
  const mine = embeddingIdentity(cfg, local);
  let usable = true;
  return {
    get dimension() {
      return local.dimension;
    },
    get modelName() {
      return local.modelName;
    },
    embed: (texts, signal) => local.embed(texts, signal),
    embedQuery: async (query) => {
      if (usable) {
        try {
          return checkedVector(await postQuery(serverUrl, query, mine, opts), mine);
        } catch (e) {
          if (opts.signal?.aborted) throw e;
          usable = false;
          const reason = e instanceof Error ? e.message : String(e);
          opts.onWarning(`embedding.server_url not used, loading the model here: ${reason}`);
        }
      }
      return local.embedQuery(query);
    },
    close: () => local.close?.(),
  };
}

/** The vector in `answer`, if it was made exactly as it would be here. */
function checkedVector(answer: unknown, mine: Record<string, unknown>): number[] {
  const { embedding: theirs, vector } = (answer ?? {}) as {
    embedding?: Record<string, unknown>;
    vector?: unknown;
  };
  if (theirs === null || typeof theirs !== "object") throw new Error("not a qkb server");
  const differs = Object.keys(mine).filter((k) => theirs[k] !== mine[k]);
  if (differs.length > 0) throw new Error(`the server has a different ${differs.join(", ")}`);
  if (
    !Array.isArray(vector) ||
    vector.length !== mine.dimension ||
    !vector.every((x) => Number.isFinite(x))
  ) {
    throw new Error("the server sent no usable vector");
  }
  return vector;
}

/** POST the query and parse the JSON answer. Plain `node:http` rather than
 * `fetch`: it can time out the connection separately and never follows a
 * redirect, so the query only ever goes to the configured URL. */
async function postQuery(
  serverUrl: string,
  query: string,
  embedding: Record<string, unknown>,
  opts: ServerQueryOptions,
): Promise<unknown> {
  // Not echoed in the message: the URL may hold a proxy's credentials.
  let url: URL;
  try {
    url = new URL(`${serverUrl.replace(/\/+$/, "")}/embed`);
  } catch {
    throw new Error("it is not an http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("it is not an http(s) URL");
  }
  // Imported here: loading them takes over 10 ms, which `qkb search` and
  // anyone without a server would pay for nothing.
  const { request } =
    url.protocol === "https:" ? await import("node:https") : await import("node:http");
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query, embedding });
    const fail = (e: Error) => {
      clearTimeout(connecting);
      clearTimeout(answering);
      reject(e);
      req.destroy();
    };
    // Before the timers: it throws on a URL it cannot use (`user:%zz@`), and
    // they would then hold the process open.
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        signal: opts.signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        if (res.statusCode !== 200) {
          fail(new Error(`the server answered HTTP ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) fail(new Error("not a qkb server"));
        });
        res.on("error", fail);
        res.on("end", () => {
          clearTimeout(answering);
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
          } catch {
            reject(new Error("not a qkb server"));
          }
        });
      },
    );
    const giveUpAfter = (ms: number, what: string) =>
      setTimeout(() => {
        reject(new Error(`${what} within ${ms} ms`));
        req.destroy();
      }, ms);
    const connecting = giveUpAfter(opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, "no connection");
    const answering = giveUpAfter(opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS, "no answer");
    req.on("socket", (socket) => socket.once("connect", () => clearTimeout(connecting)));
    req.on("error", (e: NodeJS.ErrnoException) => fail(new Error(e.code ?? e.message)));
    req.end(body);
  });
}
