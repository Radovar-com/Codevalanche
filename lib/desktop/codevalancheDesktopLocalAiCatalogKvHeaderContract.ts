/**
 * The GGUF header figures that decide what one context token COSTS, as read.
 *
 * A TYPE AND NOTHING ELSE, in its own module for the same reason
 * `codevalancheDesktopLocalEngineContextWindowContract.ts` is: the catalog that
 * carries these figures and the Rust hardware client that forwards them are both
 * host-side and both reachable from client chunks, and a shared shape must not
 * drag either one's `node:` imports across that line.
 *
 * The field names are the GGUF header keys (`<arch>.block_count`,
 * `<arch>.attention.head_count_kv`, …), and they are also the wire spelling that
 * `codevalanche-hardware-contract::model_facts::ModelKvFacts` deserialises — so a
 * figure recorded in the catalog reaches the planner with no translation table
 * in between, and a reader can check the two against each other by name.
 *
 * Every field is optional because every field is a reading. A header that does
 * not carry a figure leaves it absent, and the planner keeps its conservative
 * flat reserve rather than being handed a plausible invention.
 */
export type CodevalancheDesktopLocalAiCatalogModelKvHeader = {
  /** `<arch>.block_count` — transformer layers. */
  readonly blockCount?: number
  /** `<arch>.context_length` — the window the weights were trained for. */
  readonly contextLength?: number
  readonly embeddingLength?: number
  readonly headCount?: number
  /** `attention.head_count_kv` when the header states ONE figure. */
  readonly headCountKv?: number
  /**
   * `attention.head_count_kv` when it states one PER LAYER, as `gemma4` does
   * (30 entries, `[8,8,8,8,8,2, …]`). Reading only the scalar key leaves that
   * architecture with no KV figure at all.
   */
  readonly headCountKvPerLayer?: readonly number[]
  /**
   * `attention.key_length` / `.value_length`. Authoritative when present:
   * `gemma4` states 512 where `embeddingLength / headCount` would answer 176,
   * and `qwen35` states 256 where it would answer 213.
   */
  readonly keyLength?: number
  readonly valueLength?: number
  /** The same two for the SLIDING-WINDOW layers. */
  readonly keyLengthSwa?: number
  readonly valueLengthSwa?: number
  /**
   * `attention.sliding_window` and `.sliding_window_pattern`: how many tokens a
   * sliding layer sees, and which layers slide. A sliding layer's cache is
   * capped at the window, so it costs a constant instead of growing with the
   * conversation.
   */
  readonly slidingWindow?: number
  readonly slidingWindowPattern?: readonly boolean[]
  /**
   * `expert_count` / `expert_used_count`. Recorded so a receipt can say what
   * fraction of the resident weights runs per token; never subtracted from the
   * residency budget, because every expert is held whatever the routing does.
   */
  readonly expertCount?: number
  readonly expertUsedCount?: number
}
