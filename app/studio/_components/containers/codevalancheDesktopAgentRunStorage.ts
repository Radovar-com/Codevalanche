/**
 * Codevalanche Desktop agent run persistence for Studio chat: the localStorage
 * key that remembers the active desktop run per workspace/conversation/
 * workspace-root, the ?desktopRunId= URL restore hook, the should-poll
 * projection rule.
 *
 * Everything here is best-effort: the desktop run event log remains the
 * source of truth.
 */

import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection"
import {
  readRenamedWebStorageValue,
  resolveCodevalancheWindowWebStorage,
} from "../../../../lib/ui/codevalancheRenamedWebStorage.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

const CODEVALANCHE_DESKTOP_AGENT_RUN_STORAGE_PREFIX = "codevalanche-desktop:agent-run:"
/**
 * Announced in this window whenever a stored run id is written or cleared. A
 * same-window `localStorage` write fires no `storage` event, so the session
 * snapshot would otherwise not notice a run that starts after the last draft
 * write.
 */
export const CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT = "codevalanche-desktop:agent-run-stored"

export function getDesktopAgentRunStorageKey(
  workspaceId: string,
  conversationId: string,
  workspaceRoot: string,
  modelAuthorityIdentity: string,
) {
  const normalizedRoot = workspaceRoot.trim().replace(/\\/g, "/").toLowerCase()
  const normalizedAuthority = modelAuthorityIdentity.trim()
  const authoritySuffix = normalizedAuthority ? `:authority:${encodeURIComponent(normalizedAuthority)}` : ""
  return `${CODEVALANCHE_DESKTOP_AGENT_RUN_STORAGE_PREFIX}${workspaceId}:${conversationId}:${normalizedRoot}${authoritySuffix}`
}

export function shouldPollCodevalancheDesktopAgentProjection(projection: CodevalancheAgentStudioProjection | null): boolean {
  return isCodevalancheDesktopAgentRunLiveStatus(readCodevalancheAgentStudioLifecycleStatus(projection))
}

/**
 * The Studio's one rule for "this run is live", by status (audit CT-10: the
 * goal's cancel rule kept its own, shorter list): the run holds its
 * conversation's turn, `occupiesTurn` in the one status table
 * (`lib/agent/codevalancheAgentRunStatusTable.ts`). A run held at a remote
 * approval or a question is in, exactly like one executing (leaving the remote
 * approval out once made the composer read idle for a run the desktop was still
 * executing), and so is one whose Stop has landed but not finished.
 */
export function isCodevalancheDesktopAgentRunLiveStatus(status: string | null | undefined): boolean {
  return hasCodevalancheAgentRunStatusCapability(status, "occupiesTurn")
}

/**
 * Is this run stopped at a gate only a PERSON can open?
 *
 * A run waiting for an approval or an answer emits no events while it waits --
 * that is the whole point of waiting. Silence is therefore not evidence about
 * such a run, and no elapsed-time heuristic may be applied to it.
 *
 * A run that was cut off or ended waits for no answer, though its state keeps
 * its last question: it must not keep a newer run's live one off the screen.
 */
export function isCodevalancheDesktopAgentProjectionAwaitingPerson(
  projection: CodevalancheAgentStudioProjection | null,
): boolean {
  if (!projection || hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(projection), "endedForConversation")) return false
  return Boolean(projection.pendingApproval)
    || Boolean(projection.pendingRemoteApproval)
    || Boolean(projection.pendingUserQuestion)
    || hasCodevalancheAgentRunStatusCapability(projection.status, "awaitsPersonGate")
}

/**
 * Audit CT-07 (26 Sep 2026): a subscription-quota checkpoint that is still
 * waiting for its reset, or is being resumed. The run keeps status `running`
 * and journals nothing meanwhile, often for hours: silence is not staleness.
 */
const QUOTA_CHECKPOINT_STATUSES_STILL_WAITING: ReadonlySet<string> = new Set(["paused_quota", "claimed", "started", "resumed"])

export function shouldRestoreCodevalancheDesktopAgentProjection(
  projection: CodevalancheAgentStudioProjection | null,
  _nowMs = Date.now(),
  quotaCheckpoint: { readonly status: string } | null = null,
): boolean {
  if (!projection?.runId) return false
  if (quotaCheckpoint && QUOTA_CHECKPOINT_STATUSES_STILL_WAITING.has(quotaCheckpoint.status)) return true
  // THE STALENESS HEURISTIC MUST NOT JUDGE A RUN THAT IS WAITING FOR THE USER
  // (registry H96). A local `terminal.exec` approval leaves the projection at
  // status `running` with a `pendingApproval`, and the run then emits nothing
  // until it is answered. Measured on the installed 0.2.7776 (2026-09-22): the
  // approval sat for 55 minutes, so re-entering the conversation ran the branch
  // below, judged the LIVE run stale, dropped the projection AND erased the
  // stored run id -- the one breadcrumb back to it. The view came back with no
  // Stop button, no running indicator and no approval card, and the run could
  // never be answered from the conversation again.
  if (isCodevalancheDesktopAgentProjectionAwaitingPerson(projection)) return true
  if (!shouldPollCodevalancheDesktopAgentProjection(projection)) return true
  // This projection came from an authoritative restore. Productive work and
  // transport/worker heartbeats need not append timeline events; silence (or
  // an unknown event age) cannot revoke the run's observation/Stop identity.
  return true
}

export function readStoredDesktopAgentRunId(
  workspaceId: string,
  conversationId: string,
  workspaceRoot: string,
  modelAuthorityIdentity: string,
): string | null {
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: getDesktopAgentRunStorageKey(workspaceId, conversationId, workspaceRoot, modelAuthorityIdentity),
    validate: (raw) => raw.trim() || null,
  })
}

export function readDesktopAgentRunIdFromUrl(): string | null {
  if (typeof window === "undefined") return null
  try {
    const runId = new URLSearchParams(window.location.search).get("desktopRunId")?.trim()
    return runId || null
  } catch {
    return null
  }
}

export function writeStoredDesktopAgentRunId(
  workspaceId: string,
  conversationId: string,
  workspaceRoot: string,
  runId: string,
  modelAuthorityIdentity: string,
): void {
  if (typeof window === "undefined") return
  const safeRunId = runId.trim()
  if (!safeRunId) return
  try {
    window.localStorage.setItem(
      getDesktopAgentRunStorageKey(workspaceId, conversationId, workspaceRoot, modelAuthorityIdentity),
      safeRunId,
    )
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT))
  } catch {
    // Run restore is best-effort; the event log remains the source of truth.
  }
}

export function clearStoredDesktopAgentRunId(
  workspaceId: string,
  conversationId: string,
  workspaceRoot: string,
  modelAuthorityIdentity: string,
): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.removeItem(
      getDesktopAgentRunStorageKey(workspaceId, conversationId, workspaceRoot, modelAuthorityIdentity),
    )
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT))
  } catch {
    // Ignore storage cleanup failures; they should not block the composer.
  }
}
