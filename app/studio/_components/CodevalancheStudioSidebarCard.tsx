"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS, type CodevalancheStudioConversationLabel } from "./codevalancheStudioSidebarOrganizerModel.ts"
import { CircleCheck, CircleDashed, GitBranch, Hourglass, StatusWorking, MessageCircleQuestion, Plug, ShieldAlert, StatusStopped, Users } from "@/components/ui/icons"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { ProviderIcon } from "./ProviderIcon"
import { CodevalancheSidebarScrollingTitle } from "./CodevalancheSidebarScrollingTitle"
import { sidebarCardNamesBranch, sidebarCardSignalTone, type SidebarCardSignal } from "./codevalancheStudioSidebarCardModel.ts"
import { projectSidebarStatusHasChip } from "./codevalancheStudioProjectSidebarGroupsModel.ts"
import { CodevalancheStudioProjectSidebarErrorChip, CodevalancheStudioProjectSidebarPlaceRow, CodevalancheStudioProjectSidebarStatusSlot,
  type CodevalancheStudioProjectCardFacts } from "./CodevalancheStudioProjectSidebarCardParts"

export function sidebarCardSignalLabel(signal: SidebarCardSignal): string {
  switch (signal.kind) {
    case "working": return studioT("studio.coordinator.sidebar.working")
    case "progress": return signal.finished ? studioT("studio.coordinator.sidebar.finishedRatio", { done: signal.verified, total: signal.total })
      : studioT("studio.coordinator.verifiedRatio", { verified: signal.verified, total: signal.total })
    case "asks": return studioT("studio.coordinator.sidebar.asks")
    case "permission": return studioT("studio.coordinator.sidebar.permission")
    case "waiting": return studioT("studio.coordinator.sidebar.waiting", { count: signal.count })
    case "stopped": return studioT("studio.coordinator.sidebar.stopped")
    case "limit": return studioT("studio.coordinator.sidebar.waitingForLimit")
    case "noAi": return studioT("studio.coordinator.sidebar.noAi")
    case "verified": return studioT("studio.coordinator.sidebar.verified", { verified: signal.verified, total: signal.total })
    case "partial": return studioT("studio.coordinator.sidebar.partial")
  }
}

function ProgressRing(input: { verified: number; total: number }) {
  const radius = 5.5, length = 2 * Math.PI * radius
  const share = input.total > 0 ? Math.max(0, Math.min(1, input.verified / input.total)) : 0
  return <svg className="cv-sbc-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle className="track" cx="7" cy="7" r={radius} />
    {share > 0 ? <circle className="fill" cx="7" cy="7" r={radius} strokeDasharray={`${share * length} ${length}`} /> : null}
  </svg>
}

/** One state, in the top right corner. Only the yellow and red ones get a background. */
export function CodevalancheStudioSidebarCardSignal({ signal, textOnly }: { signal: SidebarCardSignal; textOnly?: boolean }) {
  const tone = sidebarCardSignalTone(signal), label = sidebarCardSignalLabel(signal)
  const common = { "data-testid": "sidebar-card-signal", "data-kind": signal.kind, "data-tone": tone, className: "cv-sbc-sig", title: label } as const
  if (textOnly) return <span {...common} data-text-only="">{label}</span>
  switch (signal.kind) {
    case "working":
      return <span {...common} role="img" aria-label={label}><StatusWorking /></span>
    case "progress":
      return <span {...common} aria-label={label}><ProgressRing verified={signal.verified} total={signal.total} />
        <span className="cv-sbc-num" aria-hidden="true">{signal.verified}/{signal.total}</span></span>
    case "verified":
      return <span {...common}><CircleCheck aria-hidden="true" /><span>{label}</span></span>
    default: {
      const Icon = signal.kind === "asks" ? MessageCircleQuestion : signal.kind === "permission" ? ShieldAlert
        : signal.kind === "waiting" ? Users : signal.kind === "stopped" ? StatusStopped : signal.kind === "limit" ? Hourglass : signal.kind === "noAi" ? Plug : CircleDashed
      return <span {...common}><Icon aria-hidden="true" /><span>{label}</span></span>
    }
  }
}

