Here’s a generic TypeScript LRU cache with documented methods and a usage example.

```ts
/**
 * A least-recently-used (LRU) cache backed by a Map.
 *
 * Entries are ordered from least recently used to most recently used.
 * Reading with `get` or writing with `set` makes an entry most recent.
 * When capacity is exceeded, the least recently used entry is evicted.
 *
 * Keys use Map equality semantics; object keys are compared by identity.
 * Stored values may be undefined; use `has` to distinguish missing keys.
 *
 * @typeParam K - The cache key type.
 * @typeParam V - The cached value type.
 */
export class LRUCache<K, V> implements Iterable<[K, V]> {
  private readonly items: Map<K, V> = new Map<K, V>();
  private readonly maxEntries: number;

  /**
   * Creates an empty cache with a fixed capacity.
   *
   * @param capacity - Maximum number of entries allowed.
   * @throws RangeError if capacity is not a positive safe integer.
   */
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError("Capacity must be a positive safe integer.");
    }

    this.maxEntries = capacity;
  }

  /** The maximum number of entries this cache can hold. */
  get capacity(): number {
    return this.maxEntries;
  }

  /** The current number of entries in the cache. */
  get size(): number {
    return this.items.size;
  }

  /**
   * Retrieves a value and marks its entry as most recently used.
   *
   * @param key - Key to retrieve.
   * @returns The stored value, or undefined if the key is absent.
   */
  get(key: K): V | undefined {
    if (!this.items.has(key)) {
      return undefined;
    }

    // Membership is checked separately because undefined is a valid value.
    const value = this.items.get(key) as V;
    this.items.delete(key);
    this.items.set(key, value);

    return value;
  }

  /**
   * Retrieves a value without changing its recency.
   *
   * @param key - Key to inspect.
   * @returns The stored value, or undefined if the key is absent.
   */
  peek(key: K): V | undefined {
    return this.items.get(key);
  }

  /**
   * Checks whether a key exists without changing its recency.
   *
   * @param key - Key to check.
   */
  has(key: K): boolean {
    return this.items.has(key);
  }

  /**
   * Inserts or replaces a value and marks it as most recently used.
   * Evicts the least recently used entry when capacity is exceeded.
   *
   * @param key - Key to insert or update.
   * @param value - Value to store.
   * @returns This cache, allowing chained calls.
   */
  set(key: K, value: V): this {
    // Reinserting an existing key moves it to the end of the Map.
    this.items.delete(key);
    this.items.set(key, value);

    if (this.items.size > this.maxEntries) {
      const oldest = this.items.keys().next();

      if (!oldest.done) {
        this.items.delete(oldest.value);
      }
    }

    return this;
  }

  /**
   * Removes an entry without affecting the recency of other entries.
   *
   * @param key - Key to remove.
   * @returns True if an entry was removed.
   */
  delete(key: K): boolean {
    return this.items.delete(key);
  }

  /** Removes all entries while preserving the configured capacity. */
  clear(): void {
    this.items.clear();
  }

  /**
   * Returns a snapshot of keys, ordered least to most recently used.
   * Subsequent cache changes do not affect the returned array.
   */
  keys(): K[] {
    return Array.from(this.items.keys());
  }

  /**
   * Returns a snapshot of values, ordered least to most recently used.
   * Values are returned by reference; they are not cloned.
   */
  values(): V[] {
    return Array.from(this.items.values());
  }

  /**
   * Returns a snapshot of entries, ordered least to most recently used.
   * Keys and values are not deep-cloned.
   */
  entries(): Array<[K, V]> {
    return Array.from(this.items.entries());
  }

  /**
   * Iterates over a snapshot without changing entry recency.
   * The snapshot is created when this method is called.
   */
  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries()[Symbol.iterator]();
  }
}

// Usage example: invoke this function to run the demonstration.
export function usageExample(): void {
  const cache = new LRUCache<string, number>(2);

  cache.set("first", 10).set("second", 20);
  console.log(cache.get("first")); // 10; "first" becomes most recent.

  cache.set("third", 30); // Evicts "second".
  console.log(cache.has("second")); // false
  console.log(cache.keys()); // ["first", "third"]

  cache.set("first", 100); // Updates and refreshes "first".
  console.log(cache.peek("first")); // 100; recency stays unchanged.

  for (const [key, value] of cache) {
    console.log(key, value); // "third" 30, then "first" 100
  }

  cache.clear();
  console.log(cache.size); // 0
}
```