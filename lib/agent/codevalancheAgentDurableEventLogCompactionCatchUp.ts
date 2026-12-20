import fs from "node:fs"
import path from "node:path"

import {
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"

/**
 * 22 Oct 2026 (owner's journal: 498 MB, 530,799 events, never compacted): the
 * archive compaction waited for an idle app, and an app with a live worker is
 * almost never idle -- every attempt said `not_idle:busy`, then the swap
 * refused any journal that had moved since its snapshot.
 *
 * A pass no longer needs the journal to stand still. It rewrites the snapshot
 * (lines 1..N, which no writer ever changes: appends only add after the
 * committed head) without any journal lock, and then CATCHES UP: the lines
 * other writers appended meanwhile are copied into the new journal verbatim, in
 * journal order, each checked against its audit entry and chained from the
 * previous MAC exactly as the tail extension checks them. A first round runs
 * outside the locks; the last one, under `initialize.lock` +
 * `events.append.lock` (the locks every append takes), copies the few lines
 * left and the swap follows inside the same hold. So the locks are held for
 * the tail only, never for the rewrite, and no append is lost or reordered.
 *
 * Copied lines were never rewritten: the ledger keeps covering 1..N, and the
 * audit chain verifies them as original lines. A copied line of a run the pass
 * archives is a refusal (that run is not settled after all); so is a journal
 * whose files were replaced, or a head the copied chain does not end on.
 */

/** How long after its expiry a lease still counts: a run whose lease lapsed this recently may be resuming. */
const LEASE_GRACE_MS = 60 * 60_000

/**
 * The runs something still holds: a durable run worker
 * (`worker-leases/<run>.worker.json`) or a run lease (`leases/<run>.lease.json`)
 * that has not expired (or lapsed within the grace), or that cannot be read.
 * A run named here is never rewritten, whatever its age.
 */
export function readCodevalancheAgentJournalHeldRunIds(rootDir: string, nowMs = Date.now()): Set<string> {
  const held = new Set<string>()
  for (const [folder, suffix] of [["worker-leases", ".worker.json"], ["leases", ".lease.json"]] as const) {
    const directory = path.join(/*turbopackIgnore: true*/ rootDir, folder)
    let names: string[] = []
    try {
      names = fs.readdirSync(/*turbopackIgnore: true*/ directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue
      throw error
    }
    for (const name of names) {
      if (!name.endsWith(suffix)) continue
      let runId: string
      try { runId = decodeURIComponent(name.slice(0, -suffix.length)) } catch { continue }
      let expiresAt = Number.NaN
      try {
        const lease = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ directory, name), "utf8")) as { expiresAt?: unknown }
        expiresAt = typeof lease.expiresAt === "string" ? Date.parse(lease.expiresAt) : Number.NaN
      } catch {
        // Unreadable (being written, or damaged): held.
      }
      if (!Number.isFinite(expiresAt) || expiresAt + LEASE_GRACE_MS > nowMs) held.add(runId)
    }
  }
  return held
}

/** Why runs were not archived; the owner's log line says it when a pass finds nothing to move. */
export type CodevalancheAgentJournalCompactionHeldRuns = {
  /** Not finished (no `run.finished` / `run.failed` / `run.cancelled`). */
  open: number
  /** Finished, with an approval or a question still open. */
  awaitingUser: number
  /** Finished within the retention window. */
  recent: number
  /** Finished and old, but a worker or a lease still holds it. */
  held: number
}

/**
 * The runs a pass rewrites: finished, settled (no approval or question open),
 * last written before the cutoff, and held by no worker or lease.
 */
export function selectCodevalancheAgentJournalCompactionRuns(
  index: Pick<CodevalancheAgentDurableEventLogIndex, "summaries">,
  cutoffMs: number,
  heldRunIds: ReadonlySet<string>,
): { eligible: Set<string>; heldBack: CodevalancheAgentJournalCompactionHeldRuns } {
  const eligible = new Set<string>()
  const heldBack: CodevalancheAgentJournalCompactionHeldRuns = { open: 0, awaitingUser: 0, recent: 0, held: 0 }
  for (const summary of index.summaries.values()) {
    if (!summary.terminal) { heldBack.open += 1; continue }
    if (summary.pendingApprovalIds.length > 0 || summary.pendingUserQuestionId !== null) { heldBack.awaitingUser += 1; continue }
    const endedAt = Date.parse(summary.lastTs)
    if (!Number.isFinite(endedAt) || endedAt > cutoffMs) { heldBack.recent += 1; continue }
    if (heldRunIds.has(summary.runId)) { heldBack.held += 1; continue }
    eligible.add(summary.runId)
  }
  return { eligible, heldBack }
}

