// Disclosure state for a grouped transcript: which tool groups are open, and
// which individual calls have their details showing.
//
// This sits on top of the grouping core in ./toolCallGrouping.ts and does not
// re-implement any of it. Two distinct axes are modelled here on purpose:
//
//   VISIBILITY  -- is the row on screen at all (group open or closed)
//   DETAIL      -- is that row's payload expanded (arguments, output)
//
// Conflating them is what produces the defect this module is built against: a
// failed call hidden inside a folded run of successes. A failure must always be
// on the VISIBILITY side no matter what the user last clicked; its DETAIL stays
// at whatever the user chose, because forcing payloads open would bury the
// failure in noise instead of surfacing it.

import {
  isCollapsibleTranscriptRow,
  type TranscriptGroupedItem,
  type TranscriptToolCallGroup,
} from "./toolCallGrouping.ts"

type TranscriptDisclosure = "collapsed" | "expanded"

/**
 * Why a group is in the state it is in. "forced_visible" is the only value a
 * user interaction cannot override, and it exists solely for the failure rule.
 */
type TranscriptDisclosureReason =
  | "default"
  | "user_expanded"
  | "forced_visible"

export interface TranscriptDisclosureState {
  readonly expandedGroupIds: ReadonlySet<string>
  readonly expandedCallIds: ReadonlySet<string>
}

export interface ResolvedGroupDisclosure {
  readonly disclosure: TranscriptDisclosure
  /** True when the rule -- not the user -- decided. A forced group has no usable collapse control. */
  readonly forced: boolean
  readonly reason: TranscriptDisclosureReason
}

export const EMPTY_TRANSCRIPT_DISCLOSURE_STATE: TranscriptDisclosureState = {
  expandedGroupIds: new Set<string>(),
  expandedCallIds: new Set<string>(),
}

/**
 * Does this group contain anything that must not be hidden?
 *
 * Reuses the grouping core's own predicate rather than restating the outcome
 * list, so the two layers can never drift into disagreeing about what "settled
 * and successful" means.
 */
export function toolGroupHidesNonCollapsibleRow(
  group: TranscriptToolCallGroup,
): boolean {
  return group.rows.some((row) => !isCollapsibleTranscriptRow(row))
}

/**
 * Resolve a group's disclosure.
 *
 * Precedence, highest first:
 *  1. a group containing a failed/warned/running/approval row is EXPANDED and
 *     forced -- this is the fail-visible rule and it outranks the user;
 *  2. the user's explicit expansion;
 *  3. collapsed by default.
 */
export function resolveToolGroupDisclosure(
  state: TranscriptDisclosureState,
  group: TranscriptToolCallGroup,
): ResolvedGroupDisclosure {
  if (toolGroupHidesNonCollapsibleRow(group)) {
    return { disclosure: "expanded", forced: true, reason: "forced_visible" }
  }
  if (state.expandedGroupIds.has(group.groupId)) {
    return { disclosure: "expanded", forced: false, reason: "user_expanded" }
  }
  return { disclosure: "collapsed", forced: false, reason: "default" }
}

/**
 * Every row id the user can see, honouring the forced rule.
 *
 * This is the oracle the failure-visibility tests assert against: it answers
 * "what is actually on screen", not "what did we intend to put on screen".
 */
export function listDisclosedRowIds(
  state: TranscriptDisclosureState,
  items: readonly TranscriptGroupedItem[],
): string[] {
  const visible: string[] = []
  for (const item of items) {
    if (item.type === "row") {
      visible.push(item.row.id)
      continue
    }
    if (resolveToolGroupDisclosure(state, item).disclosure === "expanded") {
      for (const row of item.rows) visible.push(row.id)
    }
  }
  return visible
}

/** Details of an individual call. Collapsed by default; purely the user's choice. */
export function isCallDetailExpanded(
  state: TranscriptDisclosureState,
  callId: string,
): boolean {
  return state.expandedCallIds.has(callId)
}

export function toggleGroupDisclosure(
  state: TranscriptDisclosureState,
  groupId: string,
): TranscriptDisclosureState {
  return { ...state, expandedGroupIds: toggleMember(state.expandedGroupIds, groupId) }
}

export function toggleCallDetail(
  state: TranscriptDisclosureState,
  callId: string,
): TranscriptDisclosureState {
  return { ...state, expandedCallIds: toggleMember(state.expandedCallIds, callId) }
}

/**
 * Carry disclosure across a re-derivation.
 *
 * A group's id comes from the first row of its run, so an APPEND leaves it
 * intact and expansion survives without help. A PREPEND (loading older history)
 * or a re-split does change the id, and a naive state would silently collapse a
 * group the user had opened -- the transcript closing itself under the reader.
 *
 * So expansion is carried by ROW MEMBERSHIP, not by group id: any new group
 * containing a row that belonged to a previously expanded group stays expanded.
 * Ids of groups that are no longer present are kept rather than pruned, so a
 * group that disappears across a refetch and returns comes back as the user
 * left it.
 */
export function reconcileDisclosureOnRederive(
  state: TranscriptDisclosureState,
  previousItems: readonly TranscriptGroupedItem[],
  nextItems: readonly TranscriptGroupedItem[],
): TranscriptDisclosureState {
  const expandedRowIds = new Set<string>()
  for (const item of previousItems) {
    if (item.type !== "tool_group") continue
    if (!state.expandedGroupIds.has(item.groupId)) continue
    for (const row of item.rows) expandedRowIds.add(row.id)
  }

  const nextExpanded = new Set(state.expandedGroupIds)
  for (const item of nextItems) {
    if (item.type !== "tool_group") continue
    if (item.rows.some((row) => expandedRowIds.has(row.id))) {
      nextExpanded.add(item.groupId)
    }
  }

  return { ...state, expandedGroupIds: nextExpanded }
}

function toggleMember(source: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(source)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}
