/** Vendor-owned dynamic fields are JSON values, never unchecked `unknown`.
 * No application content/size policy is imposed here: strings and arrays retain
 * their full wire contents. Numbers must be finite; identifiers are checked by
 * the protocol adapter. Iterative traversal avoids a recursive call-stack cap.
 */
export type ProviderWireJson = null | boolean | number | string | ProviderWireJson[] | { [key: string]: ProviderWireJson }

export function isProviderWireRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function validateProviderWireJson(value: unknown): value is ProviderWireJson {
  const pending: Array<{ value: unknown; leave?: object }> = [{ value }]
  const active = new Set<object>()
  while (pending.length) {
    const frame = pending.pop()!
    if (frame.leave) { active.delete(frame.leave); continue }
    const entry = frame.value
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") continue
    if (typeof entry === "number") { if (!Number.isFinite(entry)) return false; continue }
    if (typeof entry !== "object" || entry === null || active.has(entry)) return false
    const prototype = Object.getPrototypeOf(entry)
    if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) return false
    active.add(entry)
    pending.push({ value: null, leave: entry })
    for (const child of Object.values(entry)) pending.push({ value: child })
  }
  return true
}

export function hasOptionalWireField(record: Record<string, unknown>, key: string, predicate: (value: unknown) => boolean): boolean {
  return !(key in record) || predicate(record[key])
}

export function isWireString(value: unknown): value is string { return typeof value === "string" }
export function isWireIdentifier(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value))
}

/** Shadow validation (S2, 9 Oct 2026): "a stricter validator breaks an older
 * host: shadow validation before enforcement". Ingress keeps the acceptance
 * rules it had before the validators existed; a validator that disagrees with
 * a frame never changes how that frame is handled, it is only counted per
 * frame type. Labels are protocol codes, never frame content.
 */
type ProviderShadowValidationFailure = { readonly frameType: string; readonly count: number }

export type ProviderShadowValidation = {
  /** Validates `frame` and returns it untouched; a disagreement is only counted. */
  observe<T>(frameType: string, frame: T, validate: (frame: T) => boolean): T
  /** One row per frame type that disagreed, sorted; empty while all agreed. */
  failures(): ProviderShadowValidationFailure[]
}

const SHADOW_LABEL = /^[A-Za-z_][A-Za-z0-9_./-]{0,63}$/u
// A vendor inventing a new method name per frame cannot grow the counter without bound.
const MAX_SHADOW_FRAME_TYPES = 64

/** Each part is kept when it is a short protocol identifier, otherwise named by its kind. */
export function providerShadowFrameType(...parts: unknown[]): string {
  return parts.map((part) => part === undefined ? "missing"
    : typeof part !== "string" ? "invalid"
    : part === "" ? "empty"
    : SHADOW_LABEL.test(part) ? part : "other").join(":")
}

/** JSON-RPC-shaped frames (Codex app-server, ACP): the method, or the response kind. */
export function providerShadowRpcFrameType(frame: Record<string, unknown>): string {
  return "method" in frame ? providerShadowFrameType(frame.method) : "error" in frame ? "response:error" : "response"
}

/** `onFirstFailure` runs once per frame type (a run-trace line); it can never fail the ingress. */
export function createProviderShadowValidation(onFirstFailure?: (frameType: string) => void): ProviderShadowValidation {
  const counts = new Map<string, number>()
  return {
    observe<T>(frameType: string, frame: T, validate: (frame: T) => boolean): T {
      let valid = false
      try { valid = validate(frame) } catch { /* a throwing validator is one more disagreement */ }
      if (valid) return frame
      const key = counts.has(frameType) || counts.size < MAX_SHADOW_FRAME_TYPES ? frameType : "other"
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      if (count === 1 && onFirstFailure) {
        try { onFirstFailure(key) } catch { /* diagnostics never become an ingress failure */ }
      }
      return frame
    },
    failures: () => [...counts]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([frameType, count]) => ({ frameType, count })),
  }
}
