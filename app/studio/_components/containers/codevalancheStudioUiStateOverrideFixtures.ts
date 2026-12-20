import {
  CODEVALANCHE_GOAL_BLOCKED_RULE,
  CODEVALANCHE_GOAL_COMPLETION_RULE,
  type CodevalancheGoalRecord,
} from "@/lib/agent/codevalancheAgentRuntimeContracts"
import type {
  CodevalancheStudioChatPendingAttachment,
  CodevalancheStudioQueuedPrompt,
} from "../codevalancheStudioChatPanelShared"
import type {
  CodevalancheAgentStudioProjection,
  CodevalancheAgentStudioRunHistoryItem,
} from "@/lib/agent/codevalancheAgentStudioProjection"
import type { StudioChatLocalEntry } from "../../_state/studioReducer.ts"
import type { CodevalancheComposerFollowUpCapability } from "@/lib/ai/codevalancheComposerFollowUpContract"
import type { CodevalancheStudioComposerSteerStatus } from "../codevalancheStudioComposerFollowUpNoticeModel"
import type { CodevalancheActivityInboxReport } from "@/lib/codevalanche/workspace/workspaceActivityInbox.ts"
import type { CodevalancheWorkspaceActivityLedgerReport } from "@/lib/codevalanche/workspace/schemas/delivery.ts"
import type { CodevalancheStudioUsageLimitWarningView } from "./codevalancheDesktopUsageLimitWarning.ts"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "../workspaceRevisionNoticeModel"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog"
import type { CodevalancheVoiceEngineResolution } from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract"

export type CodevalancheStudioUiStateOverride = {
  caseId: string
  label: string
  /** What this case is for, shown in the dev picker. */
  covers: string
  projection: CodevalancheAgentStudioProjection | null
  runHistory?: CodevalancheAgentStudioRunHistoryItem[]
  /** Dev-only transcript rows for message-identity behavior proofs. */
  localEntries?: StudioChatLocalEntry[]
  isRunningAgent?: boolean
  runningStatusLabel?: string
  runningElapsedMs?: number
  /**
   * Composer-side state. These are NOT part of the run projection — they are
   * separate panel props — so they are listed separately rather than smuggled
   * into the projection, which would misrepresent where each one comes from.
   */
  activeGoal?: CodevalancheGoalRecord | null
  conversationGoals?: CodevalancheGoalRecord[]
  goalListVisible?: boolean
  queuedPrompts?: CodevalancheStudioQueuedPrompt[]
  pendingPrompt?: string | null
  pendingPromptCreatedAt?: string | null
  pendingAttachments?: CodevalancheStudioChatPendingAttachment[]
  isSubmittingPrompt?: boolean
  /**
   * The composer follow-up notice, which only exists while a run is live and
   * therefore cannot be reached any other way. Fabricating the CAPABILITY is
   * enough: the notice is derived from it by the shipped model, so the case
   * exercises the real copy and the real branch.
   */
  followUpCapability?: CodevalancheComposerFollowUpCapability | null
  followUpSteers?: readonly Omit<CodevalancheStudioComposerSteerStatus, "conversationKey">[]
  /**
   * The composer draft itself. The slash-command menu, the reference chips
   * and the send button's enabled state are all functions of what is TYPED,
   * and typing is the one thing a screenshot of a fabricated state cannot
   * do -- so the case types for the reader.
   */
  agentPrompt?: string
  composerReferences?: readonly string[]
  /**
   * The banners and notices that live around the composer. Each one is a
   * separate panel prop with its own trigger in the real app (a provider
   * limit, a workspace that moved under a run, another agent holding the
   * lock), and none of them can be summoned on demand.
   */
  usageLimitWarning?: CodevalancheStudioUsageLimitWarningView | null
  workspaceRevisionNotice?: CodevalancheStudioWorkspaceRevisionNotice | null
  attachmentFeedback?: string | null
  attachmentCapabilityNotice?: "localModelCannotSeeImages" | null
  queueMigrationConflict?: boolean
  activityLedger?: CodevalancheWorkspaceActivityLedgerReport | null
  contextOccupancySnapshot?: {
    occupancy: NonNullable<CodevalancheAgentStudioProjection["contextOccupancy"]>
    status: "live" | "completed"
  } | null
  showInitialBrief?: boolean
  chatModelsStatus?: "loading" | "live" | "fallback"
  chatModelFallbackNote?: string
  /**
   * The right-hand Activity overlay. It is the one panel that fetches its own
   * report from `/api/codevalanche/activity-inbox`, so a case hands it the
   * answer directly and the component skips the request: `loading` and
   * `error` are states the network reaches only by failing on cue.
   */
  activityInbox?: {
    state: "loading" | "error" | "ready"
    error?: string
    report?: CodevalancheActivityInboxReport
  }
  /**
   * Sidebar row states, applied to the visible conversation list IN ORDER.
   *
   * Ordinal rather than keyed by conversation id on purpose: the ids belong
   * to whatever conversations the reader actually has on their machine, and a
   * fixture that named ids would light up on exactly one computer -- the one
   * it was written on.
   */
  conversationRowStates?: ReadonlyArray<"running" | "completed" | "awaiting_approval">
  /**
   * The selected model. Needed for more than the picker: the slash-command
   * menu reads the selected harness's own command list, so with no model
   * chosen there is no harness to ask and the menu can never open.
   */
  selectedChatModel?: CodevalancheChatModelOption | null
  /**
   * Dictation, which is otherwise unreachable on demand: the engine comes
   * from a server probe and the phases come from a live microphone, a live
   * upload and whatever the user happens to say.
   *
   * `phase` is DRAWN, never run. The recorder keeps its real phase for every
   * effect, so a case can show a recording without opening a microphone.
   */
  voiceDictation?: {
    engine?: CodevalancheVoiceEngineResolution
    engineLabel?: string | null
    phase?:
      | { kind: "idle" }
      | { kind: "opening" }
      | { kind: "recording"; startedAtMs: number; elapsedMs: number }
      | { kind: "transcribing" }
      | { kind: "refused"; message: string; retryable: boolean; reason?: "permission-denied" }
  }
}

