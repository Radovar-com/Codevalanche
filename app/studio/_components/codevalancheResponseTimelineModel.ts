import { formatCodevalancheDuration as formatSharedDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { describeCodevalancheStudioRunFailureDetail } from "./codevalancheStudioRunFailureDetail.ts"
import { localizeCodevalancheLiveStatusLabel } from "./codevalancheLiveStatusLabels.ts"
import { codexCommandMayStillRun } from "./codevalancheAgentRunStepExit.ts"
import { resolveCodevalancheResponseTimelineRunFolder } from "./codevalancheResponseTimelineRunFolder.ts"
import { describeCodevalancheShellCommand, readCodevalancheApprovalPreviewText } from "../../../lib/agent/codevalancheAgentShellCommandDisplay.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioDisplayStatus, readCodevalancheAgentStudioLifecycleStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import type {
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioPendingApproval,
  CodevalancheAgentStudioProjection,
  CodevalancheAgentStudioRemoteApproval,
  CodevalancheAgentStudioRunFileSafetyEntry,
  CodevalancheAgentStudioRunHistoryItem,
} from "@/lib/agent/codevalancheAgentStudioProjection"
import type {
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceRunningReview,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "./workspaceRevisionNoticeModel"
import type { CodevalancheStudioBackgroundWorkRow } from "./codevalancheStudioBackgroundWorkActions.ts"
import type { CodevalancheDesktopBrowserConsentRequest } from "@/lib/desktop/codevalancheDesktopBrowserConsent"

export type CodevalancheResponseTimelineTone = "neutral" | "running" | "waiting" | "success" | "warning" | "danger"

type CodevalancheResponseTimelineRecoveryChoice = "continue" | "verify" | "repeat" | "stop"

export type CodevalancheResponseTimelinePart =
  /** Tipar 8: first quiet line of a working turn, the folder its agent was launched in. */
  | { kind: "folder"; id: string; path: string }
  | {
      /**
       * W2-A04: a command is holding the turn, or the turn ended with live
       * background work. One quiet line NAMES it, right above the live line,
       * with "Move to preview" when there is a project to preview; see
       * `codevalancheStudioBackgroundWorkActions.ts`.
       */
      kind: "background_work"
      id: string
      row: CodevalancheStudioBackgroundWorkRow
    }
  | {
      kind: "live"
      id: string
      label: string
      detail: string | null
      durationLabel: string | null
      tone: CodevalancheResponseTimelineTone
      canCancel: boolean
      cancelRequested: boolean
      /**
       * Item 3: while the run works, the row is ONE muted line, "Working ·
       * 13m 42s", then what is happening in plain words (`activity`). Null when
       * the row states something else (approval, stop, a verdict).
       */
      headline?: string | null
      activity?: string | null
    }
  | {
      kind: "recovery"
      id: string
      lastConfirmedToolCallId: string | null
      uncertainToolCallId: string
      verification: NonNullable<CodevalancheAgentStudioProjection["recovery"]>["verification"]
      /**
       * H112: only the choices this run can really carry, in order. A choice
       * that cannot run for this harness is not drawn at all.
       */
      choices: readonly CodevalancheResponseTimelineRecoveryChoice[]
      /** What Verify found, in the reader's words; empty before Verify. */
      checkLines: readonly string[]
    }
  | {
      kind: "approval"
      id: string
      approvalId: string
      scope: "fs.write" | "remote.execute" | "terminal.exec" | "plugin.execute"
      scopeLabel: string
      riskLabel: string
      commandPreview: string | null
      cwd: string | null
      remoteOnly: boolean
      /** A Computer Use app question: rendered as "Let the agent use {application}?". */
      vercel?: CodevalancheAgentStudioPendingApproval["vercel"] | null
      computerUse?: CodevalancheAgentStudioPendingApproval["computerUse"] | null
      /**
       * #56: the harness's own "don't ask again" answer; null when the harness offered none.
       * It replaces `canAlwaysAllow` / `canAllowSession`, which guessed from the scope and were never shown.
       */
      allowAlways?: CodevalancheAgentStudioPendingApproval["allowAlways"] | null
      /** "Deny" can carry the owner's words to this agent: the field appears after Deny. */
      denyReason?: boolean
      /** RV1 N3: part of the card's text is hidden because it looks like a secret. */
      maskedText?: boolean
      /** Review A3-01: what approving does, in the reader's words, when a raw command would say nothing. */
      detail?: string | null
    }
  | {
      /**
       * The agent's built-in browser is waiting on the person: open a site it
       * has no answer for yet, or save a file (Settings > Browser, Ask). The
       * same approval-style row as `approval`, answered through the browser
       * consent route; "Always" answers are remembered per site.
       */
      kind: "browser-consent"
      id: string
      request: CodevalancheDesktopBrowserConsentRequest
    }
  | {
      kind: "changes"
      id: string
      runId: string | null
      /** Persisted artifact identity for read-only historical inspection. */
      artifactId?: string | null
      title: string
      statusLabel: string | null
      changedPaths: string[]
      addedLineCount: number
      deletedLineCount: number
      verified: boolean
      previewTruncated: boolean
      truncationNotice: string | null
      diffPreview: string | null
      diffHunks: Array<{
        id: string
        path: string
        header: string
        lines: Array<{ type: "context" | "add" | "remove"; value: string }>
      }>
      proofClaims: Array<{ id: string; label: string; status: "verified" | "unverified" | "unknown" | "failed"; note: string | null; waived: boolean }>
      canReview: boolean
      applied: boolean
      hasDecision: boolean
      decisionResult: CodevalancheAgentStudioExternalDiffDecision["result"] | null
      overlapNotice: string | null
      /**
       * Live defect 3: files the write-safety guard saw this run delete or
       * leave empty, drawn in this card instead of as English text appended
       * to the model's answer. Absent when the run did neither.
       */
      fileSafety?: CodevalancheAgentStudioRunFileSafetyEntry[]
    }
  | {
      kind: "review"
      id: string
      fileCount: number
      addedLineCount: number
      deletedLineCount: number
      durationLabel: string | null
    }
  | {
      kind: "children"
      id: string
      activities: CodevalancheAgentStudioProjection["childActivities"]
      /** 11 Oct 2026: the run the agents belong to, where their sizes and transcripts are read from. */
      runId?: string | null
    }
  | {
      kind: "plan"
      id: string
      /** Compact header: "Working · 7s" / "Done in 1m 12s" / "Failed: <reason>". */
      headline: string
      commandMayStillRun?: boolean
      tone: CodevalancheResponseTimelineTone
      running: boolean
      canCancel: boolean
      cancelRequested: boolean
      /** 4.2: `mark` says what the person's message, once read, changed about the step. */
      steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done"; mark?: "new" | "changed" | null }>
      currentStepId: string | null
      /** 4.3: the list before the person's message, one click away, when ticked steps left it. */
      previousPlan?: { line: string; steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done" }> } | null
      /** One line of "what is happening right now"; null when nothing is attributable. */
      activityLine: string | null
      /** Item 3: the same, in the plain words the running status line uses. */
      lineActivity?: string | null
      /** The run's age alone ("7s"), drawn after the line's playful word while it only works. */
      durationLabel?: string | null
      /** Plan in chat 2.1: "Plan · 2 of 5" above the ticks; null without steps. */
      planHeader?: string | null
    }
  | {
      kind: "provider-question"
      id: string
      question: NonNullable<CodevalancheAgentStudioProjection["pendingUserQuestion"]>
    }
  | {
      kind: "revision"
      id: string
      notice: CodevalancheStudioWorkspaceRevisionNotice
    }

export function buildCodevalancheResponseTimelineParts(input: {
  projection: CodevalancheAgentStudioProjection | null
  runHistory: CodevalancheAgentStudioRunHistoryItem[]
  isRunningAgent: boolean
  runningMode: CodevalancheWorkspaceAgentRequestMode
  runningStatusLabel: string
  runningElapsedMs: number
  showLiveStatus: boolean
  runningReviewCompare: CodevalancheWorkspaceRunningReview | null
  workspaceRevisionNotice: CodevalancheStudioWorkspaceRevisionNotice | null
  backgroundWorkRow?: CodevalancheStudioBackgroundWorkRow | null
  /** Built-in browser questions this conversation's run is waiting on; see `selectCodevalancheBrowserConsentsForConversation`. */
  browserConsents?: readonly CodevalancheDesktopBrowserConsentRequest[] | null
  /**
   * Plan in chat 4.1: a message the person sent is delivered to this run's
   * engine and not read yet (its receipt says "steering"). Read only: the
   * queue decides nothing from it.
   */
  unreadMidRunMessage?: boolean
}): CodevalancheResponseTimelinePart[] {
  // P09: every row below draws the engine's verdict (`readCodevalancheAgentStudioDisplayStatus`), never a status the projection kept after it.
  const projection = presentCodevalancheEngineVerdict(input.projection)
  const nativeFinished = projection?.nativeRunStatus === "finished" // Rust may finish while retaining the last tool.
  const liveProjection = nativeFinished ? null : projection
  const parts: CodevalancheResponseTimelinePart[] = []
  const folder = resolveCodevalancheResponseTimelineRunFolder(projection, input.isRunningAgent)
  if (folder) parts.push({ kind: "folder", ...folder })
  if (projection?.status === "interrupted" && projection.recovery) {
    parts.push({
      kind: "recovery",
      id: `recovery:${projection.runId || "current"}:${projection.recovery.uncertainToolCallId}`,
      lastConfirmedToolCallId: projection.recovery.lastConfirmedToolCallId,
      uncertainToolCallId: projection.recovery.uncertainToolCallId,
      verification: projection.recovery.verification,
      // A projection that does not say what the run can carry offers only Stop.
      choices: projection.recoveryChoices ?? ["stop"],
      checkLines: describeCodevalancheRecoveryCheck(projection.recovery.finding),
    })
  }
  const approval = buildApprovalPart(projection?.pendingApproval ?? null, projection?.pendingRemoteApproval ?? null)
  if (approval) {
    parts.push(approval)
  }
  for (const request of input.browserConsents ?? []) {
    parts.push({ kind: "browser-consent", id: `browser-consent:${request.id}`, request })
  }

  const changes = buildChangesPart(projection)
  if (changes) {
    parts.push(changes)
  } else {
    const review = buildRunningReviewPart(input.runningReviewCompare, input.runningElapsedMs)
    if (review) {
      parts.push(review)
    }
  }

  if (projection?.pendingUserQuestion?.status === "waiting") {
    parts.push({
      kind: "provider-question",
      id: `provider-question:${projection.pendingUserQuestion.requestId}`,
      question: projection.pendingUserQuestion,
    })
  }

  if (input.workspaceRevisionNotice) {
    parts.push({
      kind: "revision",
      id: `revision:${input.workspaceRevisionNotice.currentRevision}`,
      notice: input.workspaceRevisionNotice,
    })
  }

  if (projection?.childActivities.length) {
    parts.push({
      kind: "children",
      id: `children:${projection.runId || "current"}`,
      activities: projection.childActivities,
      runId: projection.runId || null,
    })
  }

  // A published plan outlives "running": once the run finishes, `status`
  // moves to "finished" — outside `shouldShowProjectionLiveStatus`'s list on
  // purpose, because the plain live pill has nothing left to say there. The
  // plan block is different: it collapses to a one-line "Done in <duration>"
  // summary instead of disappearing, so whether to show it is decided from
  // the plan's own presence FIRST, and only falls back to the old running/
  // terminal-status gate when no harness ever published one.
  const planPart = buildPlanPart({
    projection,
    runningElapsedMs: input.runningElapsedMs,
    runningStatusLabel: input.runningStatusLabel,
  })
  // THE PLAN OUTLIVES THE STREAM. `showLiveStatus` is false while a streamed
  // assistant entry already carries text, because the plain live pill would
  // then only repeat the entry's own "Receiving response". A plan is not a
  // repetition: it is the only place that says which step the agent is on and
  // what it is doing right now. The owner watched a Fable turn work for 16
  // minutes and 2857 events on 2026-09-04 — Bash after Bash — and saw nothing
  // but streamed prose and a pulsing dot, because the block that would have
  // shown the work stood down the moment the first token arrived.
  const shouldShowLive =
    parts.every((part) => ["children", "folder"].includes(part.kind)) &&
    (
      planPart !== null
      || (input.showLiveStatus && (input.isRunningAgent || shouldShowProjectionLiveStatus(liveProjection)))
    )

  // Owner, 9 Oct 2026 ("exactly like Claude"): the live line is the LAST line
  // under the transcript -- after the subagents, after the running turn's
  // steps (the timeline puts them right above these status lines) and after
  // the line that names what holds the turn, which sits directly above it as
  // its "why". Both used to come FIRST, above the subagents.
  if (input.backgroundWorkRow) {
    parts.push({
      kind: "background_work",
      id: `background_work:${projection?.runId || "current"}:${input.backgroundWorkRow.state}`,
      row: input.backgroundWorkRow,
    })
  }
  if (shouldShowLive) {
    const status = planPart ?? buildLivePart({
      projection: liveProjection,
      isRunningAgent: input.isRunningAgent,
      runningStatusLabel: input.runningStatusLabel,
      runningElapsedMs: input.runningElapsedMs,
    })
    const shown = input.backgroundWorkRow ? withoutRepeatedActivity(status) : status
    parts.push(input.unreadMidRunMessage ? withUnreadMessage(shown) : shown)
  } else if (input.unreadMidRunMessage && parts.some((part) => part.kind === "approval")) {
    // 4.1: the agent waits for the person's answer and has their message to
    // read after it. The message answers nothing: the approval card stays.
    parts.push({
      kind: "live",
      id: `unread-message:${projection?.runId || "current"}`,
      label: studioT("studio.planInChat.waitingWithMessage"),
      detail: null,
      durationLabel: null,
      tone: "waiting",
      canCancel: false,
      cancelRequested: false,
      headline: null,
      activity: null,
    })
  }

  // Lot E — E4 (Q103): a run that has ended says how long IT took -- its start
  // to its end, as the run history measures it -- not the conversation's local
  // clock, which the end of the run reset to 0 ("Canceled 0s" for a run of 1 min
  // 8 s on the installed 0.2.7823). Before the history knows the run's end, the
  // row names no duration rather than a wrong one.
  const endedRunId = projection?.runId
  if (endedRunId && !input.isRunningAgent && (projection?.status === "cancelled" || projection?.status === "failed")) {
    const durationMs = input.runHistory.find((run) => run.runId === endedRunId)?.durationMs
    for (const part of parts) {
      if (part.kind !== "live") continue
      part.durationLabel = typeof durationMs === "number" && Number.isFinite(durationMs) ? formatTimelineDuration(durationMs) : null
    }
  }

  return parts
}

/** The projection with the status the screen draws: the engine's lifecycle, the Studio's words for a run at work. */
function presentCodevalancheEngineVerdict(projection: CodevalancheAgentStudioProjection | null): CodevalancheAgentStudioProjection | null {
  const status = readCodevalancheAgentStudioDisplayStatus(projection)
  return projection && status && status !== projection.status ? { ...projection, status } : projection
}

/**
 * 9 Oct 2026: while the background-work line is on screen, IT says what the
 * turn is doing (the command holding it, or the work it waits on), so the live
 * line under it reads only "Working · 5m 39s". It used to print the holding
 * sentence a second time: the stream's label falls back to it, because
 * `decorateDesktopProtocolRunningStatusLabel` replaces the label with it for the
 * screen reader's announcer (which keeps it); a published plan's activity named
 * the same command again in other words.
 */
function withoutRepeatedActivity(
  part: Extract<CodevalancheResponseTimelinePart, { kind: "live" | "plan" }>,
): Extract<CodevalancheResponseTimelinePart, { kind: "live" | "plan" }> {
  if (part.kind === "live") return { ...part, activity: null }
  return part.running ? { ...part, lineActivity: null, activityLine: null } : part
}

/**
 * Plan in chat 4.1 (Maintainer, 7 Dec 2026): while the person's message waits to
 * be read, the working line says what the agent finishes first and that it
 * reads the message next -- "Working · 12m · Building the app, then reads
 * your message". Without a named activity the line's own word is "Thinking".
 */
function withUnreadMessage(
  part: Extract<CodevalancheResponseTimelinePart, { kind: "live" | "plan" }>,
): Extract<CodevalancheResponseTimelinePart, { kind: "live" | "plan" }> {
  const then = (activity: string | null | undefined) =>
    studioT("studio.planInChat.thenReadsYourMessage", { activity: activity || studioT("studio.planInChat.activity.thinking") })
  if (part.kind === "live") return part.headline ? { ...part, activity: then(part.activity) } : part
  return part.running && !part.cancelRequested ? { ...part, lineActivity: then(part.lineActivity) } : part
}

const AGENT_PLAN_STEP_STATES = new Set(["pending", "in_progress", "done"])

/**
 * The live-plan replacement for the plain "live" pill: while a harness has
 * published `codevalanche.agent_plan.v1`, this becomes the compact header of
 * the plan block instead of a bare "Working" pill with nothing under it.
 * Returns null when neither harness has published anything yet, so the
 * caller falls back to the old plain live row (which itself never renders a
 * bare "Working" — the RunPlanHud pill, not this row, was the "chior" one).
 */
function shouldShowProjectionLiveStatus(projection: CodevalancheAgentStudioProjection | null) {
  if (!projection?.runId) return false
  const status = projection.status
  return canCancelRun(projection) || status === "cancel_requested" || status === "failed" || status === "cancelled"
}

function canCancelRun(projection: CodevalancheAgentStudioProjection | null) {
  if (!projection?.runId) return false
  const status = projection.status
  return status === "running" || status === "running_external_agent" || status === "waiting_remote_approval" || status === "interrupted"
}

function buildLivePart(input: {
  projection: CodevalancheAgentStudioProjection | null
  isRunningAgent: boolean
  runningStatusLabel: string
  runningElapsedMs: number
}): Extract<CodevalancheResponseTimelinePart, { kind: "live" }> {
  const status = input.projection?.status ?? null
  const cancelRequested = status === "cancel_requested"
  const working = !status || status === "running" || status === "running_external_agent"
  // Compared and de-duplicated as the stored English token; the reader's words come last.
  const label = !working
    ? formatProjectionLiveLabel(status)
    : formatRunningLabel(input.runningStatusLabel)
  const detail = formatRunningDetail(input.runningStatusLabel, label)
  const durationLabel = formatTimelineDuration(input.runningElapsedMs)
  return {
    kind: "live",
    id: input.projection?.runId ? `live:${input.projection.runId}` : "live:current",
    label: localizeCodevalancheLiveStatusLabel(label),
    detail: detail === null ? null : localizeCodevalancheLiveStatusLabel(detail),
    durationLabel,
    tone: status === "failed" ? "danger" : status === "waiting_remote_approval" || status === "interrupted" ? "waiting" : "running",
    canCancel: canCancelRun(input.projection),
    cancelRequested,
    headline: working ? studioT("studio.core.agentPlanHeaderWorking", { duration: durationLabel }) : null,
    activity: working
      ? describeCodevalancheLiveActivity({
        planActivity: input.projection?.agentPlan?.activity ?? null,
        planSteps: input.projection?.agentPlan?.steps ?? null,
        runningStatusLabel: input.runningStatusLabel,
      }) ?? describeHandoff(input.projection?.handoff)
      : null,
  }
}

/** Tipar 3: before the agent's first own output, which step the message has reached. */
function describeHandoff(handoff: CodevalancheAgentStudioProjection["handoff"]): string | null {
  if (handoff === "received") return studioT("studio.liveStatus.handoff.received")
  return handoff === "handed" ? studioT("studio.liveStatus.handoff.handed") : null
}

/** Status labels that say only that the run is working: the line already says so. */
const GENERIC_RUNNING_STATUS_LABELS: ReadonlySet<string> = new Set(["Working", "Running desktop agent"])

/**
 * Plan in chat 2.1 (Maintainer, 7 Dec 2026, variant A; before it, item 3 of 7 Oct
 * 2026): what the run is doing, in the words the one live status line ends
 * with. The plan's current step first ("Wire the RO rules to the screens"),
 * else a short description of the harness's structured activity ("Running the
 * tests", "Editing HomeScreen.tsx", "Searching the project") -- never the raw
 * command -- then the stream's own marker ("Receiving response"). Null when
 * nothing more specific than "working" is known.
 */
function describeCodevalancheLiveActivity(input: {
  planActivity: NonNullable<CodevalancheAgentStudioProjection["agentPlan"]>["activity"] | null
  planSteps?: NonNullable<CodevalancheAgentStudioProjection["agentPlan"]>["steps"] | null
  runningStatusLabel: string
}): string | null {
  const current = input.planSteps?.find((step) => step.state === "in_progress")?.title.replace(/\s+/gu, " ").trim()
  if (current) return current
  const described = describeCodevalancheActivityPlainly(input.planActivity)
  if (described !== undefined) return described
  const label = input.runningStatusLabel.replace(/\s+/gu, " ").trim().replace(/\.+$/u, "")
  if (!label || GENERIC_RUNNING_STATUS_LABELS.has(label)) return null
  // The stream's own English markers ("Receiving response", "Starting desktop
  // agent", ...), in the reader's language.
  return localizeCodevalancheLiveStatusLabel(label)
}

const TEST_COMMAND = /(?:^|[\s/;&|(])(?:test|tests|vitest|jest|pytest|mocha|playwright\s+test|cargo\s+(?:nextest|test)|go\s+test|dotnet\s+test|npm\s+(?:t|test)|node\s+--test)(?:$|[\s:;&|)])/iu
const BUILD_COMMAND = /(?:^|[\s/;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|tsc|make|msbuild|(?:dotnet|cargo|go)\s+build|cargo\s+check|gradlew?\s+(?:build|assemble\w*)|webpack|next\s+build|vite\s+build)(?:$|[\s:;&|)])/iu

/** A path's last name: "app/screens/HomeScreen.tsx" reads "HomeScreen.tsx". */
function baseName(target: string): string {
  return target.split(/[\\/]/u).filter(Boolean).pop() ?? target
}

/**
 * The activity in a few plain words; `undefined` when the activity says
 * nothing (the caller falls back to the stream's marker), null for a kind the
 * line deliberately leaves to its playful word.
 */
function describeCodevalancheActivityPlainly(
  activity: NonNullable<CodevalancheAgentStudioProjection["agentPlan"]>["activity"] | null,
): string | null | undefined {
  if (!activity) return undefined
  const target = activity.target?.replace(/\s+/gu, " ").trim() || ""
  switch (activity.kind) {
    case "run": {
      const command = target ? describeCodevalancheShellCommand(target) || target : ""
      if (TEST_COMMAND.test(command) || TEST_COMMAND.test(target)) return studioT("studio.planInChat.activity.runTests")
      if (BUILD_COMMAND.test(command) || BUILD_COMMAND.test(target)) return studioT("studio.planInChat.activity.build")
      return studioT("studio.planInChat.activity.runCommand")
    }
    case "edit": return target ? studioT("studio.planInChat.activity.editFile", { name: baseName(target) }) : undefined
    case "write": return target ? studioT("studio.planInChat.activity.writeFile", { name: baseName(target) }) : undefined
    case "read": return studioT("studio.planInChat.activity.readFiles")
    case "search": return studioT("studio.planInChat.activity.search")
    case "fetch":
    case "web_search": return studioT("studio.planInChat.activity.web")
    case "thinking": return studioT("studio.planInChat.activity.thinking")
    case "tool": {
      const toolName = activity.toolName?.trim() || ""
      if (!toolName) return undefined
      if (CODEVALANCHE_BROWSER_TOOL_NAME.test(toolName)) return studioT("studio.core.agentPlanActivityBrowser")
      return studioT("studio.core.agentPlanActivityTool", { tool: humanizeCodevalancheToolName(toolName) })
    }
    default: {
      const formatted = formatCodevalancheAgentPlanActivity(activity)
      return formatted ? formatted.replace(/\s+/gu, " ").trim() : undefined
    }
  }
}
function buildPlanPart(input: {
  projection: CodevalancheAgentStudioProjection | null
  runningElapsedMs: number
  runningStatusLabel?: string
}): Extract<CodevalancheResponseTimelinePart, { kind: "plan" }> | null {
  const projection = input.projection, plan = projection?.agentPlan
  // Plan in chat 2.3 (Maintainer, 7 Dec 2026): a turn that ended well folds under its own line ("Worked for 29s · 6 of 6 steps"), which carries the plan: no second "Done in 0s" box.
  if (!projection || !plan || projection.status === "finished" || (plan.steps.length === 0 && !plan.activity)) return null
  const status = projection.status
  const running = status === "running" || status === "running_external_agent" || status === "cancel_requested"
  const durationLabel = formatTimelineDuration(input.runningElapsedMs)
  const cancelRequested = status === "cancel_requested"
  const tone: CodevalancheResponseTimelineTone = status === "failed"
    ? "danger"
    : status === "cancelled" || status === "cancel_requested"
      ? "waiting"
      : running
        ? "running"
        : "success"
  const failedReason = describeCodevalancheStudioRunFailureDetail(projection.failedReason, projection.failedDetail) ?? (projection.failedReason?.trim() || "")
  const pendingCommand = codexCommandMayStillRun(projection) ? plan.activity : null
  const target = pendingCommand?.target?.trim()
  const headline = cancelRequested
    ? studioT("studio.core.agentPlanActivityStopping")
    : running
      ? studioT("studio.core.agentPlanHeaderWorking", { duration: durationLabel })
      : status === "failed"
        ? failedReason
          ? studioT("studio.core.agentPlanHeaderFailedWithReason", { reason: failedReason })
          : studioT("studio.core.agentPlanHeaderFailed")
        : status === "cancelled"
          ? studioT(pendingCommand ? "studio.planInChat.commandMayStillRun" : "studio.core.agentPlanHeaderCanceled")
          : studioT("studio.core.agentPlanHeaderDone", { duration: durationLabel })
  return {
    kind: "plan",
    id: projection.runId ? `plan:${projection.runId}` : "plan:current",
    headline,
    ...(pendingCommand ? { commandMayStillRun: true } : {}),
    tone,
    running,
    canCancel: canCancelRun(projection),
    cancelRequested,
    steps: plan.steps
      .filter((step) => AGENT_PLAN_STEP_STATES.has(step.state))
      .map((step) => ({ id: step.id, title: step.title, state: step.state })),
    currentStepId: plan.currentStepId,
    activityLine: pendingCommand ? (target ? describeCodevalancheShellCommand(target) || target : null) : formatCodevalancheAgentPlanActivity(plan.activity),
    lineActivity: running ? describeCodevalancheLiveActivity({ planActivity: plan.activity, planSteps: plan.steps, runningStatusLabel: input.runningStatusLabel ?? "" }) : null,
    durationLabel,
    planHeader: describeCodevalanchePlanProgress(plan.steps),
  }
}

const CODEVALANCHE_BROWSER_TOOL_NAME = /(?:^|__)(?:browser|preview)_/u

/** Plan in chat 2.1: "Plan · 2 of 5" -- the ticks done of the steps listed; null without steps. */
export function describeCodevalanchePlanProgress(steps: ReadonlyArray<{ state: string }>): string | null {
  const listed = steps.filter((step) => AGENT_PLAN_STEP_STATES.has(step.state))
  if (listed.length === 0) return null
  return studioT("studio.planInChat.planHeader", { done: listed.filter((step) => step.state === "done").length, total: listed.length })
}

/** Past this many steps a plan shows only its current step and the next two (2.12). */
const LONG_PLAN_STEPS = 7

/**
 * Plan in chat 2.12 (Maintainer, 7 Dec 2026, variant A): a plan longer than 7
 * steps shows the current step and the next two; the steps before them fold
 * into "Done: 4" and the rest into "Remaining: 3", one click away.
 */
export function collapseCodevalanchePlanSteps<Step extends { id: string; state: string }>(steps: readonly Step[], currentStepId: string | null): {
  shown: Step[]
  doneLabel: string | null
  restLabel: string | null
} {
  if (steps.length <= LONG_PLAN_STEPS) return { shown: [...steps], doneLabel: null, restLabel: null }
  const current = steps.findIndex((step) => step.id === currentStepId)
  const firstOpen = steps.findIndex((step) => step.state !== "done")
  const start = current >= 0 ? current : firstOpen >= 0 ? firstOpen : Math.max(0, steps.length - 3)
  const end = Math.min(steps.length, start + 3)
  return {
    shown: steps.slice(start, end),
    doneLabel: start > 0 ? studioT("studio.planInChat.planDoneCollapsed", { count: start }) : null,
    restLabel: end < steps.length ? studioT("studio.planInChat.planRestCollapsed", { count: steps.length - end }) : null,
  }
}

/**
 * A tool's name as a person reads it: the `mcp__<server>__` prefix dropped and
 * the underscores spaced ("mcp__figma__get_design_context" is "get design
 * context"). A plain name ("Read", "WebFetch") is left as it is.
 */
function humanizeCodevalancheToolName(toolName: string): string {
  const bare = toolName.trim().replace(/^mcp__.+?__/u, "")
  return /_/u.test(bare) ? bare.replace(/_+/gu, " ").trim() : bare
}

/**
 * Turns the wire structured activity ({kind, target, toolName}) into the
 * one line of what is happening right now, THROUGH studioT so every locale
 * sees words instead of English shipped from the server. target/toolName
 * are interpolated as raw placeholder VALUES, never translated themselves --
 * a file path or a shell command reads the same in every language.
 */
export function formatCodevalancheAgentPlanActivity(
  activity: CodevalancheAgentStudioProjection["agentPlan"] extends infer T
    ? T extends { activity: infer A } ? A : never
    : never,
): string | null {
  if (!activity) return null
  const target = activity.target?.trim() || ""
  const toolName = activity.toolName?.trim() || ""
  switch (activity.kind) {
    case "read": return target ? studioT("studio.core.agentPlanActivityReading", { target }) : null
    case "edit": return target ? studioT("studio.core.agentPlanActivityEditing", { target }) : null
    case "write": return target ? studioT("studio.core.agentPlanActivityWriting", { target }) : null
    // Q2: every harness's command reads as the command, not its shell wrapper.
    case "run": return target ? studioT("studio.core.agentPlanActivityRunning", { target: describeCodevalancheShellCommand(target) || target }) : null
    case "search": return target ? studioT("studio.core.agentPlanActivitySearching", { target }) : null
    case "fetch": return target ? studioT("studio.core.agentPlanActivityFetching", { target }) : null
    case "web_search": return target ? studioT("studio.core.agentPlanActivityWebSearch", { target }) : null
    case "check": return studioT("studio.core.agentPlanActivityChecking")
    case "stop": return studioT("studio.core.agentPlanActivityStopping")
    case "thinking": return studioT("studio.core.agentPlanActivityThinking")
    // #141: the harness compacting its own context, which takes a minute or more.
    case "compact": return studioT("studio.core.agentPlanActivityCompacting")
    case "tool": {
      // A tool reads as what it does, never as its wire name
      // ("mcp__codevalanche_permission__browser_open", owner, 30 Oct 2026).
      if (!toolName) return null
      if (CODEVALANCHE_BROWSER_TOOL_NAME.test(toolName)) return studioT("studio.core.agentPlanActivityBrowser")
      const tool = humanizeCodevalancheToolName(toolName)
      return target
        ? studioT("studio.core.agentPlanActivityToolWithTarget", { tool, target })
        : studioT("studio.core.agentPlanActivityTool", { tool })
    }
    default: return null
  }
}
/**
 * H112: what Verify found, as the lines the interrupted-run row shows. The
 * step is worded by the same activity formatter the live row uses, so a
 * command reads "Running node -e …" here exactly as it did while it ran.
 */
function describeCodevalancheRecoveryCheck(
  finding: NonNullable<CodevalancheAgentStudioProjection["recovery"]>["finding"],
): string[] {
  if (!finding) return []
  if (!finding.stepTrail) return [studioT("studio.recovery.checkNoRecord")]
  if (!finding.lastStepKind) return [studioT("studio.recovery.checkNoStep")]
  const step = formatCodevalancheAgentPlanActivity({
    kind: finding.lastStepKind as NonNullable<NonNullable<CodevalancheAgentStudioProjection["agentPlan"]>["activity"]>["kind"],
    ...(finding.lastStepTarget ? { target: finding.lastStepTarget } : {}),
    ...(finding.lastStepToolName ? { toolName: finding.lastStepToolName } : {}),
  })
  return [
    studioT(finding.lastStepFinished ? "studio.recovery.checkFinished" : "studio.recovery.checkNotFinished"),
    ...(step ? [studioT("studio.recovery.checkLastStep", { step })] : []),
  ]
}

/**
 * Whether this conversation has a run that could be waiting on the built-in
 * browser right now. Only then is the shared consent list watched from here:
 * a finished or idle conversation cannot be the one that asked. By status, the
 * run can still act (`mayStillAct` in `lib/agent/codevalancheAgentRunStatusTable.ts`):
 * working or held at a gate, and not on its way out after a Stop.
 */
export function isCodevalancheConversationRunLive(input: {
  isRunningAgent: boolean
  projection: CodevalancheAgentStudioProjection | null
}): boolean {
  if (input.isRunningAgent) return true
  const projection = input.projection
  return Boolean(projection?.runId) && hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(projection), "mayStillAct")
}

/** A desktop run id (`run_7`, `run_7_<uuid>`), as the embedded browser's consent keys its requests. */
const DESKTOP_RUN_ID_PATTERN = /^run_\d+(?:_|$)/u

/**
 * Which pending built-in browser questions belong in THIS conversation.
 *
 * Only a live run can be waiting on one. The embedded browser keys a question
 * by the desktop run that asked, so a key naming a DIFFERENT desktop run is
 * another conversation's question and stays there. The preview browser keys by
 * its own turn or session id, which the conversation cannot match, so such a
 * question (like one with no key) is shown in the live conversation of the
 * project that asked; answering it is still exact, the row names the site.
 */
export function selectCodevalancheBrowserConsentsForConversation(input: {
  requests: readonly CodevalancheDesktopBrowserConsentRequest[]
  runLive: boolean
  runId: string | null
}): CodevalancheDesktopBrowserConsentRequest[] {
  if (!input.runLive) return []
  return input.requests.filter((request) => {
    const runKey = request.runKey?.trim() || ""
    if (!runKey || !input.runId || runKey === input.runId) return true
    return !DESKTOP_RUN_ID_PATTERN.test(runKey)
  })
}

/** The chat's approval card data; the left bar's DECISIONS draws the same card from it (SPEC-DECISIONS §3). */
export function buildApprovalPart(
  pendingApproval: CodevalancheAgentStudioPendingApproval | null,
  pendingRemoteApproval: CodevalancheAgentStudioRemoteApproval | null,
): Extract<CodevalancheResponseTimelinePart, { kind: "approval" }> | null {
  if (!pendingApproval && !pendingRemoteApproval) return null
  return {
    kind: "approval",
    id: `approval:${pendingApproval?.approvalId || pendingRemoteApproval?.approvalId || "remote"}`,
    approvalId: pendingApproval?.approvalId || pendingRemoteApproval?.approvalId || "",
    scope: pendingApproval?.scope || pendingRemoteApproval?.scope || "remote.execute",
    scopeLabel: formatApprovalScope(
      pendingApproval?.scope || pendingRemoteApproval?.scope || "remote.execute",
      pendingApproval,
    ),
    riskLabel: pendingApproval?.previewStart ? studioT("studio.runCard.approval.riskHigh") : formatApprovalRisk(pendingApproval?.scope || pendingRemoteApproval?.scope || "remote.execute"),
    commandPreview: pendingApproval?.previewStart || !pendingApproval?.commandPreview ? null : readCodevalancheApprovalPreviewText(pendingApproval.commandPreview), // a preview start's "command" is our tool's name
    detail: pendingApproval?.previewStart ? studioT("studio.runCard.approval.previewStartDetail") : null,
    cwd: pendingApproval?.cwd || null,
    remoteOnly: !pendingApproval && Boolean(pendingRemoteApproval),
    vercel: pendingApproval?.vercel ?? null,
    computerUse: pendingApproval?.computerUse ?? null,
    allowAlways: pendingApproval?.allowAlways ?? null,
    denyReason: pendingApproval?.denyReason === true,
    maskedText: pendingApproval?.maskedText === true,
  }
}

function buildChangesPart(
  projection: CodevalancheAgentStudioProjection | null,
): Extract<CodevalancheResponseTimelinePart, { kind: "changes" }> | null {
  if (!projection) return null
  // Live defect 3: a run that deleted or emptied files owes this card even
  // when no diff names them -- an untracked file the run removed is in none.
  const fileSafety = projection.runFileSafety ?? []
  if (!projection.externalDiff && !projection?.externalDiffDecision && projection?.workspaceMutationAudit?.status !== "captured" && fileSafety.length === 0) return null
  const externalDiff = projection.externalDiff
  const decision = projection.externalDiffDecision
  const workspaceMutationAudit = projection.workspaceMutationAudit?.status === "captured"
    ? projection.workspaceMutationAudit
    : null
  const nativeObservation = workspaceMutationAudit?.format === "codevalanche.native_workspace_observation.v1"
  const modeNeutralObservation = nativeObservation || workspaceMutationAudit?.format === "codevalanche.direct_workspace.mutation_audit.v1"
  const changedPaths = nativeObservation
    ? workspaceMutationAudit.changedPaths
    : externalDiff?.changedPaths?.length
    ? externalDiff.changedPaths
    : decision?.changedPaths?.length
      ? decision.changedPaths
      : workspaceMutationAudit?.changedPaths || []
  // No file, no card. An artifact can exist with nothing in it -- a turn that
  // answered a question and touched no file -- and "Proposed changes · 0
  // files · Verify first" under every such answer is what D3 looked like.
  if (changedPaths.length === 0 && fileSafety.length === 0) return null
  // Only the guard's finding -- no diff, no decision, no audit: an observation, never a proposal.
  const observedOnly = nativeObservation || (!externalDiff && !decision && !workspaceMutationAudit)
  const diffPreview = externalDiff?.unifiedDiffPreview?.trim()
    || workspaceMutationAudit?.unifiedDiffPreview?.trim()
    || null
  return {
    kind: "changes",
    id: `changes:${externalDiff?.artifactId || decision?.artifactId || projection.runId || "current"}`,
    runId: projection.runId || null,
    artifactId: externalDiff?.artifactId || decision?.artifactId || workspaceMutationAudit?.artifactId || null,
    title: observedOnly
      ? studioT("studio.changes.observed")
      : decision?.applied
      ? studioT("studio.changes.applied")
      : decision
        ? studioT("studio.changes.reviewed")
        : workspaceMutationAudit
          ? studioT("studio.changes.observed")
          : studioT("studio.changes.proposed"),
    statusLabel: observedOnly ? null : formatChangesStatusLabel(projection, externalDiff, decision),
    changedPaths,
    addedLineCount: externalDiff?.addedLineCount ?? workspaceMutationAudit?.addedLineCount ?? 0,
    deletedLineCount: externalDiff?.deletedLineCount ?? workspaceMutationAudit?.deletedLineCount ?? 0,
    verified: Boolean(externalDiff && projection.externalDiffVerified),
    previewTruncated: Boolean(externalDiff?.previewTruncated || workspaceMutationAudit?.previewTruncated),
    truncationNotice: workspaceMutationAudit?.previewTruncated
      ? studioT("studio.timeline.truncated.revert")
      : externalDiff?.previewTruncated
        ? studioT("studio.timeline.truncated.review")
        : null,
    diffPreview,
    diffHunks: projectVisibleUnifiedDiffHunks(diffPreview),
    proofClaims: (projection.proofCard?.claims || []).slice(0, 6).map((claim) => ({
      id: claim.id,
      label: claim.claim,
      status: claim.status,
      note: claim.note,
      waived: Boolean(claim.waiver),
    })),
    canReview: !nativeObservation && Boolean(externalDiff && !decision),
    applied: !nativeObservation && Boolean(decision?.applied || workspaceMutationAudit),
    hasDecision: Boolean(decision),
    decisionResult: decision?.result || null,
    // The direct-workspace identity keeps mode-neutral copy: its peers are
    // any concurrent runs, not necessarily Full ones. The native-Full strings
    // stay byte-identical (pinned in codevalanche-response-timeline-model tests).
    overlapNotice: workspaceMutationAudit?.overlap?.concurrent === true
      ? modeNeutralObservation
        ? studioT("studio.timeline.overlap.observed")
        : studioT("studio.timeline.overlap.observedFull")
      : workspaceMutationAudit?.overlap?.concurrent === "possible"
        ? modeNeutralObservation
          ? studioT("studio.timeline.overlap.possible")
          : studioT("studio.timeline.overlap.possibleFull")
        : null,
    ...(fileSafety.length > 0 ? { fileSafety: [...fileSafety] } : {}),
  }
}

function projectVisibleUnifiedDiffHunks(
  unifiedDiff: string | null,
): Extract<CodevalancheResponseTimelinePart, { kind: "changes" }>["diffHunks"] {
  if (!unifiedDiff) return []
  const result: Extract<CodevalancheResponseTimelinePart, { kind: "changes" }>["diffHunks"] = []
  let path = ""
  let oldPath = ""
  let header = ""
  let lines: Array<{ type: "context" | "add" | "remove"; value: string }> = []
  let occurrence = 0
  let hunk: { oldRemaining: number; newRemaining: number } | null = null

  function flush() {
    if (!path || lines.every((line) => line.type === "context")) {
      header = ""
      lines = []
      return
    }
    const visibleHeader = header || "@@"
    result.push({
      id: `${path}:${visibleHeader}:${occurrence}`,
      path,
      header: visibleHeader,
      lines,
    })
    occurrence += 1
    header = ""
    lines = []
  }

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (hunk) {
      let consumed = true
      if (line.startsWith("\\")) {
        // The no-newline annotation belongs to the prior body line.
      } else if (line === "" || line.startsWith(" ")) {
        lines.push({ type: "context", value: line === "" ? "" : line.slice(1) })
        hunk.oldRemaining -= 1
        hunk.newRemaining -= 1
      } else if (line.startsWith("-")) {
        lines.push({ type: "remove", value: line.slice(1) })
        hunk.oldRemaining -= 1
      } else if (line.startsWith("+")) {
        lines.push({ type: "add", value: line.slice(1) })
        hunk.newRemaining -= 1
      } else {
        consumed = false
        hunk = null
      }
      if (consumed) {
        if (hunk && hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk = null
        continue
      }
    }
    if (line.startsWith("diff --git ")) {
      flush()
      occurrence = 0
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
      if (match) {
        oldPath = normalizeUnifiedDiffPath(match[1] || "")
        path = normalizeUnifiedDiffPath(match[2] || "") || oldPath
      }
      continue
    }
    if (line.startsWith("--- ")) {
      oldPath = normalizeUnifiedDiffPath(line.slice(4))
      continue
    }
    if (line.startsWith("+++ ")) {
      const nextPath = normalizeUnifiedDiffPath(line.slice(4))
      path = nextPath === "/dev/null" ? oldPath : nextPath
      continue
    }
    const parsedHunk = parseVisibleUnifiedDiffHunkCounts(line)
    if (parsedHunk) {
      flush()
      header = line
      hunk = parsedHunk.oldRemaining <= 0 && parsedHunk.newRemaining <= 0
        ? null
        : parsedHunk
      continue
    }
    if (!path || line === "\\ No newline at end of file") continue
  }
  flush()
  return result
}

function parseVisibleUnifiedDiffHunkCounts(
  line: string,
): { oldRemaining: number; newRemaining: number } | null {
  const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line)
  if (!match) return null
  return {
    oldRemaining: match[1] === undefined ? 1 : Number(match[1]),
    newRemaining: match[2] === undefined ? 1 : Number(match[2]),
  }
}

