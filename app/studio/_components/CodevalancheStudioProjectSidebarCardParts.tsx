"use client"

import { createContext, useContext } from "react"
import { CircleDashed, MessageCircleQuestion, ErrorNotice, ShieldAlert, StatusDot, StatusPending, StatusQueued, StatusStopped, StatusWorking, Check, Compass, Folder, GitBranch, GitFork } from "@/components/ui/icons"
import { Checkbox } from "@/components/ui/checkbox"
import { SimpleTooltip } from "@/components/ui/tooltip"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveProviderBrandId } from "@/lib/ui/provider-brand-identity"
import { ProviderIcon } from "./ProviderIcon"
import type { SidebarCardSignal } from "./codevalancheStudioSidebarCardModel.ts"
import { isProjectSidebarOwnCopy, middleTruncateProjectSidebarPath, projectSidebarFolderName, type ProjectSidebarStatus } from "./codevalancheStudioProjectSidebarGroupsModel.ts"

/** What a card inside a project shows beyond the shared card (SPEC-BARA-STANGA "Card"). */
export type CodevalancheStudioProjectCardFacts = {
  status: ProjectSidebarStatus
  /** Said instead of the recap: why a stopped agent stopped (SPEC-BARA-STANGA "Coordinator card"). */
  recap?: string
  /** Where it works: an agent's branch (compass), a fork (fork), an own branch (branch) or a folder. */
  place: { kind: "agent" | "fork" | "branch" | "folder"; full: string } | null
  fast?: boolean
  /** Picking several cards (SPEC-BARA-STANGA "Selection"): the checkbox takes the status icon's slot. */
  select?: { checked: boolean; active: boolean; toggle(): void } | null
}

const STATUS_LABEL = {
  waiting: "studio.projectSettings.window.barWaiting",
  working: "studio.projectSettings.window.barWorking",
  queued: "studio.projectSettings.window.barQueued",
  done: "studio.projectSettings.window.barStatusDone",
  verified: "studio.projectSettings.window.barStatusVerified",
  stopped: "studio.projectSettings.window.barStatusStopped",
  error: "studio.projectSettings.window.barStatusError",
  idle: "studio.projectSettings.window.barStatusIdle",
} as const satisfies Record<ProjectSidebarStatus, string>

export const projectSidebarStatusLabel = (status: ProjectSidebarStatus) => t(STATUS_LABEL[status])

/** The provider and state share a slot with the selection checkbox. */
export function CodevalancheStudioProjectSidebarStatusSlot(input: {
  title: string
  facts: CodevalancheStudioProjectCardFacts
  model?: { provider: CodevalancheProviderDriverId | null; agentId?: string | null; label: string } | null
  signal: SidebarCardSignal | null
  ultra?: boolean
}) {
  const { select, status, fast } = input.facts
  const model = input.model
  const hasMark = Boolean(model && resolveProviderBrandId(model.provider))
  const modelTip = model ? [model.label, input.ultra ? t("studio.control.effort.ultra") : "", fast ? t("studio.control.fast") : ""].filter(Boolean).join(" · ") : ""
  const kind = input.signal?.kind
  const request = status === "waiting" && (kind === "asks" || kind === "permission") ? kind : undefined

  return <SimpleTooltip label={hasMark ? modelTip : null} suppressed={select?.active}>
    <span className="cv-sbc-slot" data-status={status} data-selecting={select?.active ? "" : undefined} data-selectable={select ? "" : undefined}>
      {hasMark && model ? <span className="cv-sbc-mdl-icon" data-testid="sidebar-card-model" aria-label={modelTip} role="img">
        <ProviderIcon provider={model.provider} agentId={model.agentId} data-testid="codevalanche-conversation-agent-icon" />
      </span> : null}
      <CodevalancheStudioProjectSidebarStatusIcon status={status} request={request} badge={hasMark} />
      {select ? <Checkbox className="cv-sbc-check" data-testid="sidebar-card-select" checked={select.checked}
        aria-label={t("studio.projectSettings.window.barSelectCard", { title: input.title })}
        onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()} onChange={() => select.toggle()} /> : null}
    </span>
  </SimpleTooltip>
}

