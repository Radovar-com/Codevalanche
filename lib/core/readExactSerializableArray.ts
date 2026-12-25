/** Only dense, ordinary arrays with own enumerable data entries cross the host boundary. */
export function readExactSerializableArray(
  value: unknown,
  maximumLength: number,
): readonly unknown[] | null {
  try {
    if (!Array.isArray(value) || value.length > maximumLength) return null
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== value.length + 1
      || keys[value.length] !== "length"
      || keys.slice(0, -1).some((key, index) => key !== String(index))
    ) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const entries: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      entries.push(descriptor.value)
    }
    return entries
  } catch {
    return null
  }
}

export function isBoundedArray(
  value: unknown,
  maximumLength: number,
  guard: (entry: unknown) => boolean,
): boolean {
  const entries = readExactSerializableArray(value, maximumLength)
  return entries !== null && entries.every(guard)
}
