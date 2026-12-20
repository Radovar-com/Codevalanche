/**
 * Holds the sidebar's row order still while the pointer is over the list.
 *
 * The defect (D23, measured on 0.2.6485, 2026-09-04): every sidebar list is
 * sorted by recency, and a run finishing rewrites `updatedAt`. The list
 * re-sorted under the cursor mid-reach and twice a click meant for row 2 landed
 * on the conversation that had just moved into row 2 — a prompt was sent to
 * "Tell me what is this project about?" instead of "Write README.md". Nothing
 * about the click was wrong; the target moved after the user aimed at it.
 *
 * The rule: while the pointer is over the list the ORDER is a snapshot. Rows
 * still re-render (titles, timestamps, running marks all stay live) and rows
 * that disappear still disappear — only their positions are pinned. Rows that
 * appear while the order is frozen go to the END, because inserting one at the
 * top is exactly the shift this exists to prevent.
 *
 * No React here: the ordering rule is data in, data out, so it is testable
 * under `node --test` and the sidebar cannot fork it.
 */

/**
 * How long the pointer may rest motionless over the list before the order is
 * released. Without this a mouse parked over the sidebar would freeze the list
 * for the rest of the session; with it, a reader who is not tracking a row gets
 * a live list again. Movement restarts the period, so the freeze holds for as
 * long as the pointer is actually being aimed.
 */
export const CODEVALANCHE_STUDIO_SIDEBAR_ORDER_FREEZE_QUIET_MS = 2500

/**
 * Reorder `entries` onto a frozen order.
 *
 * `frozenOrder` null (or empty) means "not frozen": the incoming order — which
 * is already the freshly sorted one — is returned untouched, and as the SAME
 * array, so the memos and children downstream of a list nobody is pointing at
 * see no change at all.
 *
 * Deterministic in both arguments, so re-running it on the same render inputs
 * produces the same list. That is what lets the caller keep the snapshot in
 * state and recompute during render without the order drifting.
 */
export function freezeCodevalancheStudioSidebarOrder<T>(input: {
  entries: T[]
  keyOf: (entry: T) => string
  frozenOrder: readonly string[] | null | undefined
}): T[] {
  const entries = Array.isArray(input.entries) ? input.entries : []
  const frozenOrder = input.frozenOrder
  if (!frozenOrder || frozenOrder.length === 0) return entries

  const byKey = new Map<string, T[]>()
  for (const entry of entries) {
    const key = input.keyOf(entry)
    const bucket = byKey.get(key)
    // Duplicate keys are not supposed to happen, but a list that silently drops
    // a row is worse than one that renders it twice, so both are kept.
    if (bucket) bucket.push(entry)
    else byKey.set(key, [entry])
  }

  const held: T[] = []
  const taken = new Set<string>()
  for (const key of frozenOrder) {
    const bucket = byKey.get(key)
    if (!bucket || taken.has(key)) continue
    taken.add(key)
    held.push(...bucket)
  }
  // Everything the snapshot did not know about, in the order the fresh sort put
  // it in, appended so that nothing already on screen shifts.
  for (const entry of entries) {
    if (!taken.has(input.keyOf(entry))) held.push(entry)
  }
  // A held order that matches the fresh one is the fresh one: returning the
  // input keeps every downstream memo and child untouched on the common path,
  // which is most renders, because most updates do not move a row.
  return held.every((entry, index) => entry === entries[index]) && held.length === entries.length
    ? entries
    : held
}

/** The render key list a freeze snapshot is made of. */
export function readCodevalancheStudioSidebarOrder<T>(
  entries: readonly T[],
  keyOf: (entry: T) => string,
): string[] {
  return (Array.isArray(entries) ? entries : []).map(keyOf)
}
