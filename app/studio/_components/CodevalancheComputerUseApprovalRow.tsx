"use client"

import { Ban, Check, CheckCheck, MonitorUp } from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import { useCompactDecisionCards } from "@/components/ui/decision-surface"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { TIMELINE_ROW_ACTIONS_CLASS, TIMELINE_ROW_BODY_CLASS, TIMELINE_ROW_ICON_CLASS, TimelineButton, TimelineSurface } from "./CodevalancheResponseTimelinePrimitives"

export type CodevalancheComputerUseApprovalRowRequest = Readonly<{
  application: string
  controlTier: "full" | "view_only" | "click_only"
}>

/**
 * "Let the agent use {application}?" in the conversation (CU-2).
 *
 * The same approval row as every other permission a harness asks for, with
 * the three answers Claude Code's computer use gives:
 *   - Allow for this task: until the task ends or the person presses Stop/Esc;
 *   - Always allow: this application, in every later task, until it is
 *     removed in Settings > Computer Use;
 *   - Deny: this request only.
 * One line under the title says what the app's category lets the agent do.
 */
export function CodevalancheComputerUseApprovalRow({
  request,
  pendingAction,
  onRunAction,
  onAllowForTask,
  onAlwaysAllow,
  onDeny,
}: {
  request: CodevalancheComputerUseApprovalRowRequest
  pendingAction: string | null
  onRunAction: (key: string, action: () => void | Promise<void>) => void
  onAllowForTask: () => void | Promise<void>
  onAlwaysAllow: () => void | Promise<void>
  onDeny: () => void | Promise<void>
}) {
  const compact = useCompactDecisionCards()
  const detail = request.controlTier === "view_only"
    ? studioT("studio.core.computerUseApprovalDetailViewOnly")
    : request.controlTier === "click_only"
      ? studioT("studio.core.computerUseApprovalDetailClickOnly")
      : studioT("studio.core.computerUseApprovalDetailFull")
  return (
    <TimelineSurface tone="waiting" align="start">
      <div
        className={`flex items-start gap-2 ${TIMELINE_ROW_BODY_CLASS}`}
        data-testid="codevalanche-computer-use-approval"
        onKeyDown={(event) => {
          if (pendingAction || event.nativeEvent.isComposing) return
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault()
            onRunAction("approve", onAllowForTask)
          } else if (event.key === "Escape") {
            event.preventDefault()
            onRunAction("deny", onDeny)
          }
        }}
      >
        <span aria-hidden className={`${TIMELINE_ROW_ICON_CLASS} text-[var(--cv-warning)]`}>
          <MonitorUp aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          {compact ? null : <p className="cv-decision-subtitle font-semibold text-[var(--cv-fg)]">
            {studioT("studio.core.computerUseApprovalTitle", { application: request.application })}
          </p>}
          <p className="cv-decision-detail mt-1 text-[var(--cv-fg-secondary)]">
            {detail}
          </p>
        </div>
      </div>
      <div className={`cv-decision-actions ${TIMELINE_ROW_ACTIONS_CLASS}`}>
        <TimelineButton
          active
          busy={pendingAction === "approve"}
          disabled={Boolean(pendingAction)}
          onClick={() => onRunAction("approve", onAllowForTask)}
        >
          {pendingAction === "approve" ? <Spinner size="sm" /> : <Check />}
          {studioT("studio.core.computerUseAllowForThisTask")}
        </TimelineButton>
        <TimelineButton
          busy={pendingAction === "always"}
          disabled={Boolean(pendingAction)}
          onClick={() => onRunAction("always", onAlwaysAllow)}
        >
          {pendingAction === "always" ? <Spinner size="sm" /> : <CheckCheck />}
          {studioT("studio.core.computerUseAlwaysAllow")}
        </TimelineButton>
        <TimelineButton
          busy={pendingAction === "deny"}
          disabled={Boolean(pendingAction)}
          onClick={() => onRunAction("deny", onDeny)}
        >
          {pendingAction === "deny" ? <Spinner size="sm" /> : <Ban />}
          {studioT("studio.remaining.deny")}
        </TimelineButton>
      </div>
    </TimelineSurface>
  )
}