function normalizeUnifiedDiffPath(value: string) {
  const trimmed = value.trim().replace(/^"|"$/g, "")
  if (trimmed === "/dev/null") return trimmed
  return trimmed.replace(/^[ab]\//, "")
}

function buildRunningReviewPart(
  compare: CodevalancheWorkspaceRunningReview | null,
  elapsedMs: number,
): Extract<CodevalancheResponseTimelinePart, { kind: "review" }> | null {
  const summary = summarizeCompare(compare)
  if (summary.fileCount <= 0) return null
  return {
    kind: "review",
    id: "review:running",
    fileCount: summary.fileCount,
    addedLineCount: summary.addedLineCount,
    deletedLineCount: summary.deletedLineCount,
    durationLabel: formatTimelineDuration(elapsedMs),
  }
}

// Exported for the run-plan HUD, which shows the same live +added/-deleted counts
// above the composer that the timeline's running review row shows in-thread.
export function summarizeCompare(compare: CodevalancheWorkspaceRunningReview | null) {
  if (!compare) return { fileCount: 0, addedLineCount: 0, deletedLineCount: 0 }
  if ("firstChangedPath" in compare) {
    const { fileCount, addedLineCount, deletedLineCount } = compare
    return { fileCount, addedLineCount, deletedLineCount }
  }
  const totals = { fileCount: compare.summary.changedFileCount || compare.files.length, addedLineCount: 0, deletedLineCount: 0 }
  for (const file of compare.files) {
    const added = file.previewLines.filter((line) => line.type === "add").length
    const deleted = file.previewLines.filter((line) => line.type === "remove").length
    totals.addedLineCount += added || Math.max(0, file.lineDelta)
    totals.deletedLineCount += deleted || Math.max(0, -file.lineDelta)
  }
  return totals
}

/**
 * Exported (under a qualified name) so the run-status announcer speaks the SAME
 * words the live row and the approval row draw. An announcement written
 * separately would drift from the screen the first time either changed.
 */
export { formatApprovalScope as formatCodevalancheApprovalScopeLabel }

/** The live label of a run's status in the reader's language (the row itself keeps the English token for its comparisons). */
export function formatCodevalancheProjectionLiveLabel(status: CodevalancheAgentStudioProjection["status"]) {
  return localizeCodevalancheLiveStatusLabel(formatProjectionLiveLabel(status))
}

function formatProjectionLiveLabel(status: CodevalancheAgentStudioProjection["status"]) {
  if (status === "waiting_remote_approval") return "Waiting for approval"
  if (status === "cancel_requested") return "Canceling"
  if (status === "failed") return "Run failed"
  if (status === "cancelled") return "Canceled"
  if (status === "finished") return "Finished"
  return "Working"
}

function formatRunningLabel(label: string) {
  const normalized = label.trim().replace(/\.+$/, "")
  if (!normalized) return "Working"
  return normalized.length > 52 ? `${normalized.slice(0, 49).trimEnd()}...` : normalized
}

function formatRunningDetail(sourceLabel: string, displayLabel: string) {
  const normalized = sourceLabel.trim().replace(/\.+$/, "")
  if (!normalized || normalized === displayLabel) return null
  if (normalized.toLowerCase() === displayLabel.toLowerCase()) return null
  return normalized.length > 96 ? `${normalized.slice(0, 93).trimEnd()}...` : normalized
}

function formatApprovalScope(
  scope: "fs.write" | "remote.execute" | "terminal.exec" | "plugin.execute",
  approval?: CodevalancheAgentStudioPendingApproval | null,
) {
  // Lot G — G1 (UI-05): the approval card's scope in the reader's language.
  if (approval?.previewStart) return studioT("studio.runCard.approval.scopePreviewStart")
  if (scope === "terminal.exec") return studioT("studio.runCard.approval.scopeTerminal")
  if (scope === "fs.write") return studioT("studio.runCard.approval.scopeFileChanges")
  if (scope === "plugin.execute" && approval?.capabilityId === "mcp.call") {
    return studioT("studio.runCard.approval.scopeMcpTool", {
      server: approval.mcpServerId || studioT("studio.runCard.approval.unknownServer"),
      tool: approval.mcpToolName || studioT("studio.runCard.approval.unknownTool"),
    })
  }
  return studioT("studio.runCard.approval.scopeRemote")
}

function formatApprovalRisk(scope: "fs.write" | "remote.execute" | "terminal.exec" | "plugin.execute") {
  // Lot G — G1 (UI-05): and its risk.
  if (scope === "terminal.exec") return studioT("studio.runCard.approval.riskMedium")
  if (scope === "fs.write") return studioT("studio.runCard.approval.riskWritesFiles")
  if (scope === "plugin.execute") return studioT("studio.runCard.approval.riskCritical")
  return studioT("studio.runCard.approval.riskHigh")
}

function formatChangesStatusLabel(
  projection: CodevalancheAgentStudioProjection,
  externalDiff: CodevalancheAgentStudioExternalDiffPreview | null,
  decision: CodevalancheAgentStudioExternalDiffDecision | null,
) {
  // Lot G — G1 (UI-05b): the changes card's status in the reader's language.
  if (decision?.applied) {
    if (projection.proofCard?.status === "verified") return studioT("studio.controls.changes.statusAppliedVerified")
    if (projection.proofCard?.status === "verified-with-waiver") return studioT("studio.controls.changes.statusAppliedWaiver")
    return projection.changeSet?.approvalKind === "explicit"
      ? studioT("studio.controls.changes.statusAppliedProofIncomplete")
      : studioT("studio.controls.changes.statusAppliedEvidenceMissing")
  }
  if (decision?.result === "rejected") return studioT("studio.controls.changes.statusRejected")
  if (decision?.result === "failed" || decision?.result === "blocked") return studioT("studio.controls.changes.statusNeedsReview")
  if (decision) return studioT("studio.controls.changes.statusReviewed")
  if (!externalDiff) return null
  if (projection.proofCard?.status === "verified") return studioT("studio.controls.changes.statusVerified")
  if (projection.proofCard?.status === "verified-with-waiver") return studioT("studio.controls.changes.statusVerifiedWaiver")
  return studioT("studio.controls.changes.statusVerifyFirst")
}

/**
 * Live defect 3: the changes card's words for the files the run deleted or
 * emptied -- one short summary line per kind, then per file what happened and
 * how to get it back. Paths and the `git restore` command are never
 * translated; every sentence is.
 */
export function describeCodevalancheRunFileSafety(entries: readonly CodevalancheAgentStudioRunFileSafetyEntry[]): {
  summary: string[]
  lines: Array<{ id: string; path: string; text: string; restoreCommand: string | null }>
} {
  const deleted = entries.filter((entry) => entry.kind === "deleted_tracked" || entry.kind === "deleted_untracked").length
  const emptied = entries.length - deleted
  return {
    summary: [
      ...(deleted > 0 ? [studioT("studio.runCard.fileSafety.deleted", { count: deleted })] : []),
      ...(emptied > 0 ? [studioT("studio.runCard.fileSafety.emptied", { count: emptied })] : []),
    ],
    lines: entries.map((entry) => ({
      id: `${entry.kind}:${entry.path}`,
      path: entry.path,
      text: entry.kind === "deleted_tracked"
        ? studioT("studio.runCard.fileSafety.deletedTrackedHint")
        : entry.kind === "deleted_untracked"
          ? studioT("studio.runCard.fileSafety.deletedUntrackedHint")
          : entry.kind === "emptied_restored"
            ? studioT("studio.runCard.fileSafety.emptiedRestoredHint", { bytes: String(entry.restoredBytes) })
            : entry.reason === "never_committed"
              ? studioT("studio.runCard.fileSafety.emptiedNeverCommittedHint")
              : studioT("studio.runCard.fileSafety.emptiedUnsavedHint"),
      restoreCommand: entry.kind === "deleted_tracked" ? `git restore -- ${entry.path}` : null,
    })),
  }
}

export function formatTimelineDuration(durationMs: number) {
  return formatSharedDuration(durationMs)
}

// Lot E — E4 (Q103): a local entry in one of these states is still being written.
const CODEVALANCHE_LIVE_LOCAL_ENTRY_STATUSES: ReadonlySet<string> = new Set([
  "thinking",
  "responding",
  "running_tool",
  "awaiting_approval",
])

/**
 * Whether the transcript already carries the verdict of a run that ended
 * badly, so the live pill under it has nothing left to say.
 *
 * A finished failure has its line in the transcript -- the persisted
 * assistant entry for that run, "The run failed: ...". The live pill under it
 * then only repeats the verdict with a stopped clock ("Run failed 0s"),
 * measured on 0.2.6475 and again on 0.2.6481 (2026-09-04), and stays until the
 * conversation is reopened.
 *
 * The verdict is a SERVER entry (the persisted assistant message, kind
 * "agent", relatedId = the run), never an optimistic local one -- the first
 * version of this check looked only at local entries and the pill stayed,
 * measured on 0.2.6483.
 */
export function hasCodevalancheTerminalVerdictInTranscript(input: {
  projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status" | "nativeRunStatus"> | null | undefined
  entries: ReadonlyArray<{ kind: string; relatedId?: string | null; body?: string | null }>
  // Lot E — E4 (Q103): the conversation's own entries, where a stopped turn is kept until the server's copy is read.
  localEntries?: ReadonlyArray<{ role: string; runId?: string | null; body?: string | null; status?: string | null }> | null
}): boolean {
  const projection = input.projection
  if (!projection?.runId) return false
  const status = readCodevalancheAgentStudioDisplayStatus(projection)
  if (status !== "failed" && status !== "cancelled") return false
  // Lot E — E4 (Q103): a STOPPED run's turn stays on screen from the view's own
  // copy (the words shown, "The run was stopped." under them) until the server's
  // copy is read; the "Canceled 0s" pill under it is what the owner measured on
  // 0.2.7823 instead of the turn. A failed run's verdict stays the server's line.
  if (status === "cancelled" && (input.localEntries ?? []).some((entry) =>
    entry.role === "assistant"
    && entry.runId === projection.runId
    && !CODEVALANCHE_LIVE_LOCAL_ENTRY_STATUSES.has(entry.status ?? "")
    && String(entry.body || "").trim().length > 0
  )) return true
  return input.entries.some((entry) =>
    entry.kind === "agent"
    && entry.relatedId === projection.runId
    && String(entry.body || "").trim().length > 0
  )
}
