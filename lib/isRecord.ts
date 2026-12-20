/**
 * A plain JSON-style object: not null, not an array. The one copy; before
 * 8 Nov 2026 the same three lines were written out in 71 files (41 import this now; 18 more
 * copies that also accept arrays stay separate on purpose: different rule).
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
