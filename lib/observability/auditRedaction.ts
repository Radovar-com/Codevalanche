/** Set of metadata keys that must never be passed to any sink. */
export const AUDIT_REDACTED_METADATA_KEYS: ReadonlySet<string> = new Set([
  "apiKey",
  "authorization",
  "Authorization",
  "bearer",
  "headerSecret",
  "privateKey",
  "secret",
  "signature",
  "token",
])

/** Strip known-sensitive keys at every level before handing metadata to a sink. */
export function redactAuditMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined
  try {
    const redacted = redactAuditValue(metadata, 0, new WeakSet<object>())
    return redacted && typeof redacted === "object" && !Array.isArray(redacted)
      ? redacted as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function redactAuditValue(value: unknown, depth: number, active: WeakSet<object>): unknown {
  if (depth > 8) return "[TRUNCATED]"
  if (value === null || typeof value !== "object") return value
  if (active.has(value)) return "[CIRCULAR]"
  active.add(value)
  try {
    if (Array.isArray(value)) {
      const result: unknown[] = []
      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) continue
        try {
          result[index] = redactAuditValue(value[index], depth + 1, active)
        } catch {
          result[index] = "[TRUNCATED]"
        }
      }
      return result
    }
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      let replacement: unknown = "[REDACTED]"
      if (!AUDIT_REDACTED_METADATA_KEYS.has(key)) {
        try {
          replacement = redactAuditValue((value as Record<string, unknown>)[key], depth + 1, active)
        } catch {
          replacement = "[TRUNCATED]"
        }
      }
      Object.defineProperty(result, key, {
        value: replacement,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return result
  } catch {
    return "[TRUNCATED]"
  } finally {
    active.delete(value)
  }
}
