import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
// Deterministic folding of consecutive tool-call rows in a long transcript.
//
// The transcript of a long session is dominated by settled tool calls that the
// user has already stopped caring about. Folding a run of them into one row is
// the only way the interesting rows stay reachable. What must NEVER fold:
// failures, anything still running, approvals, and input requests — those are
// the rows a user scrolls a long transcript to find, so collapsing them would
// hide exactly the truth the transcript exists to carry.
//
// Everything here is pure: same input rows, same output. No DOM, no clock, no
// randomness — group identity is derived from the first row of a run so an
// expanded group survives new rows arriving after it.

export type TranscriptRowKind =
  | "tool_call"
  | "approval"
  | "input_request"
  | "message"
  | "other"

// "warned" is separate from "failed" on purpose: a warning is not a failure, but
// it is still something the user must be able to see without expanding a group,
// so both are non-collapsible. Anything an adapter cannot classify maps here
// rather than to "ok" — the fail-closed direction is toward staying visible.
export type TranscriptRowOutcome = "ok" | "warned" | "failed" | "running"

export interface TranscriptRow {
  readonly id: string
  readonly kind: TranscriptRowKind
  readonly outcome: TranscriptRowOutcome
  // Coarse identity used for the summary breakdown ("read_file", "run_command").
  // Rows without one are counted under UNLABELLED_TOOL_ROW_LABEL rather than
  // being dropped, so the summary count always equals the folded row count.
  readonly label?: string | null
}

// Two rows folded into one summary row saves no vertical space and costs the
// user the detail of both. Three is the smallest run where folding is a net win.
export const MIN_COLLAPSIBLE_TOOL_GROUP_SIZE = 3

export const UNLABELLED_TOOL_ROW_LABEL = "tool call"

interface ToolCallGroupSummaryPart {
  readonly label: string
  readonly count: number
}

interface ToolCallGroupSummary {
  readonly rowCount: number
  // First-appearance order: deterministic, and it reads in the order the work
  // actually happened rather than in an order invented by sorting.
  readonly parts: readonly ToolCallGroupSummaryPart[]
  readonly label: string
}

export interface TranscriptToolCallGroup {
  readonly type: "tool_group"
  // Stable across appends: derived from the first row of the run, which does not
  // move when later rows join the run or when unrelated rows land after it.
  readonly groupId: string
  readonly rows: readonly TranscriptRow[]
  readonly summary: ToolCallGroupSummary
}

interface TranscriptStandaloneRow {
  readonly type: "row"
  readonly row: TranscriptRow
}

export type TranscriptGroupedItem = TranscriptToolCallGroup | TranscriptStandaloneRow

/**
 * A row may fold away only when it is a settled, successful tool call.
 *
 * Deliberately narrow: a row that is running, warned, failed, an approval, or an
 * input request stays individually visible no matter how long the surrounding
 * run is.
 */
export function isCollapsibleTranscriptRow(row: TranscriptRow): boolean {
  return row.kind === "tool_call" && row.outcome === "ok"
}

export function buildToolCallGroupId(firstRowId: string): string {
  return `tool-group:${firstRowId}`
}

export function summarizeToolCallGroup(
  rows: readonly TranscriptRow[],
): ToolCallGroupSummary {
  const countByLabel = new Map<string, number>()
  for (const row of rows) {
    const label = normalizeToolRowLabel(row.label)
    countByLabel.set(label, (countByLabel.get(label) ?? 0) + 1)
  }

  const parts = [...countByLabel.entries()].map(([label, count]) => ({ label, count }))
  return {
    rowCount: rows.length,
    parts,
    label: studioT("studio.count.toolCalls", { count: rows.length }),
  }
}

/**
 * Fold every run of >= MIN_COLLAPSIBLE_TOOL_GROUP_SIZE consecutive collapsible
 * rows into a single group; emit everything else, in order, untouched.
 *
 * A non-collapsible row terminates the run it interrupts. So `ok ok FAIL ok ok`
 * yields three items — two short runs (each below the threshold, therefore left
 * expanded) with the failure visible between them — and never a group that
 * swallows the failure.
 */
