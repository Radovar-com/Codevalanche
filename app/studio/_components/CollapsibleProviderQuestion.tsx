"use client"

import { useEffect, useId, useRef, useState, type ComponentProps } from "react"
import { Button } from "@/components/ui/button"
import { CompactDecisionCards } from "@/components/ui/decision-surface"
import { ChevronUp, MessageCircleQuestion } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { TimelineSurface } from "./CodevalancheResponseTimelinePrimitives"
import { ProviderQuestionRow } from "./CodevalancheResponseTimelineProviderQuestionRow"

type QuestionProps = ComponentProps<typeof ProviderQuestionRow>

export function CollapsibleProviderQuestion(input: QuestionProps) {
  // A new occurrence must open even in a pane without an account-scoped draft key.
  const key = input.draftKey ?? JSON.stringify([input.question.requestId, input.question.requestedAt])
  return <QuestionDisclosure key={key} {...input} />
}

function QuestionDisclosure(input: QuestionProps) {
  const [view, setView] = useState<"expanded" | "folded">("expanded")
  const expanded = view === "expanded"
  const bodyId = useId()
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (expanded) return
    // Activity and “Answer” focus the request itself, not a control in it.
    const request = body.current?.closest("[data-run-decision-ref]")
    if (!request) return
    const reveal = () => setView("expanded")
    request.addEventListener("focus", reveal)
    return () => request.removeEventListener("focus", reveal)
  }, [expanded])

  const toggleLabel = studioT(expanded ? "studio.core.showLess" : "studio.remaining.open")
  return (
    <TimelineSurface tone="waiting" stacked>
      <div className="flex min-w-0 items-center gap-2">
        <MessageCircleQuestion aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-secondary)]" />
        <span className="cv-decision-subtitle min-w-0 flex-1 break-words font-semibold text-[var(--cv-fg)]">
          {studioT(expanded ? "studio.runCard.question.title" : "studio.phoneNotification.question.title")}
        </span>
        <Button type="button" variant={expanded ? "ghost" : "outline"} size={expanded ? "icon-xs" : "xs"}
          title={toggleLabel} aria-label={toggleLabel} aria-controls={bodyId} aria-expanded={expanded}
          onClick={() => setView(expanded ? "folded" : "expanded")}>
          {expanded ? <ChevronUp aria-hidden="true" /> : toggleLabel}
        </Button>
      </div>
      {/* Keep the request's controls mounted. Only the original form owns the unsent answer. */}
      <div id={bodyId} ref={body} hidden={!expanded} className="cv-question-scroll overflow-y-auto *:grid *:gap-2">
        <CompactDecisionCards><ProviderQuestionRow {...input} /></CompactDecisionCards>
      </div>
    </TimelineSurface>
  )
}
