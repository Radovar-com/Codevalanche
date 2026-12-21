"use client"

import { useMemo } from "react"

import type { CodevalancheStudioConversationReadModelTurn } from "../containers/codevalancheStudioConversationProjection"
import { splitCodevalancheTranscriptTurns, type CodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/visibleWindow.ts"

/**
 * The turns the transcript renders, and a plain summary of the turns the
 * window keeps collapsed above them. Recomputed only when the window moves.
 */
export function useCodevalancheStudioTranscriptTurnSplit(
  visibleConversationTurns: readonly CodevalancheStudioConversationReadModelTurn[],
  transcriptWindow: CodevalancheTranscriptWindow,
) {
  const {
    windowed: transcriptWindowed,
    renderedFrom: transcriptRenderedFrom,
    renderedCount: transcriptRenderedCount,
    collapsedCount: transcriptCollapsedCount,
    totalTurns: transcriptTotalTurns,
  } = transcriptWindow
  return useMemo(() => {
    const split = splitCodevalancheTranscriptTurns(
      visibleConversationTurns,
      {
        windowed: transcriptWindowed,
        renderedFrom: transcriptRenderedFrom,
        renderedCount: transcriptRenderedCount,
        collapsedCount: transcriptCollapsedCount,
        totalTurns: transcriptTotalTurns,
      },
    )
    return {
      renderedConversationTurns: split.rendered,
      collapsedConversationTurns: split.collapsed.map((turn) => ({
        id: turn.id,
        role: turn.role,
        title: String(turn.serverEntry?.title ?? turn.localEntry?.title ?? ""),
        body: turn.steerSegment ? turn.body : String(turn.serverEntry?.body ?? turn.localEntry?.body ?? ""),
      })),
    }
  }, [
    visibleConversationTurns,
    transcriptWindowed,
    transcriptRenderedFrom,
    transcriptRenderedCount,
    transcriptCollapsedCount,
    transcriptTotalTurns,
  ])
}
