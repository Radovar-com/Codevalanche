// Relative on purpose: the "@/" alias is a bundler+tsconfig fact, and the node
// test runner resolves this module directly, where the alias does not exist.
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { describeCodevalancheStudioRunFailureDetail } from "./codevalancheStudioRunFailureDetail.ts"
import { readCodevalancheAgentFailureSentenceKey } from "../../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import type {
  CodevalancheAgentStudioPendingApproval,
  CodevalancheAgentStudioProjection,
} from "@/lib/agent/codevalancheAgentStudioProjection"
import {
  formatCodevalancheApprovalScopeLabel,
  formatCodevalancheProjectionLiveLabel,
} from "./codevalancheResponseTimelineModel.ts"
import { localizeCodevalancheLiveStatusLabel } from "./codevalancheLiveStatusLabels.ts"
import type { CodevalancheScreenReaderLevel } from "./codevalancheStudioScreenReaderPreference.ts"

/** Nobody listens to a longer answer through a live region. */
export const CODEVALANCHE_SPOKEN_ANSWER_MAX_LENGTH = 2_000

/**
 * The agent's Markdown as a reader would say it: no fences, markers, link
 * targets or table pipes; one line. Cut at the limit with an ellipsis.
 */
export function codevalancheSpokenAnswerText(markdown: string): string {
  const text = markdown
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`|]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  const characters = Array.from(text)
  return characters.length > CODEVALANCHE_SPOKEN_ANSWER_MAX_LENGTH
    ? `${characters.slice(0, CODEVALANCHE_SPOKEN_ANSWER_MAX_LENGTH).join("").trimEnd()}…`
    : text
}

/**
 * What a screen reader is told when a run changes state.
 *
 * WHY THIS EXISTS. Every status this product reports about a run — "Working",
 * "Waiting for approval", "Run failed", "Finished" — is drawn as a pill in the
 * transcript and nowhere else. Sighted users see it change; a screen-reader
 * user is told nothing, because no live region covers the run lifecycle. The
 * headline defects of 2026-09-04 were all of the shape "work happened and was
 * not shown"; for a screen-reader user that shape is the DEFAULT, not a bug.
 *
 * WHY A KEY AND NOT JUST A MESSAGE. The pill's own text carries the elapsed
 * time ("Working · 7s", "Done in 1m 12s") and re-renders every second. Handing
 * that straight to `aria-live` makes a screen reader read the clock aloud once
 * per second for the whole run, which is worse than silence. So the message a
 * user hears is paired with a `key` that deliberately EXCLUDES the duration:
 * the announcer speaks only when the key changes, which is exactly when the
 * run's state — not its clock — changed.
 *
 * WHY THE WORDS ARE BORROWED, NOT WRITTEN. The message reuses the same
 * formatters the live row and the approval row render with, so the
 * announcement can never drift from what is on screen. The sentences those
 * formatters do not supply - "Approval needed: <scope>", the agent's question,
 * the interruption, "Changes are ready to review" - are keys in the Studio
 * bundle like every other line of copy in this product. They are spoken to a
 * user, and a .ts file is invisible to the .tsx copy scanner, which is exactly
 * how English hides: the regression case at the bottom of
 * tests/components/codevalanche-run-status-announcer.test.mts fails on any
 * two-word literal that reappears in this file.
 */
export type CodevalancheRunStatusAnnouncement = {
  /**
   * Stable identity of the state being announced. Two renders that produce the
   * same key are the same news and must be spoken once. Never contains a
   * duration or any other value that changes on a timer.
   */
  key: string
  /** The words to speak — the same words the transcript shows. */
  message: string
  /**
   * `assertive` interrupts whatever the screen reader is reading. Reserved for
   * the states that BLOCK the run and need the user now: an approval, a
   * question, a failure. Everything else is `polite`.
   */
  urgency: "polite" | "assertive"
}

/** A code with no sentence of its own ("claude_cli_error_result") is never read out: the conversation gives the reason. */
const MACHINE_CODE = /^[a-z][a-z0-9]*(?:[_.:][a-z0-9]+)+$/u

function approvalMessage(approval: CodevalancheAgentStudioPendingApproval): string {
  const scope = formatCodevalancheApprovalScopeLabel(approval.scope, approval)
  const command = approval.commandPreview?.trim()
  return command
    ? studioT("studio.core.announceApprovalNeededWithCommand", { scope, command })
    : studioT("studio.core.announceApprovalNeeded", { scope })
}

/**
 * The one announcement worth making for the run's current state, or null when
 * there is nothing a user needs told.
 *
 * PRECEDENCE, and why. Anything that STOPS the run comes first, because it is
 * the only thing the user can act on: an approval, then the agent's own
 * question, then a failure. Progress ("Working…") is last, because it is the
 * state a user is already expecting.
 */
export function buildCodevalancheRunStatusAnnouncement(input: {
  projection: CodevalancheAgentStudioProjection | null
  isRunningAgent: boolean
  runningStatusLabel: string
  /** f72: what the person chose to hear; absent is the default, everything. */
  level?: CodevalancheScreenReaderLevel
}): CodevalancheRunStatusAnnouncement | null {
  const projection = input.projection
  const level = input.level ?? "everything"
  const runId = projection?.runId ?? "current"

  if (projection?.pendingApproval) {
    return {
      key: `approval:${projection.pendingApproval.approvalId}`,
      message: approvalMessage(projection.pendingApproval),
      urgency: "assertive",
    }
  }

  if (projection?.pendingRemoteApproval) {
    return {
      key: `remote-approval:${projection.pendingRemoteApproval.approvalId}`,
      message: studioT("studio.core.announceApprovalNeeded", {
        scope: formatCodevalancheApprovalScopeLabel(projection.pendingRemoteApproval.scope, null),
      }),
      urgency: "assertive",
    }
  }

  if (projection?.pendingUserQuestion) {
    const question = projection.pendingUserQuestion
    const first = question.questions[0]
    const headline = (first?.header?.trim() || first?.prompt?.trim()) ?? ""
    return {
      key: `question:${question.requestId}`,
      message: headline
        ? studioT("studio.core.announceAgentQuestion", { question: headline })
        : studioT("studio.core.announceAgentQuestionGeneric"),
      urgency: "assertive",
    }
  }

  // P09: the engine's verdict -- it can finish (or stop) while the presentation still carries the applied diff, a running tool or "Canceling".
  const status = readCodevalancheAgentStudioDisplayStatus(projection)

  if (status === "failed") {
    // N25 (13 Oct 2026): a reason that is a bare code with a sentence of its own
    // (a usage-limit pause that could not be resumed, say) is spoken as that
    // sentence -- the one the conversation shows -- not read out as the code.
    const failedReason = projection?.failedReason?.trim()
    const sentenceKey = readCodevalancheAgentFailureSentenceKey(failedReason)
    const reason = describeCodevalancheStudioRunFailureDetail(failedReason, projection?.failedDetail)
      ?? (sentenceKey ? studioT(sentenceKey) : failedReason && MACHINE_CODE.test(failedReason) ? null : failedReason)
    return {
      key: `failed:${runId}`,
      message: reason
        ? `${formatCodevalancheProjectionLiveLabel("failed")}: ${reason}`
        : formatCodevalancheProjectionLiveLabel("failed"),
      urgency: "assertive",
    }
  }

  if (status === "interrupted") {
    return {
      key: `interrupted:${runId}`,
      message: studioT("studio.core.announceRunInterrupted"),
      urgency: "assertive",
    }
  }

  if (status === "external_diff_ready") {
    return {
      key: `changes-ready:${runId}`,
      message: studioT("studio.core.announceChangesReady"),
      urgency: "polite",
    }
  }

  if (status === "finished" && level !== "status") {
    // f72: the answer is read once, after the word the pill shows.
    const answer = codevalancheSpokenAnswerText(projection?.assistantMessage ?? "")
    if (answer) {
      return { key: `finished:${runId}`, message: `${formatCodevalancheProjectionLiveLabel(status)}: ${answer}`, urgency: "polite" }
    }
  }

  if (status === "cancelled" || status === "cancel_requested" || status === "finished") {
    return {
      key: `${status}:${runId}`,
      message: formatCodevalancheProjectionLiveLabel(status),
      urgency: "polite",
    }
  }

  if (status === "running" || status === "running_external_agent" || input.isRunningAgent) {
    // f72: below "everything" the steps are not read, only that work started.
    if (level !== "everything") {
      return { key: `running:${runId}`, message: formatCodevalancheProjectionLiveLabel("running"), urgency: "polite" }
    }
    // The phase label ("Starting workspace run", "Reading files") is the part
    // of the pill that carries news; it is in the key so each new phase is
    // announced once, and the seconds are not, so nothing is announced twice.
    //
    // The key keeps the stored English label, so changing the interface
    // language never announces the same phase twice; the words spoken are the
    // reader's.
    const label = input.runningStatusLabel.trim().replace(/\.+$/, "") || studioT("studio.core.aiIsWorking")
    return { key: `running:${runId}:${label}`, message: localizeCodevalancheLiveStatusLabel(label), urgency: "polite" }
  }

  return null
}
