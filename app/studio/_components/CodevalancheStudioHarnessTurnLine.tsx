"use client"
import { Terminal } from "@/components/ui/icons"
import { EventLine } from "@/components/ui/event-line"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { eventTime } from "./CodevalancheStudioCoordinatorEventRow"

/**
 * SOL-24n 0021: a turn Claude Code opened by itself (a background task it
 * started has ended) is an event of the conversation, not words the person
 * wrote. It is one grey line, "Started by Claude Code", carrying the CLI's
 * notice, never the person's bubble.
 */
export function CodevalancheStudioHarnessTurnLine(input: { body: string; createdAt?: string | null }) {
  const { t } = useCodevalancheStudioLocalization()
  const origin = t("studio.core.harnessTurnOrigin")
  const notice = input.body.trim()
  // Rows written before the fallback mark carry only the origin words: one line says them once.
  const quote = notice && notice !== origin && notice !== "Started by Claude Code" ? notice : null
  return <EventLine data-testid="harness-turn-line" data-chat-row="line" icon={<Terminal />}
    time={eventTime(input.createdAt, false)} timeLabel={eventTime(input.createdAt, true)}
    quote={quote} showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}>
    {quote ? `${origin}:` : origin}
  </EventLine>
}
