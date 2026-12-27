/** The exact, own, enumerable data properties accepted by DesktopHost records. */
export function readExactSerializableRecord<const Key extends string>(
  value: unknown,
  expectedKeys: readonly Key[],
): Record<Key, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== expectedKeys.length
      || keys.some((key) => typeof key !== "string" || !(expectedKeys as readonly string[]).includes(key))
    ) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const record = {} as Record<Key, unknown>
    for (const key of expectedKeys) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      Object.defineProperty(record, key, {
        value: descriptor.value, enumerable: true, writable: true, configurable: true,
      })
    }
    return record
  } catch {
    return null
  }
}

/** Existing AppShell-style guards catch a revoked Proxy before the array check. */
export function readExactSerializableRecordOrNull<const Key extends string>(
  value: unknown,
  expectedKeys: readonly Key[],
): Readonly<Record<Key, unknown>> | null {
  try { return readExactSerializableRecord(value, expectedKeys) } catch { return null }
}