/** True for the 1.9 s after the card stops working: the light goes out instead of vanishing. */
export function useCodevalancheStudioSidebarCardCooling(working: boolean): boolean {
  const previous = useRef(working)
  const [cooling, setCooling] = useState(false)
  useEffect(() => {
    const was = previous.current
    previous.current = working
    if (working) { setCooling(false); return }
    if (!was) return
    setCooling(true)
    const timer = window.setTimeout(() => setCooling(false), 1900)
    return () => window.clearTimeout(timer)
  }, [working])
  return cooling
}

export type CodevalancheStudioSidebarCardBodyProps = {
  title: string
  signal: SidebarCardSignal | null
  unread?: boolean
  time?: { label: string; title?: string; dateTime?: string } | null
  branch?: string | null
  model?: { provider: CodevalancheProviderDriverId | null; agentId?: string | null; label: string } | null
  /** Shown only while working: the reasoning level the run uses is Ultra. */
  ultra?: boolean
  cooling?: boolean
  /** Replaces the title's own text, e.g. the fork mark before a forked conversation. */
  leading?: ReactNode
  /**
   * One line under the title: a short recap of the agent's last reply, like
   * Claude's own task list (Maintainer, 8 Nov 2026). Hidden with "Metadata" off.
   */
  recap?: string | null
  /**
   * Inside a project: the model with a status badge, a text chip for amber or red states,
   * then the recap and the branch or folder when present.
   */
  project?: CodevalancheStudioProjectCardFacts | null
  /** The coordinator's card: its recap also takes up to 2 lines. */
  twoLineRecap?: boolean
  /** f47 labels: a coloured dot for each label, after the title, named for screen readers and on hover. */
  labels?: readonly CodevalancheStudioConversationLabel[]
}

export function sidebarCardDataAttributes(input: { selected?: boolean; unread?: boolean; signal: SidebarCardSignal | null; ultra?: boolean; cooling?: boolean }) {
  const working = input.signal?.kind === "working" || input.signal?.kind === "progress"
  return {
    "data-sidebar-card": "",
    ...(input.selected ? { "data-selected": "" } : {}),
    ...(input.unread ? { "data-unread": "" } : {}),
    ...(working ? { "data-working": "", "data-velocity": input.ultra ? "ultra" : "normal" } : {}),
    ...(input.cooling ? { "data-cooling": "" } : {}),
  }
}

/**
 * ui-1145 (owner, 9 Nov 2026: the title came first and the line under it only
 * when the reply ended, so the card grew at the end). The line is there from
 * the moment the agent starts: "Working…" until its recap is written, then the
 * recap. Once shown it keeps its place, empty for the moment between the end
 * of the reply and its recap, so the card never jumps.
 */
function useCodevalancheStudioSidebarCardRecapLine(input: { recap?: string | null; working: boolean }): { text: string; pending: boolean } | null {
  const [reserved, setReserved] = useState(Boolean(input.recap) || input.working)
  useEffect(() => { if (input.recap || input.working) setReserved(true) }, [input.recap, input.working])
  if (input.recap) return { text: input.recap, pending: false }
  if (input.working) return { text: studioT("studio.remaining.working"), pending: true }
  return reserved ? { text: "", pending: true } : null
}

/** The inside of every sidebar card; the caller owns the link or button around it. */
export function CodevalancheStudioSidebarCardLabels({ labels }: { labels: readonly CodevalancheStudioConversationLabel[] }) {
  const names = labels.map(label => studioT(CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label])).join(", ")
  return <span className="cv-sbc-labels" data-testid="sidebar-card-labels" role="img" aria-label={names} title={names}>
    {labels.map(label => <span key={label} className="cv-sbc-label" data-label={label} />)}
  </span>
}

