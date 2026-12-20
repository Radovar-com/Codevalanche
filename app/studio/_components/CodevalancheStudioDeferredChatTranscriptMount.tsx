"use client"
import { LoadingState } from "@/components/ui/screen-states"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { CodevalancheTranscriptSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import {
  finishCodevalancheTranscriptRenderTiming,
  startCodevalancheTranscriptRenderTiming,
} from "./transcript/renderTiming"
import {
  applyCodevalancheDeferredChatMountInteraction,
  resolveCodevalancheDeferredChatMountDecision,
  shouldMountCodevalancheDeferredChatTranscriptImmediately,
} from "./codevalancheDeferredChatMount"

/**
 * The whole rendered transcript, as ONE measured span (Lot 3, step 7).
 *
 * This is the denominator the Markdown, highlighter and diff branches are
 * fractions of. It is a component rather than a wrapper inside the boundary so
 * the span closes from a layout effect AFTER the transcript's subtree has
 * committed, and it renders a fragment so it adds no DOM of its own — a wrapper
 * element here would change the scroll container's child list, which the
 * anchoring controller measures.
 */
function TranscriptRenderTimingSpan({ children }: { children: ReactNode }) {
  const startedAt = startCodevalancheTranscriptRenderTiming()
  useLayoutEffect(() => {
    finishCodevalancheTranscriptRenderTiming("transcript", startedAt)
  }, [startedAt])
  return <>{children}</>
}

/**
 * Delays only the expensive transcript branch on a large conversation. The
 * composer remains mounted outside this boundary, and an interaction with the
 * transcript boundary immediately cancels the one bounded timer.
 */
export function CodevalancheStudioDeferredChatTranscriptMount(input: {
  readonly conversationKey: string
  readonly transcriptSize: number
  readonly runActive: boolean
  readonly coordinator?: boolean
  /**
   * The visible window's shape, stamped on the boundary. The transcript is the
   * one surface where "what is on screen" and "what the conversation contains"
   * legitimately differ, so both numbers are published rather than inferred by
   * counting rendered rows.
   */
  readonly totalTurns?: number
  readonly collapsedTurns?: number
  readonly windowed?: boolean
  readonly children: () => ReactNode
}) {
  const initialDecision = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: input.transcriptSize,
    runActive: input.runActive,
    userInteracted: false,
  })
  const [mounted, setMounted] = useState(() => initialDecision.mount === "now")
  const decisionRef = useRef(initialDecision)
  const priorRunActiveRef = useRef(input.runActive)
  const liveRunStarted = shouldMountCodevalancheDeferredChatTranscriptImmediately({
    wasRunActive: priorRunActiveRef.current,
    runActive: input.runActive,
  })
  priorRunActiveRef.current = input.runActive

  useEffect(() => {
    if (mounted) return
    const decision = decisionRef.current
    if (decision.mount === "now") {
      setMounted(true)
      return
    }
    const timeout = window.setTimeout(() => setMounted(true), decision.delayMs)
    return () => window.clearTimeout(timeout)
  }, [mounted])

  useEffect(() => {
    if (!liveRunStarted) return
    decisionRef.current = applyCodevalancheDeferredChatMountInteraction(decisionRef.current)
    setMounted(true)
  }, [liveRunStarted])

  function releaseTranscript() {
    decisionRef.current = applyCodevalancheDeferredChatMountInteraction(decisionRef.current)
    setMounted(true)
  }

  return (
    <div
      data-testid="codevalanche-deferred-chat-transcript"
      // The conversation's rhythm (app/styles/ui-library.css, "Conversation rhythm"): rows carry no margins of their own.
      className="cv-chat-flow"
      data-chat-context={input.coordinator ? "coordinator" : undefined}
      data-conversation-key={input.conversationKey}
      data-transcript-total-turns={input.totalTurns ?? undefined}
      data-transcript-collapsed-turns={input.collapsedTurns ?? undefined}
      data-transcript-windowed={input.windowed === undefined ? undefined : String(input.windowed)}
      onPointerDownCapture={releaseTranscript}
      onFocusCapture={releaseTranscript}
      onKeyDownCapture={releaseTranscript}
    >
      {mounted || liveRunStarted ? <TranscriptRenderTimingSpan>{input.children()}</TranscriptRenderTimingSpan> : (
        // Was one flat `min-h-24 animate-pulse` slab: a grey brick where a
        // conversation was about to appear, so the whole thread visibly
        // reflowed on mount. The transcript ghost alternates sides and line
        // counts, which is the shape the arriving turns actually have.
        //
        // The label also stops being a raw English string in a .tsx file — it
        // now comes from the studio bundle like every other announcement.
        <LoadingState label={studioT("studio.core.loadingChatHistory")}><CodevalancheTranscriptSkeleton
          testId="codevalanche-deferred-chat-transcript-loading"
          label={studioT("studio.core.loadingChatHistory")}
          turns={3}
        /></LoadingState>
      )}
    </div>
  )
}
