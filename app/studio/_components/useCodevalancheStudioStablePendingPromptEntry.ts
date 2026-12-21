"use client"

import { useMemo, useRef } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { buildCodevalancheStudioPendingPromptEntry } from "./containers/codevalancheStudioConversationProjection"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"

type PendingPromptEntry = ReturnType<typeof buildCodevalancheStudioPendingPromptEntry>

function isSamePendingPromptModelChoice(
  a: CodevalancheStudioChatPanelProps["selectedChatRunModelChoice"],
  b: CodevalancheStudioChatPanelProps["selectedChatRunModelChoice"],
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a) as Array<keyof typeof a>
  const keysB = Object.keys(b) as Array<keyof typeof b>
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.is(a[key], b[key]))
}

function isSamePendingPromptEntry(a: PendingPromptEntry, b: PendingPromptEntry): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id
    && a.role === b.role
    && a.title === b.title
    && a.body === b.body
    && a.createdAt === b.createdAt
    && a.runId === b.runId
    && a.modelId === b.modelId
    && isSamePendingPromptModelChoice(
      "modelChoice" in a ? a.modelChoice : undefined,
      "modelChoice" in b ? b.modelChoice : undefined,
    )
}

/**
 * The optimistic row for the prompt being sent. An equal rebuild returns the
 * previous object, so the transcript below it does not re-render.
 */
export function useCodevalancheStudioStablePendingPromptEntry(
  input: CodevalancheStudioChatPanelProps,
  visibleLocalEntryCandidates: CodevalancheStudioChatPanelProps["localEntries"],
): PendingPromptEntry {
  const youLabel = studioT("studio.core.you")
  const pendingPromptEntryRef = useRef<PendingPromptEntry>(undefined)
  return useMemo(() => {
    const next = buildCodevalancheStudioPendingPromptEntry(input, visibleLocalEntryCandidates, youLabel)
    if (isSamePendingPromptEntry(pendingPromptEntryRef.current, next)) {
      return pendingPromptEntryRef.current
    }
    pendingPromptEntryRef.current = next
    return next
  }, [
    input.isRunningAgent,
    input.pendingPrompt,
    input.pendingPromptCreatedAt,
    input.pendingPromptAttachments,
    input.desktopAgentProjection?.runId,
    input.desktopAgentProjection?.status,
    input.desktopAgentProjection?.nativeRunStatus,
    input.desktopAgentProjection?.modelChoice,
    input.selectedChatModel?.id,
    visibleLocalEntryCandidates,
    youLabel,
  ])
}