function CodevalancheStudioProjectSidebarStatusIcon({ status, request, badge }: {
  status: ProjectSidebarStatus; request?: "asks" | "permission"; badge: boolean
}) {
  const label = projectSidebarStatusLabel(status)
  let icon
  switch (status) {
    case "working":
      icon = <StatusWorking />
      break
    case "verified":
      icon = <Check />
      break
    case "stopped":
      icon = <StatusStopped />
      break
    case "error":
      icon = <ErrorNotice />
      break
    case "waiting":
      icon = request === "asks" ? <MessageCircleQuestion /> : request === "permission" ? <ShieldAlert /> : <StatusPending />
      break
    case "queued":
      icon = <StatusQueued />
      break
    case "done":
      icon = <StatusDot />
      break
    case "idle":
      icon = <CircleDashed />
      break
  }
  return <span className="cv-sbc-status" data-testid="sidebar-card-status" data-status={status}
    data-request={request} data-badge={badge ? "" : undefined} role="img" aria-label={label} title={label}>{icon}</span>
}

/** Red chip for an error, in the place of the time (only amber and red states get one). */
export function CodevalancheStudioProjectSidebarErrorChip() {
  const label = t("studio.projectSettings.window.barStatusError")
  return <span className="cv-sbc-sig" data-testid="sidebar-card-signal" data-kind="error" data-tone="red" data-text-only="" title={label}>{label}</span>
}

/** The place row is present only when there is a branch or folder to show. */
export function CodevalancheStudioProjectSidebarPlaceRow({ place }: { place: CodevalancheStudioProjectCardFacts["place"] }) {
  if (!place) return null
  const shown = place.kind === "folder" ? projectSidebarFolderName(place.full) : middleTruncateProjectSidebarPath(place.full)
  const ownCopy = isProjectSidebarOwnCopy(place.full)
  const PlaceIcon = place.kind === "agent" ? Compass : place.kind === "fork" ? GitFork : place.kind === "folder" ? Folder : GitBranch
  return <span className="cv-sbc-r2">
    <span className="cv-sbc-wt" data-testid="sidebar-card-branch" data-place={place.kind} title={place.full}>
      <PlaceIcon aria-hidden="true" />{ownCopy ? <bdi>{t("studio.coordinator.team.ownCopy")}</bdi> : <bdi dir="ltr">{shown}</bdi>}
    </span>
  </span>
}

/** What the project's list knows about one of its cards; read by the conversation row it renders. */
export type CodevalancheStudioProjectCardSource = { status: ProjectSidebarStatus; closed?: boolean; agent: boolean; fast: boolean; worktreePath: string | null; stoppedWithCoordinator?: boolean
  /** n10 D2-1 (C-D2 0005): the title of the agent this one verifies, when it is a verifier. */
  verifierOf?: string | null
  /** An agent's task, to tell the coordinator what the owner did with it. */
  task?: CodevalancheStudioTellableAgent | null }
import type { CodevalancheStudioTellableAgent } from "./codevalancheStudioTellCoordinator.ts"
import { sidebarCardNamesBranch } from "./codevalancheStudioSidebarCardModel.ts"
export const CodevalancheStudioProjectCardContext = createContext<ReadonlyMap<string, CodevalancheStudioProjectCardSource> | null>(null)
export const useCodevalancheStudioProjectCardSource = (conversationId: string) => useContext(CodevalancheStudioProjectCardContext)?.get(conversationId) ?? null

/** A branch the Coordinator named for an agent's own copy: its name is a code, so the person reads what it is. */
export function projectSidebarBranchLabel(branch: string | null): string | null {
  return branch?.startsWith("projects/worker-") ? t("studio.projectSettings.window.barOwnCopy") : branch
}

/** The place row's icon follows who works there: an agent (compass), a fork, the person's branch, or only a folder. */
export function projectSidebarPlaceOf(input: { source: CodevalancheStudioProjectCardSource; branch: string | null; forked: boolean }): CodevalancheStudioProjectCardFacts["place"] {
  const branch = sidebarCardNamesBranch(input.branch)
  if (branch) return { kind: input.source.agent ? "agent" : input.forked ? "fork" : "branch", full: branch }
  return input.source.worktreePath ? { kind: "folder", full: input.source.worktreePath } : null
}
