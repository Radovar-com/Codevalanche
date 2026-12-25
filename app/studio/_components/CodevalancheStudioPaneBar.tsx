"use client"

import { Bot, FileDiff, Network, Files, FolderOpen, Earth as Globe2, ListChecks, MessageCircle, Smartphone, SquareTerminal } from "@/components/ui/icons"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { useEffect, useState, type ComponentType, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import { applyCodevalancheKeyboardKeymapToRows } from "@/lib/ui/keyboard-keymap.ts"
import {
  formatCodevalancheKeyboardShortcutById,
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
} from "@/lib/ui/keyboard-shortcuts.ts"

import {
  CODEVALANCHE_STUDIO_PANE_REGISTRY,
  isCodevalancheStudioPaneShown,
  type CodevalancheStudioPaneBadge,
  type CodevalancheStudioPaneBadgeState,
  type CodevalancheStudioPaneKind,
} from "./codevalancheStudioPaneRegistry"
import { buildCodevalancheStudioPaneBarButtonTestId } from "./useCodevalancheStudioPanes"
import { codevalancheStudioBrowserAgentActivity, type CodevalancheBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { requestCodevalancheStudioBrowserAgentTabFocus, useCodevalancheStudioBrowserAgentActivity, useCodevalancheStudioBrowserAgentHeldTabs } from "./useCodevalancheStudioBrowserAgentActivity"
import { useCodevalancheRunningWorkWorkspaceLive } from "./useCodevalancheRunningWork"
import { browserAgentName, CodevalancheStudioBrowserAgentMark } from "./CodevalancheStudioBrowserAgentMark"
import { useCodevalancheStudioBrowserConsentRequests } from "./codevalancheStudioBrowserConsentWatch"

/** One small icon per kind; the later kinds already have theirs. */
const CODEVALANCHE_STUDIO_PANE_ICONS: Readonly<Record<CodevalancheStudioPaneKind, ComponentType<{ className?: string; "aria-hidden"?: boolean }>>> = {
  files: FolderOpen,
  changes: FileDiff,
  browser: Globe2,
  android: Smartphone,
  terminal: SquareTerminal,
  chat: MessageCircle,
  plan: ListChecks,
  tasks: Bot,
  artifacts: Files,
  ios: Smartphone,
  worker: Network,
}

/** The Simulator's mark: the device's status names no run, so no agent is guessed. */
const ANDROID_AGENT_ACTOR: CodevalancheBrowserAgentActivity["actor"] = Object.freeze({ agentName: null, modelName: null, providerId: null })

/** What a screen reader hears for a badge, joined to the button's name ("Changes, 3 files"). */
function describeCodevalancheStudioPaneBadge(badge: CodevalancheStudioPaneBadge): string {
  if (badge.type === "count") return studioT(badge.describedBy, { count: badge.value })
  if (badge.type === "text") return studioT(badge.describedBy, { text: badge.text })
  return studioT(badge.describedBy)
}

function PaneBadge(input: { badge: CodevalancheStudioPaneBadge }) {
  const { badge } = input
  if (badge.type === "dot") {
    return <span aria-hidden="true" data-testid="codevalanche-pane-bar-badge" className="pointer-events-none absolute end-1 top-1 size-2 rounded-full bg-[var(--cv-accent)]" />
  }
  if (badge.type === "spinner") {
    return <span aria-hidden="true" data-testid="codevalanche-pane-bar-badge" className="pointer-events-none absolute end-1 top-1 size-2 animate-spin rounded-full border border-[var(--cv-accent)] border-t-transparent motion-reduce:animate-none" />
  }
  const text = badge.type === "count" ? (badge.value > 99 ? "99+" : String(badge.value)) : badge.text
  return (
    <span
      aria-hidden="true"
      data-testid="codevalanche-pane-bar-badge"
      className="pointer-events-none absolute -end-1 -top-1 min-w-[var(--cv-icon)] rounded-full bg-[var(--cv-accent)] px-1 text-center text-platform-caption font-semibold tabular-nums text-[var(--cv-accent-contrast)]"
    >
      {text}
    </span>
  )
}

/**
 * THE PANE BAR (owner, 14 Oct 2026): a column at the window's inline-end edge,
 * on the app's own background, with a 52 px rail, 40 px buttons and 20 px icons.
 * A button opens its pane or, when the pane is open, closes it. Its tooltip
 * names the pane and the shortcut that toggles it; its badge never covers the
 * icon. The footer is a slot another surface fills (subscription gauges).
 */
export function CodevalancheStudioPaneBar(input: {
  openKinds: readonly CodevalancheStudioPaneKind[]
  badges: CodevalancheStudioPaneBadgeState
  onToggle: (kind: CodevalancheStudioPaneKind, keyboard: boolean) => void
  selectedWorkspaceId?: string | null
  onOpenBrowserAgent?: (activity: CodevalancheBrowserAgentActivity) => void
  /** The conditional kinds that are relevant now (the Simulator: a mobile project, a running device, an agent used it). */
  presentKinds?: readonly CodevalancheStudioPaneKind[]
  /** Kinds this conversation does not offer (a Coordinator's side chat): no button. */
  unofferedKinds?: readonly CodevalancheStudioPaneKind[]
  /** An agent is using this conversation's Android device now: its mark sits on the Simulator button. */
  androidAgentUsing?: boolean
  footer?: ReactNode
}) {
  const keymap = useCodevalancheKeymap()
  const workspaceActivity = useCodevalancheStudioBrowserAgentActivity().filter(entry => entry.workspaceId === input.selectedWorkspaceId)
  const browserActivity = workspaceActivity.filter(entry => entry.status !== "idle")
    .sort((a, b) => b.lastActionAt - a.lastActionAt)[0]
  const workspaceRunLive = useCodevalancheRunningWorkWorkspaceLive(input.selectedWorkspaceId ?? null)
  const browserConsents = useCodevalancheStudioBrowserConsentRequests({ workspaceId: input.selectedWorkspaceId ?? null,
    active: (workspaceRunLive || browserActivity?.status === "acting") && !input.openKinds.includes("browser"), live: true })
  const waitingRunId = browserConsents[0]?.runKey ?? null
  const waitingTabs = workspaceActivity.filter(entry => entry.runId === waitingRunId)
  const waitingActivity = waitingTabs.length === 1 ? waitingTabs[0] : undefined
  // Take over (tab 6, badge 8): while the run is live and the person has its tab, the agent is waiting on them.
  const heldTabs = useCodevalancheStudioBrowserAgentHeldTabs()
  const heldActivity = workspaceRunLive ? workspaceActivity.find(entry => heldTabs.some(held => held.workspaceId === entry.workspaceId && held.tabId === entry.tabId)) : undefined
  const waitingActor = browserConsents.length ? waitingTabs[0]?.actor ?? codevalancheStudioBrowserAgentActivity.actorForRun(waitingRunId ?? "") : null
  const artifacts = useStudioArtifacts()
  // The bar sits at the inline end: its tooltips open toward the content.
  const tooltipSide = useCodevalancheTextDirection() === "rtl" ? "right" : "left"
  // The server cannot see `navigator`: the non-Apple chords first, corrected once it can.
  const [platform, setPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  useEffect(() => {
    setPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
  }, [])
  const rows = applyCodevalancheKeyboardKeymapToRows(listCodevalancheKeyboardShortcuts(), keymap)
  return (
    <TooltipProvider>
      <nav
        aria-label={studioT("studio.panes.bar")}
        data-testid="codevalanche-pane-bar"
        className="cv-pane-bar no-scrollbar flex w-[var(--cv-pane-bar-width)] shrink-0 flex-col items-center gap-2 overflow-y-auto py-4"
      >
        {CODEVALANCHE_STUDIO_PANE_REGISTRY.filter((entry) => isCodevalancheStudioPaneShown(entry, input.presentKinds) && !input.unofferedKinds?.includes(entry.kind)).map((entry) => {
          const Icon = CODEVALANCHE_STUDIO_PANE_ICONS[entry.kind]
          const name = studioT(entry.labelKey)
          const open = input.openKinds.includes(entry.kind)
          const badge: CodevalancheStudioPaneBadge | null = entry.kind === "artifacts" && artifacts?.unseenCount ? { type: "count", value: artifacts.unseenCount, describedBy: "studio.artifacts.newCount" } : entry.badge(input.badges)
          const shortcut = formatCodevalancheKeyboardShortcutById(entry.toggleShortcutId, platform, rows)
          const label = badge ? studioT("studio.panes.buttonWithBadge", { name, badge: describeCodevalancheStudioPaneBadge(badge) }) : name
          const agentWaiting = entry.kind === "browser" && !open && waitingActor !== null
          const agentHeld = entry.kind === "browser" && !open && !agentWaiting && heldActivity !== undefined
          const agentActivity = entry.kind === "browser" && !open ? (agentWaiting ? waitingActivity : heldActivity ?? browserActivity) : undefined
          // Permission may precede browser_open: show its real run actor without
          // fabricating a tab or handing that permission to an unrelated tab.
          const androidAgent = entry.kind === "android" && input.androidAgentUsing === true
          const agentMark = androidAgent ? { actor: ANDROID_AGENT_ACTOR, status: "acting" as const } : agentActivity ?? (agentWaiting && waitingActor ? { actor: waitingActor, status: "idle" as const } : undefined)
          const agentDescription = androidAgent ? studioT("studio.android.agent") : agentMark ? studioT(agentWaiting ? "studio.browserAgent.waitingForPermission" : agentHeld ? "studio.browserAgent.waitingTakenOver" : "studio.browserAgent.usingBrowser", { agent: browserAgentName(agentMark.actor) }) : null
          return (
            <SimpleTooltip key={entry.kind} side={tooltipSide} label={agentDescription || (shortcut ? studioT("studio.panes.tooltipWithShortcut", { name, shortcut }) : name)}>
              <Button
                variant="unstyled"
                size="unstyled"
                type="button"
                aria-label={agentDescription ? `${label}, ${agentDescription}` : label}
                aria-pressed={open}
                data-testid={buildCodevalancheStudioPaneBarButtonTestId(entry.kind)}
                data-state={open ? "open" : "closed"}
                onClick={(event) => {
                  if (agentActivity) {
                    requestCodevalancheStudioBrowserAgentTabFocus(agentActivity)
                    if (input.onOpenBrowserAgent) { input.onOpenBrowserAgent(agentActivity); return }
                  }
                  input.onToggle(entry.kind, event.detail === 0)
                }}
                className={[
                  "cv-studio-rail-button relative grid size-10 shrink-0 place-items-center rounded-[var(--ui-radius-md)]",
                  "transition-colors duration-[var(--motion-base)] ease-[var(--ease-out)]",
                  "ui-hover-surface",
                  open ? "bg-[var(--cv-surface-selected)] text-[var(--cv-fg)]" : "text-[var(--cv-fg-muted)]",
                ].join(" ")}
              >
                <Icon aria-hidden className="size-[var(--cv-icon-lg)]" />
                {agentMark ? <CodevalancheStudioBrowserAgentMark activity={agentMark} waiting={agentWaiting || agentHeld} className="absolute bottom-1 end-1" /> : null}
                {badge ? <PaneBadge badge={badge} /> : null}
              </Button>
            </SimpleTooltip>
          )
        })}
        <div data-testid="codevalanche-pane-bar-footer" className="mt-auto flex w-full shrink-0 flex-col items-center gap-2" >
          {input.footer}
        </div>
      </nav>
    </TooltipProvider>
  )
}
