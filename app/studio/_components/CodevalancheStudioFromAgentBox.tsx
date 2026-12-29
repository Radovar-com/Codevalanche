"use client"
import { FileText, MessageSquare } from "@/components/ui/icons"
import { FromBox, FromBoxChip } from "@/components/ui/from-box"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { eventTime } from "./CodevalancheStudioCoordinatorEventRow.tsx"
import { CodevalancheStudioArtifactsFrom } from "./CodevalancheStudioArtifactsContext.tsx"
import { CodevalancheStudioQuotedAnswer } from "./CodevalancheStudioQuotedAnswer.tsx"

/** Placeholder the agent's live pill takes inside the translated "From {agent}". */
const SLOT = "\u0000"

/**
 * An agent's answer in the coordinator's chat (SPEC-SINCRONIZARE S3 "De la X"
 * box): the agent, the time, a two-line preview and a link to its file changes.
 * Anywhere else (an agent's own window), null: the row stays as it is.
 */
export function CodevalancheStudioFromAgentBox(input: { id?: string; conversationId?: string | null; from: { conversationId: string; title: string }; body: string; createdAt?: string | null }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  if (!surface || !input.conversationId || surface.conversationId !== input.conversationId) return null
  const task = surface.overview?.tasks?.find(item => item.conversationId === input.from.conversationId)
  const files = new Set((task?.changedFiles ?? []).map(file => file.path)).size
  const fileLabel = t("studio.coordinator.resultFiles", { count: files })
  const viewChanges = t("studio.coordinator.viewChanges")
  const [before, ...rest] = t("studio.coordinator.fromBox.agent", { agent: SLOT }).split(SLOT)
  const pill = <CodevalancheStudioProjectsAgentMention mark={false} conversationId={input.from.conversationId}>{input.from.title}</CodevalancheStudioProjectsAgentMention>
  return <FromBox data-testid="from-agent-box" data-conversation-id={input.from.conversationId} icon={<MessageSquare />}
    showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}
    from={<><bdi className="font-normal text-[var(--cv-fg-secondary)]">{before}</bdi>{rest.length ? <>{pill}<bdi className="font-normal text-[var(--cv-fg-secondary)]">{rest.join("")}</bdi></> : null}</>}
    time={eventTime(input.createdAt, false)} timeLabel={eventTime(input.createdAt, true)}
    chips={files ? surface.onViewChanges
      ? <Button variant="ghost" size="xs" title={viewChanges} aria-label={`${viewChanges} · ${fileLabel}`}
        onClick={surface.onViewChanges}><FileText aria-hidden />{fileLabel}</Button>
      : <FromBoxChip icon={<FileText aria-hidden />}>{fileLabel}</FromBoxChip> : null}
    rich><CodevalancheStudioArtifactsFrom conversationId={input.from.conversationId}><CodevalancheStudioQuotedAnswer id={input.id ?? `${input.from.conversationId}-${input.createdAt ?? ""}`} body={input.body.trim()}
      workspaceId={surface.workspaceId} conversationId={input.conversationId} /></CodevalancheStudioArtifactsFrom></FromBox>
}
