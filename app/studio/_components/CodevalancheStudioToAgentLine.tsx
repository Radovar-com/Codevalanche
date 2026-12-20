"use client"
import { Send } from "@/components/ui/icons"
import { EventLine } from "@/components/ui/event-line"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { eventTime } from "./CodevalancheStudioCoordinatorEventRow.tsx"

/** Placeholder the agent's name takes inside the translated "To {title}". */
const SLOT = "\u0000"

/**
 * What the coordinator sent to an agent, in the coordinator's chat (16 Nov
 * 2026). It used to be a whole message row for every agent: a small "To X"
 * label, the words as an answer, a row of actions. Five agents started at
 * once were five such rows. It is the coordinator's own note of something it
 * did, so it is one line: "To <agent>" and the words on that line, opened in
 * place with "Show all". Anywhere else (an agent's own window), null: the row
 * stays as it is.
 */
export function CodevalancheStudioToAgentLine(input: { conversationId?: string | null; to: { conversationId: string; title: string }; body: string; createdAt?: string | null }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  if (!surface || !input.conversationId || surface.conversationId !== input.conversationId) return null
  const [before, ...rest] = studioT("studio.peerMessage.to", { title: SLOT }).split(SLOT)
  const name = <CodevalancheStudioProjectsAgentMention mark={false} conversationId={input.to.conversationId}>{input.to.title}</CodevalancheStudioProjectsAgentMention>
  return <EventLine data-testid="to-agent-line" data-conversation-id={input.to.conversationId} icon={<Send />}
    time={eventTime(input.createdAt, false)} timeLabel={eventTime(input.createdAt, true)}
    quote={input.body.trim()} showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}>
    <bdi>{before}</bdi>{rest.length ? <>{name}<bdi>{rest.join("")}</bdi></> : null}
  </EventLine>
}
