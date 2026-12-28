import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceActivityLedgerReport } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS } from "../../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import type { CodevalancheStudioActivityLedgerUnread } from "./codevalancheStudioShellProps"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"

import type { CodevalancheWorkspaceNativeComputerUseActivity as NativeSession } from "../../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

export type CodevalancheStudioComputerUseCard =
  Pick<NativeSession, "sessionId" | "title" | "updatedAt"> &
  Partial<Pick<NativeSession, "source" | "app" | "controlTier" | "target" | "action" | "pendingDecision" | "failure">> & {
    status: "active" | NativeSession["status"]
    url: string
    lastTool: string
  }

/** `localhost:3003` rather than the whole address, as Codex shows it. */
export function localServerAddress(url: string): string {
  try { return new URL(url).host } catch { return url }
}

export function buildCodevalancheActivityStatusItems(input: {
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  conversationTransientStates: Record<string, StudioConversationTransientState>
  activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
  activityLedgerUnread?: CodevalancheStudioActivityLedgerUnread | null
}) {
  const counts = input.activityLedgerReport?.summary ?? input.activityLedgerUnread
  const attentionItems = [
    ...Object.entries(input.conversationTransientStates).flatMap(([conversationId, state]) => {
      if (state !== "awaiting_approval") return []
      const title = input.conversationSummaries.find((conversation) => conversation.id === conversationId)?.title || "Conversation"
      return [{ id: `approval:${conversationId}`, label: studioT("studio.core.approvalNeeded"), detail: title }]
    }),
    ...(counts?.blockedCount
      ? [{ id: "ledger:blocked", label: studioT("studio.activity.ledgerBlocked", { count: counts.blockedCount }), detail: studioT("studio.core.recentActivity") }]
      : []),
    ...(counts?.warningCount
      ? [{ id: "ledger:warnings", label: studioT("studio.activity.ledgerWarnings", { count: counts.warningCount }), detail: studioT("studio.core.recentActivity") }]
      : []),
    ...(!input.activityLedgerReport && input.activityLedgerUnread
      ? [{ id: "ledger:unread", label: studioT("studio.core.recentActivity"), detail: studioT("studio.favorites.unavailable") }]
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

export function computerUseStatusChipClass(status: CodevalancheStudioComputerUseCard["status"]): string {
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

export function computerUseStatusLabel(status: CodevalancheStudioComputerUseCard["status"]): string {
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
  tier: CodevalancheStudioComputerUseCard["controlTier"],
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
  ): Promise<unknown>
} | null {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: {
      computerUsePip?: (
        workspaceId: string,
        action: "show" | "hide" | "focus",
        url: string,
        sessionId: string,
        updatedAt: string,
      ) => Promise<unknown>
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

// A broken update must not erase the last readable card.
export function isActivitySession(value: unknown): value is CodevalancheStudioComputerUseCard {
  if (!isRecord(value) || typeof value.sessionId !== "string" || !value.sessionId
    || typeof value.title !== "string" || typeof value.updatedAt !== "string"
    || typeof value.url !== "string" || typeof value.lastTool !== "string") return false
  if (value.source !== undefined && value.source !== "native") return false
  switch (value.status) {
    case "active": case "observing": case "acting": case "waiting_app_approval":
    case "waiting_action_confirmation": case "stopped": case "failed": break
    default: return false
  }
  const { app, target, action, pendingDecision: pending, controlTier, failure } = value
  if (app !== undefined && (!isRecord(app) || typeof app.id !== "string" || typeof app.displayName !== "string")) return false
  if (target != null && (!isRecord(target) || typeof target.id !== "string" || (target.title !== null && typeof target.title !== "string"))) return false
  if (controlTier !== undefined && controlTier !== "full" && controlTier !== "view_only" && controlTier !== "click_only" && controlTier !== "denied") return false
  if (failure != null && typeof failure !== "string") return false
  if (action != null) {
    if (!isRecord(action) || !CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS.some(key => key === action.key)) return false
    if (action.params !== undefined && (!isRecord(action.params) ||
      !Object.values(action.params).every(item => typeof item === "string" || typeof item === "number"))) return false
  }
  return pending == null || (isRecord(pending)
    && (pending.kind === "app_access" || pending.kind === "action_confirmation")
    && typeof pending.nonce === "string" && pending.nonce.length > 0
    && (pending.decision === null || pending.decision === "allow_once" || pending.decision === "allow_always" || pending.decision === "deny")
    && (pending.decidedAt === null || typeof pending.decidedAt === "string")
    && (pending.answerIn === undefined || pending.answerIn === "conversation"))
}
