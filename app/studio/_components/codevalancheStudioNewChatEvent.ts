"use client"

import type { CodevalancheModelChoice, CodevalancheAgentDefaultChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import type { ChatModelIntelligenceLevel } from "./codevalancheChatModelPolicy.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"

export const CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT = "codevalanche-studio-new-chat-requested"

export type CodevalancheStudioNewChatRequestedDetail = {
  workspaceId: string
  summaryDraft?: string
}

export type CodevalancheStudioNewChatDraftSnapshot = {
  readonly workspaceId: string
  readonly storageSubject: StudioComposerDraftStorageSubject
  readonly workspaceRevision: string
  readonly reasoningEffort: ChatModelIntelligenceLevel | null
} & ({readonly modelId:string;readonly modelChoice?:CodevalancheModelChoice} | {readonly modelChoice:CodevalancheAgentDefaultChoice;readonly modelId?:never})

export function dispatchCodevalancheStudioNewChatRequested(workspaceId: string, summaryDraft?: string) {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent<CodevalancheStudioNewChatRequestedDetail>(
    CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,
    { detail: { workspaceId, ...(summaryDraft ? { summaryDraft } : {}) } },
  ))
}

export function readCodevalancheStudioNewChatRequestedWorkspaceId(event: Event) {
  const detail = (event as CustomEvent<Partial<CodevalancheStudioNewChatRequestedDetail>>).detail
  return typeof detail?.workspaceId === "string" && detail.workspaceId.trim()
    ? detail.workspaceId
    : null
}

export function createCodevalancheStudioNewChatRequestedHandler(input: {
  readonly readLatestSnapshot: () => CodevalancheStudioNewChatDraftSnapshot
  readonly persistLatestSnapshot: (snapshot: CodevalancheStudioNewChatDraftSnapshot, summaryDraft?: string) => void
}) {
  return (event: Event) => {
    const requestedWorkspaceId = readCodevalancheStudioNewChatRequestedWorkspaceId(event)
    if (!requestedWorkspaceId) return
    const snapshot = input.readLatestSnapshot()
    if (requestedWorkspaceId !== snapshot.workspaceId) return
    const detail = (event as CustomEvent<Partial<CodevalancheStudioNewChatRequestedDetail>>).detail
    input.persistLatestSnapshot(snapshot, typeof detail?.summaryDraft === "string" ? detail.summaryDraft : undefined)
  }
}
