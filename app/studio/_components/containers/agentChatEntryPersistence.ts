"use client"

import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"

export type AgentChatEntryPersistenceRunContext = {
  workspaceId: string
  conversationId: string
  conversationKey: string
}

export type AgentChatEntryPersistenceToast = {
  kind: "error"
  message: string
}

/**
 * The toast for entries the server did not accept. It says what is really kept:
 * `persistStudioChatLocalEntries` leaves the unsynced entries in the renderer's
 * `localStorage` (the last 40 of the conversation) and `AgentChatContainer` posts
 * them again when that conversation is opened. The Tauri shell serves the Studio
 * from one origin per installation (live register #30), so that storage, and the
 * retry, survive a restart. A function, so the reader's language applies when it
 * is raised.
 */
function formatAgentChatLocalEntrySyncFailureMessage(): string {
  return studioT("studio.run.lastMessageNotSynced")
}

const AGENT_CHAT_REGENERATE_DELETE_FAILURE_MESSAGE =
  "Regenerated answer saved, but the old turn could not be removed from the server yet."

/**
 * Conversation persistence is an acknowledged outbox sync, not part of the
 * model run's terminal state. Callers must release their running UI as soon as
 * the authoritative result is available; a slow or stuck local HTTP response
 * may keep syncing in the background without holding the composer hostage.
 */
export function continueAgentChatPersistenceInBackground(input: {
  persist: () => Promise<unknown>
  onPersisted?: (value: true) => void
  onToast: (toast: AgentChatEntryPersistenceToast) => void
}): void {
  void input.persist()
    .then((value) => {
      if (value === true) input.onPersisted?.(true)
    })
    .catch(() => {
      input.onToast({
        kind: "error",
        message: formatAgentChatLocalEntrySyncFailureMessage(),
      })
    })
}

export async function persistAgentChatLocalEntries(input: {
  workspaceId: string
  conversationId: string
  entries: StudioChatRunLocalEntry[]
  persistLocalEntries: (
    workspaceId: string,
    conversationId: string,
    entries: StudioChatRunLocalEntry[],
  ) => Promise<boolean>
  isAuthorityCurrent?: () => boolean
  onToast: (toast: AgentChatEntryPersistenceToast) => void
}): Promise<boolean> {
  const synced = await input.persistLocalEntries(input.workspaceId, input.conversationId, input.entries)
  if (input.isAuthorityCurrent && !input.isAuthorityCurrent()) return false
  if (!synced) {
    input.onToast({
      kind: "error",
      message: formatAgentChatLocalEntrySyncFailureMessage(),
    })
  }
  return synced
}

export async function persistAgentChatEntriesAndReplaceRegeneratedTurn(input: {
  draft: StudioChatRunPromptDraft
  runContext: AgentChatEntryPersistenceRunContext
  entries: StudioChatRunLocalEntry[]
  isRunContextCurrent: (runContext: AgentChatEntryPersistenceRunContext) => boolean
  persistLocalEntriesSynced: (
    workspaceId: string,
    conversationId: string,
    entries: StudioChatRunLocalEntry[],
  ) => Promise<boolean>
  replaceRegeneratedTurnAfterSuccessfulRun: (
    draft: StudioChatRunPromptDraft,
    runContext: AgentChatEntryPersistenceRunContext,
  ) => Promise<void>
  /** Presentation authority is advisory; explicit run ownership above is authoritative. */
  isAuthorityCurrent?: () => boolean
  onToast: (toast: AgentChatEntryPersistenceToast) => void
}): Promise<boolean> {
  if (!input.isRunContextCurrent(input.runContext)) return false
  const synced = await input.persistLocalEntriesSynced(
    input.runContext.workspaceId,
    input.runContext.conversationId,
    input.entries,
  )
  if (!input.draft.replaceRunId?.trim()) return synced
  if (synced) {
    await input.replaceRegeneratedTurnAfterSuccessfulRun(input.draft, input.runContext)
    return synced
  }
  input.onToast({
    kind: "error",
    message: studioT("studio.remaining.import.syncFailed"),
  })
  return synced
}

export async function replaceAgentChatRegeneratedTurnAfterSuccessfulRun(input: {
  draft: StudioChatRunPromptDraft
  runContext: AgentChatEntryPersistenceRunContext
  localEntries: StudioChatRunLocalEntry[]
  removeLocalEntries: (conversationKey: string, entryIds: string[]) => void
  deleteTurn: (conversationId: string, runId: string) => Promise<boolean>
  removeStoredLocalEntriesByRunId: (workspaceId: string, conversationId: string, runId: string) => void
  isAuthorityCurrent?: () => boolean
  onToast: (toast: AgentChatEntryPersistenceToast) => void
}): Promise<void> {
  if (input.isAuthorityCurrent && !input.isAuthorityCurrent()) return
  const replaceRunId = input.draft.replaceRunId?.trim()
  if (!replaceRunId) return
  const deleted = await input.deleteTurn(input.runContext.conversationId, replaceRunId)
  if (input.isAuthorityCurrent && !input.isAuthorityCurrent()) return
  if (!deleted) {
    input.onToast({
      kind: "error",
      message: AGENT_CHAT_REGENERATE_DELETE_FAILURE_MESSAGE,
    })
    return
  }
  const staleEntryIds = input.localEntries
    .filter((entry) => entry.runId === replaceRunId)
    .map((entry) => entry.id)
  if (staleEntryIds.length > 0) {
    input.removeLocalEntries(input.runContext.conversationKey, staleEntryIds)
  }
  input.removeStoredLocalEntriesByRunId(
    input.runContext.workspaceId,
    input.runContext.conversationId,
    replaceRunId,
  )
}
