import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { StudioAction, StudioChatRunLocalEntry, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { readRenamedWebStorageValue, resolveCodevalancheWindowWebStorage } from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import { getStudioChatLocalEntriesMigrationStorageKey, getStudioChatLocalEntriesStorageKey,
  deleteStudioChatTurn, persistStudioChatLocalEntries, removeStoredStudioChatLocalEntriesByRunId } from "./studioChatLocalEntriesStorage"
import { persistAgentChatEntriesAndReplaceRegeneratedTurn, persistAgentChatLocalEntries,
  replaceAgentChatRegeneratedTurnAfterSuccessfulRun } from "./agentChatEntryPersistence"
import type { AgentChatRunPresentationScope } from "./agentChatRunPresentationScope"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import type { StudioAgentRunContext } from "./useStudioRunController"


const STUDIO_CHAT_LOCAL_ENTRIES_AUTHORITY_PREFIX = "codevalanche-studio:local-entries-authority:"

/**
 * Reads one authority marker, falling back to its pre-`ea39fa1a9` spelling.
 *
 * THIS IS THE READ THAT UNDID THE OTHER MIGRATIONS. Both markers hold an
 * authority identity, and a marker that does not match makes the two branches
 * below DELETE the local entries and the workspace model preference. So an
 * upgraded profile whose entries and preference had just been carried across
 * the rename by their own stores had them wiped by an unmigrated marker on the
 * very next render — the migration was correct and the outcome was still data
 * loss. The fallback closes that.
 */
function readStudioChatAuthorityMarker(markerKey: string): string | null {
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: markerKey,
    validate: (raw) => (raw.length > 0 ? raw : null),
  })
}

export function claimStudioChatLocalEntriesAuthority(
  modelAuthorityIdentity: string,
  workspaceId: string,
  conversationId: string,
) {
  if (typeof window === "undefined") return false
  const markerKey = `${STUDIO_CHAT_LOCAL_ENTRIES_AUTHORITY_PREFIX}${workspaceId}:${conversationId}`
  try {
    if (readStudioChatAuthorityMarker(markerKey) !== modelAuthorityIdentity) {
      window.localStorage.removeItem(getStudioChatLocalEntriesStorageKey(workspaceId, conversationId))
      window.localStorage.removeItem(getStudioChatLocalEntriesMigrationStorageKey(workspaceId, conversationId))
      window.localStorage.setItem(markerKey, modelAuthorityIdentity)
    }
    return true
  } catch {
    return false
  }
}

/**
 * #75: the answer of a run this view only watched, cut by a steer, sent to the
 * server when the run ends. As a started run's checkpoint: under this window's
 * authority over the conversation's entries, through the outbox, which keeps it
 * until the server accepts it.
 */
export function persistStudioChatWatchedRunSteerCut(input: {
  modelAuthorityIdentity: string
  workspaceId: string
  conversationId: string
  entries: StudioChatRunLocalEntry[]
}): void {
  if (input.entries.length === 0) return
  if (!claimStudioChatLocalEntriesAuthority(input.modelAuthorityIdentity, input.workspaceId, input.conversationId)) return
  void persistStudioChatLocalEntries(input.workspaceId, input.conversationId, input.entries).catch(() => false)
}

type LocalEntriesPorts = {
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  createRunPresentationScope: (runContext: StudioAgentRunContext) => AgentChatRunPresentationScope<StudioFeedbackToastState, CodevalancheStudioDisplayMessage>
  isAgentRunContextCurrent: (runContext: StudioAgentRunContext) => boolean
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}

/**
 * #75: the answer a run ended on is saved with the steer cut the transcript
 * shows for it (carried onto the final words by the reducer), so a reload
 * puts the words written before a steer above it again. Only an entry whose
 * shown words are the ones being saved takes the cut.
 */
function withShownSteerSegments(entries: StudioChatRunLocalEntry[], shown: readonly StudioChatRunLocalEntry[]): StudioChatRunLocalEntry[] {
  return entries.map((entry) => {
    if (entry.role !== "assistant" || entry.steerSegments?.length) return entry
    const live = shown.find((candidate) => candidate.id === entry.id)
    if (!live?.steerSegments?.length || live.body !== entry.body) return entry
    return { ...entry, steerSegments: live.steerSegments, ...(live.steerSegmentLead ? { steerSegmentLead: live.steerSegmentLead } : {}) }
  })
}

