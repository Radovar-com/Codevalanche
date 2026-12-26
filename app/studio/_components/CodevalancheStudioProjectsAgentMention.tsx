"use client"
import type { ReactNode } from "react"
import Link from "next/link"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { AgentStatusIcon } from "@/components/ui/status"
import { coordinatorTaskTone } from "./codevalancheStudioCoordinatorPresentation.ts"
import { isPlainCodevalancheLinkClick, useCodevalancheProjectsAgentLive } from "./useCodevalancheProjectsAgentLive.ts"

/** The href the coordinator writes for an agent it names: `[title](#agent-<conversationId>)`. */
export const CODEVALANCHE_AGENT_MENTION_HREF = /^#agent-([A-Za-z0-9_.:-]{1,160})$/u

/**
 * An agent the coordinator names inside its reply (owner, 30 Oct 2026, from
 * claude.ai): the name is a link with the agent's live mark, and hovering it
 * says where the agent is: its state, plan steps done, when it last worked and
 * what it is doing now. Only facts the app has; an unknown agent stays plain text.
 */
export function CodevalancheStudioProjectsAgentMention(input: { conversationId: string; children?: ReactNode;
  /** The agent's live mark before its name. Off inside a line or a card header that already has its own icon (16 Nov 2026). */
  mark?: boolean }) {
  const agent = useCodevalancheProjectsAgentLive(input.conversationId)
  const { t } = useCodevalancheStudioLocalization()
  if (!agent) return <>{input.children}</>
  const { state, steps, when, now, title, icon, model } = agent
  return <TooltipProvider delayDuration={150}><Tooltip>
    <TooltipTrigger asChild>
      <Link href={agent.href} data-testid="projects-agent-mention" data-state={state ?? undefined}
        onClick={event => { if (isPlainCodevalancheLinkClick(event) && agent.open()) event.preventDefault() }}
        className={`cv-agent-mention rounded-[var(--cv-radius-control)] font-medium text-[var(--cv-fg)] no-underline hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${input.mark === false ? "inline" : "inline-flex max-w-full items-baseline gap-1 align-baseline [&>svg]:self-center"}`}>
        {input.mark === false ? null : <AgentStatusIcon state={icon} decorative size={12} />}
        <bdi className="min-w-0 break-words">{input.children ?? title}</bdi>
      </Link>
    </TooltipTrigger>
    <TooltipContent side="bottom" align="start" variant="surface" className="w-[calc(var(--cv-u)*320)] max-w-[calc(100vw-2rem)]" data-testid="projects-agent-mention-card">
      <p className="text-platform-caption text-[var(--cv-fg-secondary)]">
        {[state ? <span key="state" className={coordinatorTaskTone(state)}>{agent.task?.stopping ? t("studio.run.retryStopping") : t(`studio.coordinator.task.${state}`)}</span> : null,
          steps, when].filter(Boolean).flatMap((part, index) => index ? [" · ", part] : [part])}
      </p>
      {now ? <p className="mt-1 line-clamp-3 break-words text-platform-body text-[var(--cv-fg)]"><bdi>{now}</bdi></p> : null}
      {model ? <p data-testid="projects-agent-mention-model" data-on-device={model.onDevice ? "true" : undefined} className="mt-1 break-words text-platform-caption text-[var(--cv-fg-secondary)]">
        {t(model.onDevice ? "studio.coordinator.mention.modelOnDevice" : "studio.coordinator.mention.model", { name: model.name })}</p> : null}
    </TooltipContent>
  </Tooltip></TooltipProvider>
}
