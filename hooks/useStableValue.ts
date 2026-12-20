"use client"

import { useRef } from "react"

// Relative + explicit extension on purpose: these bindings are exercised
// directly under `node --test`, which does not resolve the `@/` alias.
import {
  structurallyEqual,
  type StableValueOptions,
} from "../lib/ui/stableValue.ts"

/**
 * Returns the PREVIOUS reference whenever the incoming value is structurally
 * identical to it (V-271). Consumers keyed on referential identity —
 * `useMemo`/`useEffect` deps, `React.memo` children — stop re-running on data
 * that was merely rebuilt.
 *
 * Use it at the boundary where fresh objects are minted every render/poll:
 *
 * ```ts
 * const files = useStableValue(response.files)
 * useEffect(() => { ... }, [files]) // fires on real change only
 * ```
 *
 * Semantics (NaN, Date, undefined-vs-missing key, depth bound, cycles) are
 * defined and pinned in `lib/ui/stableValue.ts`. This file is only the React
 * binding; all logic lives in the pure core so it is testable without a
 * renderer.
 *
 * Storing the value in a ref box is deliberate: `undefined` must be a legal
 * held value, distinct from "nothing held yet".
 */
export function useStableValue<T>(value: T, options?: StableValueOptions): T {
  const held = useRef<{ value: T } | null>(null)

  if (held.current === null || !structurallyEqual(held.current.value, value, options)) {
    held.current = { value }
  }

  return held.current.value
}
