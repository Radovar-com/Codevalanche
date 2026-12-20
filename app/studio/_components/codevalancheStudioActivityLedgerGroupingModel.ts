// Adapts activity-ledger entries onto the provider-neutral transcript grouping
// core, so the ledger of a long session folds its settled tool calls without the
// grouping rules having to know anything about ledger schemas.
//
// The mapping is fail-closed toward visibility: only an entry that is a tool
// call AND reported "pass" is eligible to fold. A blocked entry, a warned entry,
// an agent run, a workspace activity, or a status this adapter does not
// recognise all stay individually visible.

import type { CodevalancheWorkspaceActivityLedgerEntry } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
// Relative specifier on purpose: the node test runner strips types but does not
// resolve the "@/" alias, so a VALUE import has to be relative to stay testable.
import {
  groupConsecutiveToolCalls,
  type TranscriptGroupedItem,
  type TranscriptRow,
  type TranscriptRowOutcome,
} from "./transcript/toolCallGrouping.ts"
import { deriveTranscriptRows } from "./transcript/timelineRowModel.ts"
import {
  reconcileDisclosureOnRederive,
  type TranscriptDisclosureState,
} from "./transcript/disclosureState.ts"

export function toActivityLedgerTranscriptRow(
  entry: CodevalancheWorkspaceActivityLedgerEntry,
): TranscriptRow {
  return {
    id: entry.id,
    kind: entry.kind === "tool_call" ? "tool_call" : "other",
    outcome: mapActivityLedgerOutcome(entry),
    label: entry.toolName ?? entry.title,
  }
}

export interface GroupedActivityLedgerEntries {
  readonly items: readonly TranscriptGroupedItem[]
  readonly entriesById: ReadonlyMap<string, CodevalancheWorkspaceActivityLedgerEntry>
  /**
   * Render key per row id, from the transcript row model. Derived from the
   * entry's own identity, never from its position, so newer activity landing
   * above an existing row does not re-key it.
   */
  readonly rowKeyByRowId: ReadonlyMap<string, string>
}

export function groupActivityLedgerEntries(
  entries: readonly CodevalancheWorkspaceActivityLedgerEntry[],
): GroupedActivityLedgerEntries {
  // The row model runs FIRST, before grouping. It is what refuses an entry with
  // no id -- a row with no identity cannot be keyed and would collide with every
  // other such row -- and what assigns the append-safe key the list renders by.
  const derived = deriveTranscriptRows(entries.map(toActivityLedgerTranscriptRow))
  const rows: TranscriptRow[] = []
  const rowKeyByRowId = new Map<string, string>()
  for (const row of derived) {
    rows.push({ id: row.eventId, kind: row.kind, outcome: row.outcome, label: row.label })
    // First occurrence wins: the ledger addresses an entry by id, so a repeated
    // id cannot be rendered as two distinct entries however it is keyed.
    if (!rowKeyByRowId.has(row.eventId)) rowKeyByRowId.set(row.eventId, row.key)
  }

  const entriesById = new Map<string, CodevalancheWorkspaceActivityLedgerEntry>()
  for (const entry of entries) {
    const id = entry.id.trim()
    // Only ids the row model kept: an entry the list cannot key must not be
    // reachable through the map either, or the two disagree about what exists.
    if (!rowKeyByRowId.has(id)) continue
    entriesById.set(id, entry)
  }

  return {
    items: groupConsecutiveToolCalls(rows),
    entriesById,
    rowKeyByRowId,
  }
}

/**
 * Carry the ledger's disclosure across a re-derivation.
 *
 * A group id comes from the first row of its run, so newer activity arriving
 * ABOVE an expanded group changes that group's id. Without this step the
 * expanded group silently collapses while the user is reading it. Expansion is
 * therefore carried by row membership, which is what
 * `reconcileDisclosureOnRederive` does.
 */
export function reconcileActivityLedgerDisclosure(
  state: TranscriptDisclosureState,
  previous: GroupedActivityLedgerEntries | null,
  next: GroupedActivityLedgerEntries,
): TranscriptDisclosureState {
  return reconcileDisclosureOnRederive(state, previous?.items ?? [], next.items)
}

function mapActivityLedgerOutcome(
  entry: CodevalancheWorkspaceActivityLedgerEntry,
): TranscriptRowOutcome {
  if (entry.status === "blocked") return "failed"
  if (entry.status === "pass") return "ok"
  // "warn", "neutral", and anything a future schema adds: keep the row visible.
  return "warned"
}