export const NOW = () => new Date().toISOString()

/**
 * The shape every case starts from. Written out in full rather than built by a
 * partial spread so a new required field on the projection breaks THIS file at
 * compile time instead of rendering an undefined row at runtime.
 */
export function baseProjection(
  overrides: Partial<CodevalancheAgentStudioProjection>,
): CodevalancheAgentStudioProjection {
  return {
    runId: "run_uistate_0001",
    status: "running",
    summary: "Fabricated dev-only state.",
    assistantMessage: null,
    planProposal: null,
    pendingRemoteApproval: null,
    pendingApproval: null,
    pendingUserQuestion: null,
    externalDiff: null,
    externalDiffDecision: null,
    changeSet: null,
    externalDiffVerified: false,
    proofCard: { runId: "run_uistate_0001", status: "empty", claims: [] },
    timeline: [],
    messageParts: [],
    childActivities: [],
    agentPlan: null,
    cancellation: { requested: false, phase: "none", boundaryLabel: null, detail: null },
    budget: { entries: [], exhausted: false, blockingReasons: [] },
    runningExternalToolCallId: null,
    codex: null,
    contextOccupancy: null,
    failedReason: null,
    ...overrides,
  }
}

export function goal(overrides: Partial<CodevalancheGoalRecord> & { id: string }): CodevalancheGoalRecord {
  return {
    objective: "Make every invoice total round half-even.",
    status: "active",
    createdAt: NOW(),
    updatedAt: NOW(),
    actorId: "local-user",
    completionRule: CODEVALANCHE_GOAL_COMPLETION_RULE,
    blockedRule: CODEVALANCHE_GOAL_BLOCKED_RULE,
    evidenceRefs: [],
    latestProgressSummary: "Rounding helper extracted; call sites still to update.",
    ...overrides,
  }
}

/**
 * One Activity-overlay row.
 *
 * Written out in full rather than spread from a partial so a new required
 * field on the contract breaks this file at compile time instead of rendering
 * an undefined row -- the same rule `baseProjection` follows.
 */
export function inboxItem(overrides: {
  id: string
  status: CodevalancheActivityInboxReport["items"][number]["status"]
  conversationTitle: string
  workspaceName?: string
  detail?: string
  unread?: boolean
}): CodevalancheActivityInboxReport["items"][number] {
  return {
    id: overrides.id,
    href: "/studio",
    workspaceId: "cws_uistate_inbox",
    workspaceName: overrides.workspaceName ?? "Billing",
    conversationId: `cwc_${overrides.id}`,
    conversationTitle: overrides.conversationTitle,
    runId: null,
    driverRunId: null,
    status: overrides.status,
    title: overrides.conversationTitle,
    detail: overrides.detail ?? "",
    occurredAt: NOW(),
    lastActivityId: null,
    unread: overrides.unread ?? false,
  }
}

