/**
 * The one HTTP call the `ollama` and `openai` providers share: POST JSON,
 * read JSON, with a time limit and retries.
 *
 * The time limit covers the whole call: connecting, headers, body, and every
 * retry and pause. So retrying never makes a caller wait longer than the
 * limit, and a timeout is final. A caller's `signal` ends it all at once.
 */

/** Node's fetch gives up on its own after 300 s without response headers, so
 * a longer limit would not take effect. */
export const MAX_TIMEOUT_SECONDS = 300;

export interface HttpOptions {
  /** Seconds a query embedding may take. Generous: the first query may have
   * to wait for a cold Ollama to load the model, and Ollama abandons the load
   * if the client hangs up. */
  queryTimeout: number;
  /** Seconds one batch of documents may take. A slow CPU needs minutes. */
  docTimeout: number;
  /** Retries after a failed document batch; queries use at most 2. */
  retries: number;
}

export const HTTP_DEFAULTS: HttpOptions = {
  queryTimeout: 120,
  docTimeout: MAX_TIMEOUT_SECONDS,
  retries: 4,
};

export type EmbedKind = "query" | "doc";

const RETRY_STATUS = new Set([429, 502, 503, 504]);
/** First pause, doubled each retry; and the longest `Retry-After` obeyed
 * (hosted APIs reset their rate limits every minute). */
const PAUSES = {
  query: { firstMs: 250, maxRetryAfterMs: 10_000, maxRetries: 2 },
  doc: { firstMs: 500, maxRetryAfterMs: 60_000, maxRetries: Number.POSITIVE_INFINITY },
};

/** `Retry-After` in ms (delta-seconds or an HTTP date); 0 if absent or unreadable. */
function retryAfterMs(resp: Response): number {
  const h = resp.headers.get("retry-after")?.trim();
  if (!h) return 0;
  const ms = /^\d+(\.\d+)?$/.test(h) ? Number(h) * 1000 : Date.parse(h) - Date.now();
  return ms > 0 ? ms : 0;
}

/** The system or socket error code if the connection failed or dropped, else
 * null. fetch reports both as a TypeError whose cause carries the code; bad
 * URLs, bad headers and malformed JSON are not worth a retry. */
function networkErrorCode(e: unknown): string | null {
  const code = ((e as Error)?.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && code !== "ERR_INVALID_URL" ? code : null;
}

/** Throws with a short reason (`HTTP 503 after 5 attempts`); the provider adds
 * its name and advice. */
export async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: { input: string[] } & Record<string, unknown>,
  kind: EmbedKind,
  options: Partial<HttpOptions>,
  signal?: AbortSignal,
): Promise<unknown> {
  const seconds =
    kind === "query"
      ? (options.queryTimeout ?? HTTP_DEFAULTS.queryTimeout)
      : (options.docTimeout ?? HTTP_DEFAULTS.docTimeout);
  const pauses = PAUSES[kind];
  const retries = Math.min(options.retries ?? HTTP_DEFAULTS.retries, pauses.maxRetries);
  const deadline = performance.now() + seconds * 1000;
  const payload = JSON.stringify(body);
  let lastFailure = "";

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let pauseTimer: NodeJS.Timeout | undefined;
  let stop = () => {};
  // Raced against each attempt and pause rather than trusting the abort alone,
  // so the limit holds whatever stage the request is in.
  const ended = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const what = kind === "query" ? "query" : `batch of ${body.input.length} document chunk(s)`;
      const last = lastFailure && `, last failure: ${lastFailure}`;
      reject(
        new Error(
          `${what} timed out after ${seconds} s${last}; the limit is embedding.${kind}_timeout`,
        ),
      );
      controller.abort();
    }, seconds * 1000);
    stop = () => {
      reject(new Error("stopped"));
      controller.abort();
    };
  });
  ended.catch(() => {}); // may fire when nothing is racing it
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });

  try {
    if (signal?.aborted) await ended;
    for (let attempt = 1; ; attempt++) {
      let reason: string;
      let serverWait = 0;
      try {
        const resp = await Promise.race([
          fetchImpl(url, { method: "POST", headers, body: payload, signal: controller.signal }),
          ended,
        ]);
        if (resp.ok) return await Promise.race([resp.json(), ended]);
        resp.body?.cancel().catch(() => {}); // unread bodies hold the connection
        reason = `HTTP ${resp.status}`;
        if (!RETRY_STATUS.has(resp.status)) throw new Error(reason);
        serverWait = retryAfterMs(resp);
      } catch (e) {
        const code = networkErrorCode(e);
        if (code === null) throw e;
        reason = `${e}: ${code}`;
        // An unreachable host takes fetch 10 s to give up on; one is enough
        // for someone waiting on a search.
        if (kind === "query" && /TIMEOUT|TIMEDOUT/.test(code)) throw new Error(reason);
      }
      const suffix = attempt > 1 ? ` after ${attempt} attempts` : "";
      if (attempt > retries) throw new Error(reason + suffix);
      const wait = Math.max(serverWait, pauses.firstMs * 2 ** (attempt - 1));
      if (serverWait > pauses.maxRetryAfterMs || performance.now() + wait >= deadline) {
        const asked = serverWait ? `; server asks to wait ${Math.ceil(serverWait / 1000)} s` : "";
        throw new Error(reason + suffix + asked);
      }
      lastFailure = reason;
      const pause = new Promise((r) => {
        pauseTimer = setTimeout(r, wait);
      });
      await Promise.race([pause, ended]);
    }
  } catch (e) {
    // Keep fetch's own error names ("TypeError: fetch failed"), not "Error: ".
    throw new Error(e instanceof Error && e.name === "Error" ? e.message : String(e));
  } finally {
    clearTimeout(timer);
    clearTimeout(pauseTimer); // it would keep the process running
    signal?.removeEventListener("abort", stop);
  }
}