export function CodevalancheStudioSidebarCardBody(input: CodevalancheStudioSidebarCardBodyProps) {
  const working = input.signal?.kind === "working" || input.signal?.kind === "progress"
  const line = useCodevalancheStudioSidebarCardRecapLine({ recap: input.project?.recap ?? input.recap, working })
  // A project card is as tall as its words: an empty line there kept only its gap, an empty strip under the title.
  const recap = input.project && !line?.text ? null : line
  return <>
    {working || input.cooling ? <span className="cv-sbc-heat" aria-hidden="true" data-cooling={input.cooling && !working ? "" : undefined}>
      <i className="heat-base" /><i className="heat-a" /><i className="heat-b" /><i className="heat-c" />
      <i className="heat-cell cell-a" /><i className="heat-cell cell-b" /><i className="heat-cell cell-c" /><i className="heat-cell cell-d" />
      <i className="heat-seam" />
    </span> : null}
    <span className="cv-sbc-r1" data-project-card={input.project ? "" : undefined}>
      {input.project ? <CodevalancheStudioProjectSidebarStatusSlot facts={input.project} title={input.title} signal={input.signal} model={input.model} ultra={input.ultra} /> : input.leading}
      <span className="cv-sbc-title" data-testid="sidebar-card-title"><CodevalancheSidebarScrollingTitle text={input.title} /></span>
      {input.labels?.length ? <CodevalancheStudioSidebarCardLabels labels={input.labels} /> : null}
      <span className="cv-sbc-rt" data-testid="conversation-row-status">
        {input.project ? projectSidebarStatusHasChip(input.project.status, input.signal)
          ? input.project.status === "error" || !input.signal ? <CodevalancheStudioProjectSidebarErrorChip /> : <CodevalancheStudioSidebarCardSignal signal={input.signal} textOnly />
          : <>
            {input.unread ? <span className="cv-sbc-dot" data-testid="sidebar-card-unread" role="img" aria-label={studioT("studio.core.unreadConversation")} /> : null}
            {input.time ? <time className="cv-sbc-time" dateTime={input.time.dateTime} title={input.time.title}>{input.time.label}</time> : null}
          </>
        : input.signal ? <>
          <CodevalancheStudioSidebarCardSignal signal={input.signal} />
          {working && input.ultra ? <span className="cv-sbc-ultra" data-testid="sidebar-card-ultra">{studioT("studio.control.effort.ultra")}</span> : null}
        </> : <>
          {input.unread ? <span className="cv-sbc-dot" data-testid="sidebar-card-unread" role="img" aria-label={studioT("studio.core.unreadConversation")} /> : null}
          {input.time ? <time className="cv-sbc-time" dateTime={input.time.dateTime} title={input.time.title}>{input.time.label}</time> : null}
        </>}
      </span>
    </span>
    {recap ? <span className="cv-sbc-recap" data-testid="sidebar-card-recap" dir="auto" data-lines={input.project || input.twoLineRecap ? "2" : undefined} data-pending={recap.pending ? "" : undefined} title={recap.pending ? undefined : recap.text}>{recap.text}</span> : null}
    {input.project ? <CodevalancheStudioProjectSidebarPlaceRow place={input.project.place} /> : <span className="cv-sbc-r2">
      <span className="cv-sbc-wt" data-testid="sidebar-card-branch">
        {sidebarCardNamesBranch(input.branch) ? <><GitBranch aria-hidden="true" /><bdi dir="ltr">{input.branch}</bdi></> : null}
      </span>
      {input.model?.label ? <span className="cv-sbc-mdl" data-testid="sidebar-card-model">
        {input.model.provider ? <ProviderIcon provider={input.model.provider} agentId={input.model.agentId} className="size-[var(--cv-icon)] shrink-0" data-testid="codevalanche-conversation-agent-icon" /> : null}
        <span className="cv-sbc-mdl-label">{input.model.label}</span>
      </span> : null}
    </span>}
  </>
}
