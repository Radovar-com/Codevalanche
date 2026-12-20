/**
 * Referential-identity core (V-271).
 *
 * React re-renders on reference change, not on value change. Data that is
 * rebuilt every poll/tick (`{...}` / `[...]` literals, `.map()` results,
 * JSON round-trips) is structurally identical but referentially new, so every
 * memo, effect and child re-runs for nothing.
 *
 * This module is the PURE core: a bounded structural comparison plus a
 * "keep the previous reference when nothing changed" tracker. The React
 * binding lives in `hooks/useStableValue.ts` so this file stays renderer-free
 * and directly testable under `node --test`.
 *
 * Deliberate semantics (each one is pinned by a test):
 * - `NaN` equals `NaN`, `0` equals `-0` (SameValueZero). Structural identity
 *   is about "did the data change", and `NaN !== NaN` would make any payload
 *   containing a NaN permanently unstable.
 * - `Date` compares by `getTime()`; two Invalid Dates are equal.
 * - `{ a: undefined }` is NOT equal to `{}`. Key presence is observable
 *   (`in`, `Object.keys`, spread) so collapsing them would hide a real change.
 * - Non-plain objects (Map, Set, class instances, functions, typed arrays)
 *   compare by reference only. Never guess at a structure we do not model.
 * - Comparison depth is bounded. Beyond the bound the comparison reports
 *   `depth-limit`, which callers MUST treat as "not proven equal" — so a
 *   cyclic graph terminates and simply forfeits reference retention instead
 *   of recursing forever. This is the explicit escape; there is no other.
 */

export const DEFAULT_STABLE_VALUE_MAX_DEPTH = 8

/**
 * `depth-limit` is a third outcome on purpose: it is NOT "different", it is
 * "we stopped looking". Callers collapse it to "not equal" (fail-safe: a new
 * reference is always correct, a wrongly-retained reference is a stale UI).
 */
export type StructuralComparison = "equal" | "different" | "depth-limit"

export type StableValueOptions = {
  /** Maximum container levels descended before the comparison gives up. */
  maxDepth?: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  if (Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

/** SameValueZero: NaN equals NaN, +0 equals -0. */
function sameValueZero(a: unknown, b: unknown): boolean {
  if (a === b) return true
  return (
    typeof a === "number" &&
    typeof b === "number" &&
    Number.isNaN(a) &&
    Number.isNaN(b)
  )
}

function resolveMaxDepth(options: StableValueOptions | undefined): number {
  const requested = options?.maxDepth
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return DEFAULT_STABLE_VALUE_MAX_DEPTH
  }
  return Math.max(0, Math.floor(requested))
}

function compareAt(
  a: unknown,
  b: unknown,
  depth: number,
  maxDepth: number,
): StructuralComparison {
  // Identical references short-circuit before any recursion, so a cyclic
  // structure compared against ITSELF is `equal` in O(1) and never descends.
  if (sameValueZero(a, b)) return "equal"

  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return "different"
  }

  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date) || !(b instanceof Date)) return "different"
    return sameValueZero(a.getTime(), b.getTime()) ? "equal" : "different"
  }

  // The bound is checked before descending into a container, so `maxDepth: 0`
  // means "reference identity only".
  if (depth >= maxDepth) return "depth-limit"

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return "different"
    if (a.length !== b.length) return "different"
    let outcome: StructuralComparison = "equal"
    for (let index = 0; index < a.length; index += 1) {
      const element = compareAt(a[index], b[index], depth + 1, maxDepth)
      if (element === "different") return "different"
      if (element === "depth-limit") outcome = "depth-limit"
    }
    return outcome
  }

  if (!isPlainObject(a) || !isPlainObject(b)) return "different"

  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return "different"

  let outcome: StructuralComparison = "equal"
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return "different"
    const property = compareAt(a[key], b[key], depth + 1, maxDepth)
    if (property === "different") return "different"
    if (property === "depth-limit") outcome = "depth-limit"
  }
  return outcome
}

/**
 * Bounded structural comparison. Returns the raw three-state outcome so
 * callers can distinguish "proven different" from "gave up at the depth
 * bound" (diagnostics, tuning `maxDepth`).
 */
export function compareStructural(
  a: unknown,
  b: unknown,
  options?: StableValueOptions,
): StructuralComparison {
  return compareAt(a, b, 0, resolveMaxDepth(options))
}

/** True only when equality was PROVEN within the depth bound. */
export function structurallyEqual(
  a: unknown,
  b: unknown,
  options?: StableValueOptions,
): boolean {
  return compareStructural(a, b, options) === "equal"
}

/**
 * Returns `previous` when `next` is structurally identical to it, otherwise
 * `next`. Stateless form, for callers that already hold the previous value.
 */
export function retainStableValue<T>(
  previous: T,
  next: T,
  options?: StableValueOptions,
): T {
  return structurallyEqual(previous, next, options) ? previous : next
}

export type StableValueTracker<T> = {
  /** Feeds a new value in; gets back the reference consumers should use. */
  next(value: T): T
  /** The currently held reference, or `undefined` before the first `next`. */
  current(): T | undefined
  /** Drops the held reference (next call always returns its argument). */
  reset(): void
}

/**
 * Imperative tracker — the exact state machine the React hook wraps, minus
 * React. Holding the value in a box (rather than a bare variable) keeps
 * `undefined` a legal held value and distinguishable from "nothing held".
 */
export function createStableValueTracker<T>(
  options?: StableValueOptions,
): StableValueTracker<T> {
  let held: { value: T } | null = null
  return {
    next(value: T): T {
      if (held !== null && structurallyEqual(held.value, value, options)) {
        return held.value
      }
      held = { value }
      return value
    },
    current(): T | undefined {
      return held === null ? undefined : held.value
    },
    reset(): void {
      held = null
    },
  }
}
