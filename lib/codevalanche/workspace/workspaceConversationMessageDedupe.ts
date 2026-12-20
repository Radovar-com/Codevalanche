import { withCarriedConversationMessageAnnotations } from "./workspaceConversationMessageAnnotations.ts"
import type { CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage } from "./workspaceConversationMessages.ts"

type Message = CodevalancheWorkspaceConversationMessage

// Lot G — G3 (TR-08): exported so the report prefers the same copy storage keeps.
export function hasCanonicalCodevalancheDesktopRunMessageProvenance(message: Message): boolean {
  return Boolean(
    message.runId
    && message.id === `desktop-run-${message.role}:${message.runId}`
    && message.runtimeProvenance?.v === 1
    && message.runtimeProvenance.kind === "codevalanche_desktop_agent_run"
    && message.runtimeProvenance.runId === message.runId
    && message.runtimeProvenance.role === message.role
  )
}

export type ConversationMessageDedupeSurvivor = { sourceIndex: number; message: Message }

/**
 * F05 (owner, 9 Oct 2026): A TURN'S ROW HAS ONE OWNER. Who wrote a copy is read
 * off the copy itself, never off when it arrived:
 *  2  the OWNER's terminal answer: the server's canonical row that the run's end
 *     wrote together with its completion receipt (`projectionCompleted`, only
 *     ever set for a run with a terminal event, bound to that event);
 *  1  the server's turn SO FAR: a canonical row written before the run ended
 *     (an interrupted turn, a turn parked on the person, a stale read);
 *  0  a FALLBACK copy: anything the server did not stamp -- the Studio's
 *     end-of-turn POST, the automation runner's thread, an import.
 * A copy never replaces a higher rank; the owner's write replaces every lower
 * one whenever it lands.
 */
export function rankCodevalancheConversationTurnCopy(message: Message): 0 | 1 | 2 {
  if (!hasCanonicalCodevalancheDesktopRunMessageProvenance(message)) return 0
  return message.runtimeProvenance?.projectionCompleted === true ? 2 : 1
}

/**
 * The storage dedupe the workspace ledger applies on every write: one row per
 * conversation message id and per conversation (runId, role); a later copy
 * replaces an earlier one of the same or a lower rank
 * (`rankCodevalancheConversationTurnCopy`) and never one of a higher rank. Each
 * survivor names the input row it came from, so a conversation store can turn
 * the result into exact row operations.
 *
 * THE TERMINAL ANSWER WINS (experiment §9.2). A turn's answer was written by up
 * to three writers within 200 ms, each from the run state it happened to read,
 * and their writes are not ordered with their reads: a writer that read the run
 * `interrupted` or mid-answer can land after the one that read its end. RETIRED
 * HERE: "a completed projection receipt survives replacement" -- the later body
 * replaced the final answer and inherited the receipt, so the saved turn read
 * "The run was interrupted..." (or half an answer) marked as complete.
 */
function planConversationMessageStorageDedupe(
  entries: readonly Message[],
  normalizeConversationId: (value?: string | null) => string,
): ConversationMessageDedupeSurvivor[] {
  const retained: ConversationMessageDedupeSurvivor[] = []
  for (const [sourceIndex, entry] of entries.entries()) {
    const conversationId = normalizeConversationId(entry.conversationId)
    const duplicateIndex = retained.findIndex(({ message: candidate }) => {
      if (normalizeConversationId(candidate.conversationId) !== conversationId) return false
      if (candidate.id === entry.id) return true
      return Boolean(
        candidate.runId &&
        entry.runId &&
        candidate.runId === entry.runId &&
        candidate.role === entry.role,
      )
    })
    // #75/#90: the copy that survives keeps what the other copy knew of how the turn was shown.
    if (duplicateIndex >= 0) {
      const kept = retained[duplicateIndex]
      const keptRank = rankCodevalancheConversationTurnCopy(kept.message)
      const entryRank = rankCodevalancheConversationTurnCopy(entry)
      if (keptRank > entryRank) {
        retained[duplicateIndex] = { ...kept, message: withCarriedConversationMessageAnnotations(kept.message, entry, { final: keptRank === 2 }) }
        continue
      }
      retained.splice(duplicateIndex, 1)
      retained.push({ sourceIndex, message: withCarriedConversationMessageAnnotations(entry, kept.message, { final: entryRank === 2 }) })
      continue
    }
    retained.push({ sourceIndex, message: entry })
  }
  return retained
}

/**
 * The same rule applied until nothing changes. One pass is almost always
 * final; a row that matched two earlier rows (one by id, another by run) is
 * resolved now instead of at the next write. The per-conversation store relies
 * on stored rows being unique by id and by (runId, role).
 */
export function planConversationMessageStorageDedupeToFixpoint(
  entries: readonly Message[],
  normalizeConversationId: (value?: string | null) => string,
): ConversationMessageDedupeSurvivor[] {
  let survivors = planConversationMessageStorageDedupe(entries, normalizeConversationId)
  for (;;) {
    const again = planConversationMessageStorageDedupe(survivors.map((survivor) => survivor.message), normalizeConversationId)
    if (again.length === survivors.length) return survivors
    survivors = again.map((survivor) => ({
      sourceIndex: survivors[survivor.sourceIndex].sourceIndex,
      message: survivor.message,
    }))
  }
}
