import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceActivityLedgerReport } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceComputerUseActionDescriptor } from "@/lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"

export type CodevalancheStudioComputerUseSession = {
  sessionId: string
  source?: "native"
  status:
    | "active"
    | "observing"
    | "acting"
    | "waiting_app_approval"
    | "waiting_action_confirmation"
    | "stopped"
    | "failed"
  url: string
  title: string
  lastTool: string
  updatedAt: string
  app?: { id: string; displayName: string }
  controlTier?: "full" | "view_only" | "click_only" | "denied"
  target?: { id: string; title: string | null } | null
  action?: CodevalancheWorkspaceComputerUseActionDescriptor | null
  pendingDecision?: {
    kind: "app_access" | "action_confirmation"
    nonce: string
    decision: "allow_once" | "allow_always" | "deny" | null
    decidedAt: string | null
    /** Asked in the run's conversation: this panel only mirrors the question. */
    answerIn?: "conversation"
  } | null
  failure?: string | null
}

/** `localhost:3003` rather than the whole address, as Codex shows it. */
export function localServerAddress(url: string): string {
  try { return new URL(url).host } catch { return url }
}

export function buildCodevalancheActivityStatusItems(input: {
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  conversationTransientStates: Record<string, StudioConversationTransientState>
  activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
}) {
  const attentionItems = [
    ...Object.entries(input.conversationTransientStates).flatMap(([conversationId, state]) => {
      if (state !== "awaiting_approval") return []
      const title = input.conversationSummaries.find((conversation) => conversation.id === conversationId)?.title || "Conversation"
      return [{ id: `approval:${conversationId}`, label: studioT("studio.core.approvalNeeded"), detail: title }]
    }),
    ...(input.activityLedgerReport?.summary.blockedCount
      ? [{ id: "ledger:blocked", label: studioT("studio.activity.ledgerBlocked", { count: input.activityLedgerReport.summary.blockedCount }), detail: studioT("studio.core.recentActivity") }]
      : []),
    ...(input.activityLedgerReport?.summary.warningCount
      ? [{ id: "ledger:warnings", label: studioT("studio.activity.ledgerWarnings", { count: input.activityLedgerReport.summary.warningCount }), detail: studioT("studio.core.recentActivity") }]
      : []),
  ]
  const runningItems = Object.entries(input.conversationTransientStates).flatMap(([conversationId, state]) => {
    if (state !== "running") return []
    return [{
      id: conversationId,
      label: input.conversationSummaries.find((conversation) => conversation.id === conversationId)?.title || studioT("studio.activity.untitledConversation"),
      detail: studioT("studio.activity.runningDetail"),
    }]
  })
  return { attentionItems, runningItems }
}

export function computerUseStatusChipClass(status: CodevalancheStudioComputerUseSession["status"]): string {
  const base = "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap "
  switch (status) {
    case "active":
    case "acting":
      return base + "bg-[color-mix(in_srgb,var(--cv-success)_13%,transparent)] text-[var(--cv-success)]"
    case "observing":
    case "waiting_app_approval":
    case "waiting_action_confirmation":
      return base + "bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] text-[var(--cv-warning)]"
    case "failed":
      return base + "bg-[color-mix(in_srgb,var(--cv-danger)_14%,transparent)] text-[var(--cv-danger)]"
    case "stopped":
      return base + "bg-[color-mix(in_srgb,var(--cv-fg-muted)_13%,transparent)] text-[var(--cv-fg-muted)]"
  }
}

export function computerUseStatusLabel(status: CodevalancheStudioComputerUseSession["status"]): string {
  switch (status) {
    case "active": return studioT("studio.core.computerUseStatusActive")
    case "observing": return studioT("studio.core.computerUseStatusObserving")
    case "acting": return studioT("studio.core.computerUseStatusActing")
    case "waiting_app_approval": return studioT("studio.core.approvalNeeded")
    case "waiting_action_confirmation": return studioT("studio.core.computerUseStatusConfirmationNeeded")
    case "stopped": return studioT("studio.core.computerUseStatusStopped")
    case "failed": return studioT("studio.core.computerUseStatusFailed")
  }
}

export function computerUseControlTierLabel(
  tier: CodevalancheStudioComputerUseSession["controlTier"],
): string {
  switch (tier) {
    case "full": return studioT("studio.core.computerUseControlTierFull")
    case "click_only": return studioT("studio.core.computerUseControlTierClickOnly")
    case "view_only": return studioT("studio.core.computerUseControlTierViewOnly")
    case "denied": return studioT("studio.core.computerUseControlTierDenied")
    default: return studioT("studio.core.computerUseControlTierAppScoped")
  }
}

export function readWorkspaceRevealBridge(): {
  revealWorkspace(path: string): Promise<{ ok?: boolean; error?: string }>
} | null {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: {
      revealWorkspace?: (path: string) => Promise<{ ok?: boolean; error?: string }>
    }
  }).codevalancheDesktop
  return typeof desktop?.revealWorkspace === "function"
    ? { revealWorkspace: desktop.revealWorkspace.bind(desktop) }
    : null
}

export function readComputerUsePipBridge(): {
  computerUsePip(
    workspaceId: string,
    action: "show" | "hide" | "focus",
    url: string,
    sessionId: string,
    updatedAt: string,
  ): Promise<{ ok?: boolean; visible?: boolean; error?: string }>
} | null {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: {
      computerUsePip?: (
        workspaceId: string,
        action: "show" | "hide" | "focus",
        url: string,
        sessionId: string,
        updatedAt: string,
      ) => Promise<{ ok?: boolean; visible?: boolean; error?: string }>
    }
  }).codevalancheDesktop
  return typeof desktop?.computerUsePip === "function"
    ? { computerUsePip: desktop.computerUsePip.bind(desktop) }
    : null
}

export async function openRepositoryUrl(url: string): Promise<boolean> {
  if (!/^https:\/\/github\.com\//.test(url)) return false
  const desktop = (window as typeof window & {
    codevalancheDesktop?: { openExternal?: (targetUrl: string) => Promise<{ ok?: boolean }> }
  }).codevalancheDesktop
  if (typeof desktop?.openExternal === "function") {
    try {
      const result = await desktop.openExternal(url)
      return result?.ok === true
    } catch {
      return false
    }
  }
  return window.open(url, "_blank", "noopener,noreferrer") !== null
}