export function groupConsecutiveToolCalls(
  rows: readonly TranscriptRow[],
): TranscriptGroupedItem[] {
  const items: TranscriptGroupedItem[] = []
  let run: TranscriptRow[] = []

  const flushRun = () => {
    if (run.length === 0) return
    if (run.length >= MIN_COLLAPSIBLE_TOOL_GROUP_SIZE) {
      items.push({
        type: "tool_group",
        groupId: buildToolCallGroupId(run[0]!.id),
        rows: run,
        summary: summarizeToolCallGroup(run),
      })
    } else {
      for (const row of run) {
        items.push({ type: "row", row })
      }
    }
    run = []
  }

  for (const row of rows) {
    if (isCollapsibleTranscriptRow(row)) {
      run.push(row)
      continue
    }
    flushRun()
    items.push({ type: "row", row })
  }
  flushRun()

  return items
}

/**
 * Rows the user can see without expanding anything. Used by the tests that pin
 * "a failure is never hidden" and "an approval is never collapsed" — the claim
 * is checked against what the surface actually renders, not against intent.
 */
export function listVisibleTranscriptRowIds(
  items: readonly TranscriptGroupedItem[],
  expandedGroupIds: ReadonlySet<string> = new Set(),
): string[] {
  const visible: string[] = []
  for (const item of items) {
    if (item.type === "row") {
      visible.push(item.row.id)
      continue
    }
    if (expandedGroupIds.has(item.groupId)) {
      for (const row of item.rows) {
        visible.push(row.id)
      }
    }
  }
  return visible
}

/**
 * How many underlying rows a list of items stands for.
 *
 * A group is one item but many rows, so any count shown to the user has to be
 * computed from this and not from `items.length` — otherwise "12 older entries"
 * silently means "12 older items", and folding makes the number lie.
 */
export function countTranscriptItemRows(
  items: readonly TranscriptGroupedItem[],
): number {
  let total = 0
  for (const item of items) {
    total += item.type === "row" ? 1 : item.rows.length
  }
  return total
}

/**
 * Split items into what a budget shows and what it defers.
 *
 * Deferred is NOT discarded — the caller is expected to offer the rest. The
 * split exists so a long session renders a bounded list, not so old activity
 * becomes unreachable.
 */
export function splitTranscriptItemsByBudget(
  items: readonly TranscriptGroupedItem[],
  budget: number,
): { visible: TranscriptGroupedItem[]; deferred: TranscriptGroupedItem[]; deferredRowCount: number } {
  const safeBudget = Math.max(0, Math.floor(budget))
  const visible = items.slice(0, safeBudget)
  const deferred = items.slice(safeBudget)
  return { visible, deferred, deferredRowCount: countTranscriptItemRows(deferred) }
}

export function isToolCallGroupExpanded(
  expandedGroupIds: ReadonlySet<string>,
  groupId: string,
): boolean {
  return expandedGroupIds.has(groupId)
}

/**
 * Returns a NEW set; never mutates the caller's. Toggling an id that no longer
 * appears in the transcript is harmless and is deliberately not pruned — a group
 * that briefly disappears (a refetch, a filter) and comes back must come back
 * expanded, so the set is keyed by identity and outlives any single render.
 */
export function toggleToolCallGroupExpansion(
  expandedGroupIds: ReadonlySet<string>,
  groupId: string,
): Set<string> {
  const next = new Set(expandedGroupIds)
  if (next.has(groupId)) {
    next.delete(groupId)
  } else {
    next.add(groupId)
  }
  return next
}

function normalizeToolRowLabel(label: string | null | undefined): string {
  const trimmed = (label ?? "").trim()
  return trimmed.length > 0 ? trimmed : UNLABELLED_TOOL_ROW_LABEL
}