export function inboxReport(
  items: CodevalancheActivityInboxReport["items"],
  overrides: { truncated?: boolean } = {},
): CodevalancheActivityInboxReport {
  return {
    items,
    // Derived, not stated: a header count that disagreed with the dots below
    // it would be a defect this harness invented rather than one it found.
    unreadCount: items.filter((item) => item.unread).length,
    generatedAt: NOW(),
    truncated: overrides.truncated ?? false,
  }
}

export function ledgerEntry(overrides: {
  id: string
  kind: CodevalancheWorkspaceActivityLedgerReport["entries"][number]["kind"]
  title: string
  summary: string
  status: CodevalancheWorkspaceActivityLedgerReport["entries"][number]["status"]
}): CodevalancheWorkspaceActivityLedgerReport["entries"][number] {
  return {
    id: overrides.id,
    workspaceId: "cws_uistate_ledger",
    kind: overrides.kind,
    title: overrides.title,
    summary: overrides.summary,
    status: overrides.status,
    relatedId: null,
    toolName: null,
    changedPaths: [],
    coordinationFileDiffs: [],
    details: [],
    startedAt: NOW(),
    completedAt: NOW(),
    createdAt: NOW(),
    durationMs: 4_200,
  }
}

export function ledgerReport(
  entries: CodevalancheWorkspaceActivityLedgerReport["entries"],
): CodevalancheWorkspaceActivityLedgerReport {
  return {
    workspaceId: "cws_uistate_ledger",
    workspaceName: "UI Annotation Bench",
    sourceOfTruth: "derived_from_workspace_histories",
    // Counted from the entries for the same reason the inbox count is: the
    // card's own visibility predicate reads this summary, so a hand-written
    // number could make the case show a card the real rule would hide.
    summary: {
      entryCount: entries.length,
      agentRunCount: entries.filter((entry) => entry.kind === "agent_run").length,
      toolCallCount: entries.filter((entry) => entry.kind === "tool_call").length,
      workspaceActivityCount: entries.filter((entry) => entry.kind === "workspace_activity").length,
      blockedCount: entries.filter((entry) => entry.status === "blocked").length,
      warningCount: entries.filter((entry) => entry.status === "warn").length,
    },
    entries,
    generatedAt: NOW(),
  }
}

/**
 * A selected model for the slash-command cases.
 *
 * The menu lists what the selected harness itself reports through the command
 * route -- the app never invents commands -- so with no model chosen typing `/`
 * opens nothing. A slash-command case that did not also select a model would
 * show an empty composer and call it coverage.
 */
export function slashModel(): CodevalancheChatModelOption {
  return { id: "claude:claude-opus-5", label: "Claude Opus 5", provider: "anthropic" }
}

export function queued(id: string, body: string): CodevalancheStudioQueuedPrompt {
  return { id, body, createdAt: NOW() }
}

/**
 * A real image, small enough to inline.
 *
 * The preview dialog renders `previewUrl` in an <img>. A null there meant the
 * demo could show the CHIP but never what opening one looks like, which is half
 * of what an attachment is.
 */
function demoPreview(hue: number): string {
  const svg = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"640\" height=\"400\">",
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0" stop-color="hsl(${hue} 62% 58%)"/>`,
    `<stop offset="1" stop-color="hsl(${(hue + 48) % 360} 58% 42%)"/>`,
    "</linearGradient></defs>",
    `<rect width="640" height="400" fill="url(#g)"/>`,
    `<circle cx="500" cy="96" r="56" fill="rgba(255,255,255,0.22)"/>`,
    `<rect x="48" y="270" width="360" height="18" rx="9" fill="rgba(255,255,255,0.35)"/>`,
    `<rect x="48" y="304" width="220" height="18" rx="9" fill="rgba(255,255,255,0.22)"/>`,
    "</svg>",
  ].join("")
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

export function pending(
  localId: string,
  fileName: string,
  kind: "image" | "document",
  hue = 210,
): CodevalancheStudioChatPendingAttachment {
  return {
    localId,
    fileName,
    mimeType: kind === "image" ? "image/png" : "application/pdf",
    sizeBytes: 412_000,
    kind,
    // Images get a real preview so the dialog has something to open; documents
    // keep null, which is what the product does for them.
    previewUrl: kind === "image" ? demoPreview(hue) : null,
    status: "ready",
    error: null,
  }
}
