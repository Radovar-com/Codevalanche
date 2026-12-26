"use client"

import { useState, type ReactNode } from "react"
import { Folder, GitBranch } from "@/components/ui/icons"

import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { useCodevalancheConversationModelLabel } from "./codevalancheStudioSidebarCardData"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import { codevalancheStudioReasoningEffortLabel as reasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"

const metadataRowClass = "flex min-w-0 items-center gap-1.5 text-[var(--cv-fg-secondary)]"
const metadataIconClass = "size-[calc(var(--cv-u)*14)] shrink-0"

function MetadataRow(input: { icon: typeof Folder; label: string; value: string }) {
  const Icon = input.icon
  return (
    <div
      role="group"
      aria-label={`${input.label}: ${input.value}`}
      className={metadataRowClass}
    >
      <Icon aria-hidden="true" className={`${metadataIconClass} text-[var(--cv-fg-muted)]`} />
      <span className="sr-only">{input.label}: </span>
      <span className="min-w-0 truncate" title={input.value}>{input.value}</span>
    </div>
  )
}

export function CodevalancheConversationHoverCard(input: {
  conversation: CodevalancheWorkspaceConversationSummary
  workspace: CodevalancheWorkspaceSummary
  /** Where the card says it works: an agent's own copy, or the checkout's branch. */
  branch: string | null
  modelDriverId: CodevalancheProviderDriverId | null
  agentId?: string | null
  updatedLabel: string
  updatedTitle: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const title = displayCodevalancheStudioConversationTitle(input.conversation.title)
  const selectedModelLabel = useCodevalancheConversationModelLabel(input.conversation.modelId, input.conversation.modelPreference?.modelChoice.connectionId)
  const effortLabel = input.conversation.reasoningEffort
    ? reasoningEffortLabel(input.conversation.reasoningEffort)
    : null

  // Its own provider, like the pane bar and the subscription rings: the row is
  // also mounted by surfaces that do not sit under the app-wide provider, and
  // Radix refuses to render a Tooltip without one.
  return (
    <TooltipProvider>
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>{input.children}</TooltipTrigger>
      <TooltipContent
        side="right"
        align="start"
        sideOffset={8}
        variant="surface"
        data-testid="conversation-row-hover-preview"
        className="w-max max-w-[min(calc(var(--cv-u)*216),var(--radix-tooltip-content-available-width))] space-y-1 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-[var(--cv-space-2)] text-start leading-[calc(var(--cv-u)*16)] text-[var(--cv-fg)] shadow-md"
      >
        <div className="flex min-w-0 items-start justify-between gap-2">
          <span className="min-w-0 flex-1 truncate font-semibold" title={title}>{title}</span>
          <time
            dateTime={input.conversation.updatedAt}
            title={input.updatedTitle}
            className="shrink-0 font-normal text-[var(--cv-fg-muted)]"
          >
            {input.updatedLabel}
          </time>
        </div>
        <div className="space-y-0.5 border-t border-[var(--cv-border-subtle)] pt-1">
          <MetadataRow icon={Folder} label={studioT("studio.remaining.project")} value={input.workspace.name} />
          {input.branch ? <MetadataRow icon={GitBranch} label={studioT("studio.remaining.branch")} value={input.branch} /> : null}
          {selectedModelLabel ? (
            <div
              role="group"
              aria-label={`${studioT("studio.remaining.model")}: ${selectedModelLabel}${effortLabel ? `, ${studioT("studio.remaining.reasoning")}: ${effortLabel}` : ""}`}
              className={metadataRowClass}
            >
              {input.modelDriverId ? <ProviderIcon provider={input.modelDriverId} agentId={input.agentId} className={metadataIconClass} /> : null}
              <span className="sr-only">{studioT("studio.remaining.model")}: </span>
              <span className="min-w-0 truncate" title={selectedModelLabel}>{selectedModelLabel}</span>
              {effortLabel ? (
                <>
                  <span aria-hidden="true" className="text-[var(--cv-fg-muted)]">·</span>
                  <span className="shrink-0 text-[var(--cv-fg-muted)]">
                    <span className="sr-only">{studioT("studio.remaining.reasoning")}: </span>
                    {effortLabel}
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </TooltipContent>
    </Tooltip>
    </TooltipProvider>
  )
}
