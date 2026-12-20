"use client"

import { createContext, useContext } from "react"
import { codevalancheStudioSidebarLiveRunKey } from "./codevalancheStudioSidebarRowActivity.ts"
import { sidebarClosedKey, type SidebarConversationAttention } from "./codevalancheStudioSidebarCardModel.ts"
import type { CodevalancheStudioConversationLabel } from "./codevalancheStudioSidebarOrganizerModel.ts"

/**
 * What every card in the sidebar can ask without each row taking it as a prop:
 * whether a live run waits on the person, and whether the person closed the card.
 * Outside the sidebar (a card mounted alone) nothing waits and nothing is closed.
 */
export type CodevalancheStudioSidebarCardEnvironment = {
  attention: ReadonlyMap<string, SidebarConversationAttention>
  closedKeys: ReadonlySet<string>
  setClosed?: (workspaceId: string, conversationId: string, closed: boolean) => void
  /** f47: closes the card until tomorrow morning, when it opens again on its own. */
  snooze?: (workspaceId: string, conversationId: string) => void
  /** f47 labels: the labels on each card, as workspace:conversation, and putting one on or off. */
  labels?: Readonly<Record<string, readonly CodevalancheStudioConversationLabel[]>>
  toggleLabel?: (workspaceId: string, conversationId: string, label: CodevalancheStudioConversationLabel) => void
}

const EMPTY: CodevalancheStudioSidebarCardEnvironment = { attention: new Map(), closedKeys: new Set() }
const SidebarCardEnvironment = createContext<CodevalancheStudioSidebarCardEnvironment>(EMPTY)

export const CodevalancheStudioSidebarCardEnvironmentProvider = SidebarCardEnvironment.Provider

export function useCodevalancheStudioSidebarCardEnvironment() {
  return useContext(SidebarCardEnvironment)
}

export function readSidebarCardAttention(environment: CodevalancheStudioSidebarCardEnvironment, workspaceId: string, conversationId: string) {
  return environment.attention.get(codevalancheStudioSidebarLiveRunKey(workspaceId, conversationId)) ?? null
}

export function isSidebarCardClosed(environment: CodevalancheStudioSidebarCardEnvironment, workspaceId: string, conversationId: string) {
  return environment.closedKeys.has(sidebarClosedKey(workspaceId, conversationId))
}

const NO_LABELS: readonly CodevalancheStudioConversationLabel[] = []
export function readSidebarCardLabels(environment: CodevalancheStudioSidebarCardEnvironment, workspaceId: string, conversationId: string) {
  return environment.labels?.[sidebarClosedKey(workspaceId, conversationId)] ?? NO_LABELS
}
