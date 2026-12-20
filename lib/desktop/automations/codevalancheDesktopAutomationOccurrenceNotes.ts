import { z } from "zod"

import { createBoundedJsonLedger } from "../../codevalanche/workspace/workspaceLedger.ts"
import type { CodevalancheDesktopAutomationDeliveryProjectionEvent } from "../codevalancheDesktopAutomationDeliveryContract.ts"
import type { CodevalancheDesktopAutomationOccurrenceNote } from "../codevalancheDesktopAutomationTypes.ts"

/**
 * H-L6-04 (owner decision D-R11-2, option a): the occurrences the native
 * authority declined to start, kept so the history can say "Skipped at 03:30"
 * or "Deferred at 03:30" and why.
 *
 * A separate ledger on purpose. Run history is read by the list badge, the
 * failure streak behind the cooldown, retry and the background services; a
 * note in that ledger would be counted by all of them. Nothing here is a run.
 *
 * Bounded at the newest 50 notes per automation. Old skip notes are
 * information, not history anybody asked to keep, so the tail is evicted
 * silently. The overall cap is that bound times the definitions cap, so it only
 * bites when notes of deleted automations were somehow left behind.
 */
const CODEVALANCHE_DESKTOP_AUTOMATION_OCCURRENCE_NOTES_PER_AUTOMATION = 50
/** Mirrors the definitions cap of the store (which imports this module, so it cannot be imported back). */
const AUTOMATION_DEFINITIONS_MAX = 100
const OCCURRENCE_NOTES_MAX = CODEVALANCHE_DESKTOP_AUTOMATION_OCCURRENCE_NOTES_PER_AUTOMATION * AUTOMATION_DEFINITIONS_MAX

const occurrenceNoteSchema = z.object({
  projectionId: z.string().min(1).max(256),
  authorityId: z.string().min(1).max(256),
  automationId: z.string().min(1).max(256),
  scheduledForMs: z.number().int().nonnegative(),
  occurredAtMs: z.number().int().nonnegative(),
  skipReason: z.enum(["misfire_policy", "cooldown", "previous_run_running"]),
})

/** Newest decision first; ties broken by slot, then identity, so retention is deterministic. */
function occurrenceNoteSortKey(note: CodevalancheDesktopAutomationOccurrenceNote): string {
  return `${String(note.occurredAtMs).padStart(16, "0")}:${String(note.scheduledForMs).padStart(16, "0")}:${note.projectionId}`
}

/** `entries` arrive newest first (the ledger sorts before retention). */
function retainCodevalancheDesktopAutomationOccurrenceNotes(
  entries: CodevalancheDesktopAutomationOccurrenceNote[],
  max: number,
): CodevalancheDesktopAutomationOccurrenceNote[] {
  const kept = new Map<string, number>()
  const retained: CodevalancheDesktopAutomationOccurrenceNote[] = []
  for (const entry of entries) {
    const count = kept.get(entry.automationId) ?? 0
    if (count >= CODEVALANCHE_DESKTOP_AUTOMATION_OCCURRENCE_NOTES_PER_AUTOMATION) continue
    kept.set(entry.automationId, count + 1)
    retained.push(entry)
  }
  return retained.slice(0, max)
}

const automationOccurrenceNotesLedger = createBoundedJsonLedger<CodevalancheDesktopAutomationOccurrenceNote>({
  relativePath: "automations/occurrence-notes.json",
  entrySchema: occurrenceNoteSchema as z.ZodType<CodevalancheDesktopAutomationOccurrenceNote>,
  max: OCCURRENCE_NOTES_MAX,
  sortKey: occurrenceNoteSortKey,
  dedupKey: (note) => note.projectionId,
  retainEntries: retainCodevalancheDesktopAutomationOccurrenceNotes,
})

/**
 * Persists the note for one `occurrence_skipped` projection. Every field is the
 * projection's; the automation id is the last segment of the authority id, the
 * same reading the projector already uses. Replaying a projection id is a no-op.
 */
export async function recordAutomationOccurrenceNote(input: {
  readonly workspaceRoot: string
  readonly projection: CodevalancheDesktopAutomationDeliveryProjectionEvent
}): Promise<void> {
  const projection = input.projection
  if (projection.kind !== "occurrence_skipped") return
  const automationId = projection.authorityId.split(":").at(-1) ?? ""
  if (!automationId) return
  await automationOccurrenceNotesLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => existing.some((note) => note.projectionId === projection.projectionId)
      ? existing
      : [...existing, {
        projectionId: projection.projectionId,
        authorityId: projection.authorityId,
        automationId,
        scheduledForMs: projection.scheduledForMs,
        occurredAtMs: projection.occurredAtMs,
        skipReason: projection.skipReason,
      }],
  })
}

export async function pruneAutomationOccurrenceNotes(input: {
  readonly workspaceRoot: string
  readonly automationId: string
}): Promise<void> {
  await automationOccurrenceNotesLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => existing.filter((note) => note.automationId !== input.automationId),
  })
}
