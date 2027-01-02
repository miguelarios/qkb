/**
 * Embeddings via an OpenAI-compatible `/v1/embeddings` endpoint.
 *
 * New module — no Python original (the legacy provider only shipped
 * fastembed/gguf/ollama). Mirrors embed/ollama.ts's structure, dimension
 * check, and error style per the task brief. Supports OpenAI itself and
 * compatible local servers (LM Studio, llamafile, vLLM) via `baseUrl`. The
 * API key comes from `QKB_OPENAI_API_KEY` (never written to the config
 * file — see src/config.ts) and is sent as `Authorization: Bearer`.
 */
import { type EmbedKind, type HttpOptions, postJson } from "./http.js";
import { applyTemplate, defaultFormats, validatedTemplate } from "./templates.js";
import type { EmbeddingProvider } from "./types.js";

const BATCH = 32;

export interface OpenAIProviderOptions extends Partial<HttpOptions> {
  docTemplate?: string | null;
  queryTemplate?: string | null;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

interface EmbeddingsResponse {
  data: { embedding: number[]; index: number }[];
}

export class OpenAIProvider implements EmbeddingProvider {
  readonly batchSize = BATCH;
  readonly concurrentQueries = true;
  private readonly _baseUrl: string;
  private readonly _apiKey: string | null;
  private readonly _model: string;
  private readonly _dim: number;
  private readonly _docFmt: string;
  private readonly _queryFmt: string;
  private readonly _fetch: typeof fetch;
  private readonly _http: Partial<HttpOptions>;

  constructor(
    baseUrl: string,
    apiKey: string | null,
    model: string,
    dimension: number,
    options: OpenAIProviderOptions = {},
  ) {
    this._baseUrl = baseUrl;
    this._apiKey = apiKey;
    this._model = model;
    this._dim = dimension;
    const [defaultDocFmt, defaultQueryFmt] = defaultFormats(model);
    this._docFmt = validatedTemplate("doc_template", options.docTemplate ?? null) ?? defaultDocFmt;
    this._queryFmt =
      validatedTemplate("query_template", options.queryTemplate ?? null) ?? defaultQueryFmt;
    this._fetch = options.fetchImpl ?? fetch;
    this._http = options;
  }

  get dimension(): number {
    return this._dim;
  }

  get modelName(): string {
    return this._model;
  }

  get docFormat(): string {
    return this._docFmt;
  }

  get queryFormat(): string {
    return this._queryFmt;
  }

  private async embedRaw(
    inputs: string[],
    kind: EmbedKind,
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < inputs.length; i += BATCH) {
      const batch = inputs.slice(i, i + BATCH);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this._apiKey) {
        headers.authorization = `Bearer ${this._apiKey}`;
      }
      let data: EmbeddingsResponse;
      try {
        data = (await postJson(
          this._fetch,
          `${this._baseUrl}/v1/embeddings`,
          headers,
          { model: this._model, input: batch },
          kind,
          this._http,
          signal,
        )) as EmbeddingsResponse;
      } catch (e) {
        throw new Error(
          `OpenAI embed failed (${(e as Error).message}). Check QKB_OPENAI_API_KEY and that '${this._model}' is available at ${this._baseUrl}.`,
        );
      }
      const vectors = [...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      for (const v of vectors) {
        if (v.length !== this._dim) {
          throw new Error(
            `Model '${this._model}' returned dimension ${v.length}, config says ${this._dim}. Fix embedding.dimension in the config.`,
          );
        }
      }
      out.push(...vectors);
    }
    return out;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    return this.embedRaw(
      texts.map((t) => applyTemplate(this._docFmt, t)),
      "doc",
      signal,
    );
  }

  async embedQuery(query: string): Promise<number[]> {
    const vectors = await this.embedRaw([applyTemplate(this._queryFmt, query)], "query");
    const [v] = vectors;
    if (v === undefined) {
      throw new Error("embedQuery: no vector returned");
    }
    return v;
  }
}
