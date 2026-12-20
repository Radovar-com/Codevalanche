Here's a generic, Map-backed LRU cache in TypeScript with JSDoc and a usage example:

```ts
/**
 * Options for constructing an {@link LRUCache}.
 */
export interface LRUCacheOptions<K, V> {
  /** Maximum number of entries the cache may hold. Must be >= 1. */
  capacity: number;
  /**
   * Optional callback invoked when an entry is evicted due to capacity limits.
   * Not called for explicit `delete` or `clear`.
   */
  onEvict?: (key: K, value: V) => void;
}

/**
 * A least-recently-used (LRU) cache.
 *
 * Uses a `Map`, which preserves insertion order, so the first key is always
 * the least recently used. Reads and writes move a key to the end.
 * All core operations run in O(1) amortized time.
 *
 * @typeParam K - Key type.
 * @typeParam V - Value type.
 */
export class LRUCache<K, V> {
  private readonly store = new Map<K, V>();
  private readonly capacity: number;
  private readonly onEvict?: (key: K, value: V) => void;

  /**
   * Creates a new LRU cache.
   * @param options - Cache configuration.
   * @throws {RangeError} If `capacity` is not a positive integer.
   */
  constructor(options: LRUCacheOptions<K, V>) {
    if (!Number.isInteger(options.capacity) || options.capacity < 1) {
      throw new RangeError(`capacity must be a positive integer, got ${options.capacity}`);
    }
    this.capacity = options.capacity;
    this.onEvict = options.onEvict;
  }

  /** Number of entries currently stored. */
  get size(): number {
    return this.store.size;
  }

  /**
   * Retrieves a value and marks it as most recently used.
   * @param key - Key to look up.
   * @returns The value, or `undefined` if the key is absent.
   */
  get(key: K): V | undefined {
    if (!this.store.has(key)) return undefined;
    const value = this.store.get(key) as V;
    this.store.delete(key);
    this.store.set(key, value);
    return value;
  }

  /**
   * Returns a value without changing its recency.
   * @param key - Key to look up.
   */
  peek(key: K): V | undefined {
    return this.store.get(key);
  }

  /**
   * Inserts or updates a value, marking it as most recently used.
   * Evicts the least recently used entry if capacity is exceeded.
   * @param key - Key to set.
   * @param value - Value to associate with the key.
   * @returns The cache instance, for chaining.
   */
  set(key: K, value: V): this {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, value);
    if (this.store.size > this.capacity) this.evictOldest();
    return this;
  }

  /**
   * Checks whether a key exists without changing its recency.
   * @param key - Key to check.
   */
  has(key: K): boolean {
    return this.store.has(key);
  }

  /**
   * Removes an entry.
   * @param key - Key to remove.
   * @returns `true` if an entry was removed.
   */
  delete(key: K): boolean {
    return this.store.delete(key);
  }

  /** Removes all entries. */
  clear(): void {
    this.store.clear();
  }

  /**
   * Iterates entries from least to most recently used.
   */
  *entries(): IterableIterator<[K, V]> {
    yield* this.store.entries();
  }

  /** Iterates keys from least to most recently used. */
  keys(): IterableIterator<K> {
    return this.store.keys();
  }

  /** Allows `for...of` over the cache's entries. */
  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries();
  }

  /** Evicts the least recently used entry, if any. */
  private evictOldest(): void {
    const oldest = this.store.keys().next();
    if (oldest.done) return;
    const key = oldest.value;
    const value = this.store.get(key) as V;
    this.store.delete(key);
    this.onEvict?.(key, value);
  }
}

// --- Usage example ---------------------------------------------------------

const cache = new LRUCache<string, number>({
  capacity: 3,
  onEvict: (key, value) => console.log(`evicted ${key}=${value}`),
});

cache.set("a", 1).set("b", 2).set("c", 3);
cache.get("a");     // "a" becomes most recently used; order: b, c, a
cache.set("d", 4);  // logs "evicted b=2"; order: c, a, d

console.log(cache.has("b"));    // false
console.log(cache.peek("c"));   // 3 (recency unchanged)
console.log([...cache.keys()]); // ["c", "a", "d"]
console.log(cache.size);        // 3
```
