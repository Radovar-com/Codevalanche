"use client"

import { GitBranch, MessagesSquare } from "@/components/ui/icons"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { ProviderIcon } from "./ProviderIcon"
import { codevalancheStudioReasoningEffortLabel as reasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"
import { CodevalancheStudioSidebarCardLabels, CodevalancheStudioSidebarCardSignal } from "./CodevalancheStudioSidebarCard"
import { sidebarCardNeedsYou, type SidebarCardSignal } from "./codevalancheStudioSidebarCardModel.ts"
import type { CodevalancheStudioConversationLabel } from "./codevalancheStudioSidebarOrganizerModel.ts"

/** Every repository has one of these: naming it on each task says nothing. */
const DEFAULT_BRANCHES = new Set(["main", "master"])

/** One task in a column of the Tasks page: what it is, its last reply in short, the model and when it last moved. */
export function CodevalancheStudioTaskBoardBody(input: {
  title: string
  recap?: string | null
  signal: SidebarCardSignal | null
  unread?: boolean
  time?: { label: string; title?: string; dateTime?: string } | null
  branch?: string | null
  model?: { provider: CodevalancheProviderDriverId | null; agentId?: string | null; label: string; effort?: string | null } | null
  labels?: readonly CodevalancheStudioConversationLabel[]
}) {
  const provider = <span className="cv-tb-provider">{input.model?.provider
    ? <ProviderIcon provider={input.model.provider} agentId={input.model.agentId} className="size-[var(--cv-icon)]" /> : <MessagesSquare className="size-[var(--cv-icon)]" aria-hidden="true" />}</span>
  const title = <span className="cv-tb-title">
    <span className="cv-tb-text" data-testid="sidebar-card-title" dir="auto" title={input.title}>{input.title}</span>
    {input.labels?.length ? <CodevalancheStudioSidebarCardLabels labels={input.labels} /> : null}
    {input.unread ? <span className="cv-sbc-dot" data-testid="sidebar-card-unread" role="img" aria-label={studioT("studio.core.unreadConversation")} /> : null}
  </span>
  const branch = input.branch && !DEFAULT_BRANCHES.has(input.branch)
    ? <span className="cv-tb-branch" title={input.branch} data-testid="sidebar-card-branch"><GitBranch aria-hidden="true" /><bdi dir="ltr">{input.branch}</bdi></span> : null
  // A model that is gone is not worth a line here; the open task says so where it can be changed.
  const model = input.model?.label && input.model.label !== studioT("studio.projects.overview.modelUnknown") ? input.model.label : null
  const modelHint = model && input.model?.effort ? `${model} · ${reasoningEffortLabel(input.model.effort)}` : model
  const time = input.time ? <time className="cv-sbc-time" dateTime={input.time.dateTime} title={input.time.title}>{input.time.label}</time> : null
  // The column already says "Working"; only what the person is asked for needs a line of its own.
  return <>
    {sidebarCardNeedsYou(input.signal) && input.signal ? <span className="cv-tb-state"><CodevalancheStudioSidebarCardSignal signal={input.signal} /></span> : null}
    {title}
    {input.recap && input.recap.trim() !== input.title.trim() ? <span className="cv-tb-recap" data-testid="sidebar-card-recap" dir="auto" title={input.recap}>{input.recap}</span> : null}
    <span className="cv-tb-foot">{provider}{model ? <span className="cv-tb-text" title={modelHint ?? undefined} data-testid="sidebar-card-model">{model}</span> : null}{branch}{time}</span>
  </>
}
