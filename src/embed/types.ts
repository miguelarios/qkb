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
  embed(texts: string[]): Promise<number[][]>;
  embedQuery(query: string): Promise<number[]>;
  readonly dimension: number;
  readonly modelName: string;
  close?(): void;
}
