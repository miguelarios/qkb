/**
 * The embedding provider interface (plan §7). Ported from
 * `legacy/python/src/qkb/embed/base.py`'s `EmbeddingProvider` Protocol.
 * Lives in its own module so every provider can implement it without a
 * circular import through `provider.ts` (which also imports every
 * provider for `getProvider` dispatch).
 */
export interface EmbeddingProvider {
  /** Load the model now, in the background, if that needs no download or
   * other network call (else do nothing). A call that arrives meanwhile
   * waits for this load; if it fails, that call loads the model itself. */
  warmUp?(): Promise<void>;
  /** Aborting `signal` may end the call early, with an error: remote providers
   * then drop the request and any retry. Local ones, whose calls are short,
   * ignore it. */
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
  embedQuery(query: string): Promise<number[]>;
  readonly dimension: number;
  readonly modelName: string;
  /** How many texts `embed()` hands the model at once (one request, or one
   * inference call). A longer `embed()` call can be split at multiples of
   * this without costing extra requests. Unset: don't split. */
  readonly batchSize?: number;
  /** True if `embedQuery()` may run while other calls do, as with a remote
   * server. Unset: one call at a time (see `serializeProvider`). */
  readonly concurrentQueries?: boolean;
  close?(): void;
}
