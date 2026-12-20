"use client"

import {
  Activity,
  Warning,
  Play,
  RefreshCcw,
  SearchCheck,
  Square,
  X,
} from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization" // Lot G — G1 (UI-05)
import {
  buildWorkspaceRevisionNoticePresentation,
  type CodevalancheStudioWorkspaceRevisionNotice,
} from "./workspaceRevisionNoticeModel"
import {
  IconButton,
  TIMELINE_ROW_ICON_CLASS,
  TimelineButton,
  TimelineSurface,
  TIMELINE_ROW_ACTIONS_CLASS,
  TIMELINE_ROW_BODY_CLASS,
} from "./CodevalancheResponseTimelinePrimitives"
import { CHAT_META_CLASS, CHAT_TEXT_CLASS, CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"
import type { CodevalancheResponseTimelinePart } from "./codevalancheResponseTimelineModel"

export function InterruptedRecoveryRow(input: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "recovery" }>
  pendingAction: string | null
  onAction: (decision: "continue" | "verify" | "repeat" | "stop") => void | Promise<void>
  /**
   * H112: the plain sentence for a choice that did not start (already in the
   * reader's language). The row keeps its choices under it.
   */
  notice?: string | null
  /** An uncertain new attempt can still be checked after the old step's Verify was used. */
  outcomeUnknown?: boolean
}) {
  const busy = Boolean(input.pendingAction)
  // H112: only the choices this run can really carry are drawn.
  const offered = new Set(input.part.choices)
  if (input.outcomeUnknown) offered.add("verify")
  const checkLines = input.part.checkLines ?? []
  return (
    <TimelineSurface tone="warning">
      <span aria-hidden className={`${TIMELINE_ROW_ICON_CLASS} text-[var(--cv-warning)]`}><Warning /></span>
      <div className={TIMELINE_ROW_BODY_CLASS}>
        {/* Lot G — G1 (UI-05): every word of this card in the reader's language. */}
        <p className={CHAT_TITLE_CLASS}>{studioT("studio.runCard.interrupted.title")}</p>
        <p className={`mt-1 ${CHAT_TEXT_CLASS} text-[var(--cv-fg-muted)]`}>
          {studioT("studio.runCard.interrupted.body")}
        </p>
        {/* Words, not ids. These lines printed the raw step ids
            ("Needs verification: external_run_dc198ee…", "Last confirmed:
            none recorded"), which name nothing a person can act on. The ids
            stay on the part for the decision it posts. After Verify, what
            the check found replaces them. */}
        <div className={`mt-2 space-y-1 ${CHAT_META_CLASS}`} role={checkLines.length > 0 ? "status" : undefined}>
          {checkLines.length > 0
            ? checkLines.map((line) => <p key={line}>{line}</p>)
            : (
              <>
                <p>{studioT("studio.runCard.interrupted.needsChecking")}</p>
                <p>{studioT(input.part.lastConfirmedToolCallId ? "studio.runCard.interrupted.lastFinishedBefore" : "studio.runCard.interrupted.lastFinishedNone")}</p>
              </>
            )}
        </div>
        {input.notice ? (
          <p role="status" className={`mt-2 ${CHAT_TEXT_CLASS}`}>{input.notice}</p>
        ) : null}
      </div>
      <div className={`flex flex-wrap gap-2 ${TIMELINE_ROW_ACTIONS_CLASS}`}>
        {offered.has("continue") ? (
          <TimelineButton disabled={busy} onClick={() => input.onAction("continue")}>
            <Play /> {studioT("studio.runCard.interrupted.continue")}
          </TimelineButton>
        ) : null}
        {offered.has("verify") ? (
          <TimelineButton active disabled={busy} onClick={() => input.onAction("verify")}>
            <SearchCheck /> {studioT("studio.runCard.interrupted.verify")}
          </TimelineButton>
        ) : null}
        {offered.has("repeat") ? (
          <TimelineButton disabled={busy} onClick={() => input.onAction("repeat")}>
            <RefreshCcw /> {studioT("studio.runCard.interrupted.repeat")}
          </TimelineButton>
        ) : null}
        {offered.has("stop") ? (
          <TimelineButton disabled={busy && input.pendingAction !== "recovery:continue"} onClick={() => input.onAction("stop")}>
            <Square /> {studioT("studio.runCard.interrupted.stop")}
          </TimelineButton>
        ) : null}
      </div>
    </TimelineSurface>
  )
}

export function RevisionRow(input: {
  notice: CodevalancheStudioWorkspaceRevisionNotice
  onRefresh: () => void
  onDismiss: () => void
}) {
  const presentation = buildWorkspaceRevisionNoticePresentation(input.notice)
  return (
    <TimelineSurface tone="neutral">
      <span aria-hidden className={`${TIMELINE_ROW_ICON_CLASS} text-[var(--cv-fg-muted)]`}><Activity /></span>
      <div className={TIMELINE_ROW_BODY_CLASS}>
        <p className={CHAT_TITLE_CLASS}>{studioT("studio.runCard.projectChanged.title")}</p>
        <p className={`mt-1 line-clamp-2 ${CHAT_TEXT_CLASS} text-[var(--cv-fg-muted)]`}>{presentation.summary}</p>
      </div>
      <div className={`flex flex-wrap gap-2 ${TIMELINE_ROW_ACTIONS_CLASS}`}>
        <TimelineButton onClick={input.onRefresh}>
          <Activity />
          {studioT("studio.runCard.projectChanged.refresh")}
        </TimelineButton>
        <IconButton label={studioT("studio.runCard.projectChanged.dismiss")} onClick={input.onDismiss}>
          <X className="size-[var(--cv-icon)]" />
        </IconButton>
      </div>
    </TimelineSurface>
  )
}