/** One owner for local-entry storage claims, run-owned persistence, and regenerated-turn replacement. */
export function createAgentChatLocalEntriesHandlers(ports: LocalEntriesPorts) {
  const { setStudioFeedbackToast, createRunPresentationScope, isAgentRunContextCurrent,
    getConversationChatState, dispatchChatActionForConversation } = ports
  async function persistLocalChatEntriesSynced(
    workspaceId: string,
    conversationId: string,
    entries: StudioChatRunLocalEntry[],
    modelAuthorityTicket: StudioConversationChatAuthorityTicket,
    isRunOwned: () => boolean,
    onToast: (toast: StudioFeedbackToastState) => void = setStudioFeedbackToast,
    replaceRunId?: string,
  ): Promise<boolean> {
    if (!isRunOwned()) return false
    if (!claimStudioChatLocalEntriesAuthority(
      modelAuthorityTicket.modelAuthorityIdentity,
      workspaceId,
      conversationId,
    )) {
      return false
    }
    if (replaceRunId) {
      const replacementIds = entries
        .filter((entry) => entry.role === "assistant" && entry.runId !== replaceRunId && entry.body.trim().length > 0
          && entry.status !== "error")
        .map((entry) => entry.id)
      const confirmed = await persistStudioChatLocalEntries(workspaceId, conversationId, entries, replacementIds)
      return confirmed && isRunOwned()
    }
    return persistAgentChatLocalEntries({
      workspaceId,
      conversationId,
      entries,
      persistLocalEntries: persistStudioChatLocalEntries,
      isAuthorityCurrent: isRunOwned,
      onToast: (toast) => {
        if (isRunOwned()) onToast(toast)
      },
    })
  }
  async function persistLocalChatEntriesAndReplaceRegeneratedTurn(
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
    entries: StudioChatRunLocalEntry[],
    modelAuthorityTicket: StudioConversationChatAuthorityTicket,
  ): Promise<boolean> {
    const presentation = createRunPresentationScope(runContext)
    const isRunOwned = () => isAgentRunContextCurrent(runContext)
    return persistAgentChatEntriesAndReplaceRegeneratedTurn({
      draft,
      runContext,
      entries: withShownSteerSegments(entries, getConversationChatState(runContext.conversationKey)?.localEntries ?? []),
      isRunContextCurrent: isRunOwned,
      persistLocalEntriesSynced: (workspaceId, conversationId, nextEntries) =>
        persistLocalChatEntriesSynced(
          workspaceId,
          conversationId,
          nextEntries,
          modelAuthorityTicket,
          isRunOwned,
          presentation.setToast,
          draft.replaceRunId?.trim(),
        ),
      replaceRegeneratedTurnAfterSuccessfulRun: (nextDraft) =>
        replaceRegeneratedTurnAfterSuccessfulRun(nextDraft, runContext, modelAuthorityTicket),
      onToast: (toast) => {
        if (isRunOwned()) presentation.setToast(toast)
      },
    })
  }
  async function replaceRegeneratedTurnAfterSuccessfulRun(
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
    modelAuthorityTicket: StudioConversationChatAuthorityTicket,
  ) {
    const presentation = createRunPresentationScope(runContext)
    const isRunOwned = () => isAgentRunContextCurrent(runContext)
    return replaceAgentChatRegeneratedTurnAfterSuccessfulRun({
      draft,
      runContext,
      localEntries: getConversationChatState(runContext.conversationKey).localEntries,
      isAuthorityCurrent: isRunOwned,
      removeLocalEntries: (conversationKey, entryIds) => {
        if (!isRunOwned()) return
        dispatchChatActionForConversation(conversationKey, {
          type: "chat/removeLocalEntries",
          entryIds,
        })
      },
      deleteTurn: (conversationId, replaceRunId) =>
        isRunOwned()
          ? deleteStudioChatTurn(runContext.workspaceId, conversationId, replaceRunId)
          : Promise.resolve(false),
      removeStoredLocalEntriesByRunId: (workspaceId, conversationId, runId) => {
        if (!isRunOwned()) return
        if (!claimStudioChatLocalEntriesAuthority(
          modelAuthorityTicket.modelAuthorityIdentity,
          workspaceId,
          conversationId,
        )) return
        removeStoredStudioChatLocalEntriesByRunId(workspaceId, conversationId, runId)
      },
      onToast: (toast) => {
        if (isRunOwned()) presentation.setToast(toast)
      },
    })
  }
  return { persistLocalChatEntriesAndReplaceRegeneratedTurn }
}
