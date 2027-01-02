"use client"

import { limitTypedApprovalReason } from "../../../lib/agent/codevalancheAgentApprovalInput.ts"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"

import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"
import { CodevalancheSupabaseApprovalCard } from "./CodevalancheSupabaseApprovalCard.tsx"
import { VercelApprovalCard } from "./CodevalancheVercelCards.tsx"

import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  Ban,
  Check,
  CheckCheck,
  ChevronDown,
  Circle,
  CircleCheck,
  StatusPending,
  FileDiff,
  ShieldAlert,

  Terminal,
  ErrorNotice,
} from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { translateCodevalancheSettings } from "@/lib/localization/codevalancheSettingsLocalization"
import { vercelApprovalTitleKey } from "@/lib/desktop/codevalancheDesktopVercelView"
import { Spinner } from "@/app/_components/Spinner"
import { Banner } from "@/components/ui/banner"
import { ErrorState } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { CompactDecisionCards, useCompactDecisionCards } from "@/components/ui/decision-surface"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { AgentWorkingMark } from "./AgentWorkingMark.tsx"
import { CodevalancheArcadeBreak } from "./CodevalancheArcadeGate"
import { CodevalancheWorkingVerb, useCodevalancheWorkingVerbStretch } from "./CodevalancheWorkingVerb.tsx"
import { collapseCodevalanchePlanSteps, describeCodevalancheRunFileSafety, type CodevalancheResponseTimelinePart } from "./codevalancheResponseTimelineModel"
import { isCodevalancheGeneralWorkingState, readCodevalancheWorkingVerbRunId } from "./codevalancheWorkingVerbModel.ts"
import { CodevalancheComputerUseApprovalRow } from "./CodevalancheComputerUseApprovalRow"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
// 11 Oct 2026: the run's agents strip lives in its own module; the timeline still finds it here.
export { SubagentGroupRow } from "./CodevalancheSubagentGroupRow"
import {
  getClaimDotClass,
  TimelineButton,
  TimelineSurface,
  TIMELINE_ROW_ACTIONS_CLASS,
  TIMELINE_ROW_BODY_CLASS,
} from "./CodevalancheResponseTimelinePrimitives"
import { describeCodevalancheStudioApprovalRule } from "./codevalancheStudioApprovalRuleLabel.ts"
import { CHAT_META_CLASS, CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { codevalancheAgentRunStepsRegionId, useCodevalancheAgentRunHasStepRows } from "./CodevalancheAgentRunSteps"
import { useStudioRequestDraft } from "./codevalancheStudioRequestDrafts"
import { rememberCodevalancheAgentRunStepsExpanded, useCodevalancheAgentRunStepsExpanded } from "./CodevalancheAgentRunStepsHeader"

// Lot G — G1 (UI-05): the approval card, the changes row's Details, Review and
// the subagent row say their words in the reader's language (`studio.runCard.*`).
/**
 * Item 3 (owner, 7 Oct 2026): the run's live status is ONE muted line under
 * the transcript -- no pill, no bordered card popping in and out -- reading
 * "Working · 13m 42s · Running a command: rg -n …". The line never wraps: what
 * does not fit is truncated and kept whole in the title. The steps list sits
 * one click away under it (`AgentRunStepsLiveSlot`).
 */
// On the scale (16 Nov 2026): the conversation's note voice (12/18) on the cards' own inset, like an event line.
const TIMELINE_STATUS_LINE_CLASS = `flex min-h-[var(--cv-control-sm)] min-w-0 max-w-full items-center gap-[var(--cv-space-2)] ${CHAT_META_CLASS}`
/** The running-review summary keeps its own pill: it is an action row (Review), not the status line. */
const TIMELINE_LIVE_ROW_CLASS ="inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-transparent py-1 pe-1 ps-3 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]"
const TIMELINE_STATUS_BADGE_CLASS = "rounded-full bg-[var(--cv-surface-raised)] px-2 text-platform-caption font-medium leading-[1.5] text-[var(--codevalanche-neutral-600)]"

/** The run's playful word for this stretch of general state, and the age it is drawn with. */
type WorkingStatusVerb = { runKey: string; stretchIndex: number; durationLabel: string | null }

function WorkingStatusText({ headline, activity, title, verb = null }: { headline: string; activity: string | null; title: string | null; verb?: WorkingStatusVerb | null }) {
  return (
    <>
      {verb && !activity ? (
        // Nothing more concrete than "working": "Pondering… · 7s" on screen, the headline for a screen reader.
        <CodevalancheWorkingVerb
          runKey={verb.runKey}
          stretchIndex={verb.stretchIndex}
          plainLabel={headline}
          trailing={verb.durationLabel}
          glyph={false}
          className="min-w-0 font-medium tabular-nums text-[var(--cv-fg-secondary)]"
        />
      ) : (
        <span className="shrink-0 font-medium tabular-nums text-[var(--cv-fg-secondary)]">{headline}</span>
      )}
      {activity ? (
        <>
          <span aria-hidden="true" className="shrink-0">·</span>
          <span data-testid="codevalanche-live-status-activity" className="min-w-0 truncate" title={title || activity}>
            {activity}
          </span>
        </>
      ) : null}
    </>
  )
}

/**
 * Plan in chat 2.2 (Maintainer, 7 Dec 2026): while the agent works its step rows
 * wait behind the status line -- a click on the line opens them under it, in
 * order, without a frame; another click folds them. A line with no steps
 * behind it is plain text, never a control that opens nothing.
 */
function WorkingStatusLine({ runId, children, testId }: { runId: string | null; children: ReactNode; testId: string }) {
  const hasRows = useCodevalancheAgentRunHasStepRows(runId)
  const expanded = useCodevalancheAgentRunStepsExpanded(runId)
  if (!runId || !hasRows) return <div data-testid={testId} className={TIMELINE_STATUS_LINE_CLASS}>{children}</div>
  return (
    <Button variant="native" size="unstyled"
      type="button"
      data-testid={testId}
      aria-expanded={expanded}
      aria-controls={codevalancheAgentRunStepsRegionId(runId)}
      onClick={() => rememberCodevalancheAgentRunStepsExpanded(runId, !expanded)}
      className={`${TIMELINE_STATUS_LINE_CLASS} text-left rounded-[var(--cv-radius-control)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--cv-border-strong)]`}
    >
      {children}
      <DisclosureChevron open={expanded} size="sm" className="text-[var(--cv-fg-muted)]" />
    </Button>
  )
}

export function LiveRow({
  part,
  providerDriverId,
  arcadeElapsedMs,
}: {
  arcadeElapsedMs?: number
  part: Extract<CodevalancheResponseTimelinePart, { kind: "live" }>
  /**
   * The provider actually running, latched at run start by the timeline. The
   * row draws its mark instead of an anonymous spinner, so the one place a user
   * watches while waiting also says which vendor is spending their tokens.
   * `null` is a legitimate state (no model resolved yet) and keeps the spinner.
   */
  providerDriverId: CodevalancheProviderDriverId | null
}) {
  "use memo"
  const general = Boolean(part.headline) && isCodevalancheGeneralWorkingState({ activity: part.activity })
  const stretch = useCodevalancheWorkingVerbStretch({ runId: readCodevalancheWorkingVerbRunId(part.id), general })
  return (
    <CodevalancheArcadeBreak elapsedMs={arcadeElapsedMs}>
    <WorkingStatusLine runId={readCodevalancheWorkingVerbRunId(part.id)} testId="codevalanche-live-status-line">
      {part.tone === "danger" ? <ErrorNotice className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" /> : <AgentWorkingMark
        provider={providerDriverId}
        className="shrink-0"
        fallback={<Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />}
      />}
      {part.headline ? (
        <WorkingStatusText
          headline={part.headline}
          activity={part.activity ?? null}
          title={part.activity ?? part.detail}
          verb={general ? { ...stretch, durationLabel: part.durationLabel } : null}
        />
      ) : (
        <>
          <span className="min-w-0 truncate font-medium text-[var(--cv-fg-secondary)]" title={part.detail || part.label}>
            {part.label}
          </span>
          {part.durationLabel ? (
            <span className="shrink-0 tabular-nums text-[var(--cv-fg-muted)]">{part.durationLabel}</span>
          ) : null}
        </>
      )}
      {/* No Stop here. The composer owns stopping a run -- its Stop cancels
          the desktop run too (handleStopAgentRun) -- and a second copy of the
          same action inside the status line only made the row look like a
          control surface. `cancelRequested` still reads through the label. */}
    </WorkingStatusLine>
    </CodevalancheArcadeBreak>
  )
}

/**
 * The live plan block: what replaces the bare "Running desktop agent Ns" /
 * "Working" pill once a harness has published a `codevalanche.agent_plan.v1`
 * snapshot — a step list with pending/in-progress/done state, the current
 * step highlighted, and the one-line current tool activity underneath it.
 *
 * The header IS the old pill's information ("Working · 7s" while running,
 * "Done in 1m 12s" / "Failed: <reason>" once it stops), so nothing that used
 * to be readable at a glance is lost — it just now has a body to expand into
 * instead of being the only thing on screen.
 *
 * Expanded by default while running (so progress is visible without a
 * click); collapses to the header alone once the run stops, and a click
 * toggles it either way. A fresh run's plan starts expanded again, which is
 * why the default is re-derived from `part.running` rather than kept as
 * untouched local state across parts with different ids.
 */
export function PlanRow({
  part,
  providerDriverId = null,
  ownPlanHidden = false,
  arcadeElapsedMs,
}: {
  arcadeElapsedMs?: number
  part: Extract<CodevalancheResponseTimelinePart, { kind: "plan" }>
  /** See `LiveRow`: the running line draws the same provider mark. */
  providerDriverId?: CodevalancheProviderDriverId | null
  /** Plan in chat 5.1: the Coordinator's steps are this agent's plan; its own list stays out of the chat. */
  ownPlanHidden?: boolean
}) {
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null)
  const [lastPartId, setLastPartId] = useState(part.id)
  if (part.id !== lastPartId) {
    setLastPartId(part.id)
    setExpandedOverride(null)
  }
  // Item 3: closed until asked for, running or not. While the run works the
  // line already says what it is doing; the checklist is one click away
  // instead of a card that grows and shrinks under the transcript.
  const expanded = expandedOverride ?? false
  // While running, the activity is on the line itself: only a checklist opens.
  const hasBody = part.steps.length > 0 || (!part.running && Boolean(part.activityLine))
  // Scoped to the part, so two plans on screen never name the same region.
  const bodyId = `codevalanche-agent-plan-body-${part.id.replace(/[^A-Za-z0-9_-]/g, "-")}`
  // A part built without the line's own words (an older fixture) reads its activity line.
  const lineActivity = part.lineActivity === undefined ? part.activityLine : part.lineActivity
  const general = part.running && !part.cancelRequested && isCodevalancheGeneralWorkingState({ activity: lineActivity })
  const stretch = useCodevalancheWorkingVerbStretch({ runId: readCodevalancheWorkingVerbRunId(part.id), general })

  if (part.running) {
    // Plan in chat 2.1 (Maintainer, 7 Dec 2026, variant A): while the agent works,
    // its plan stands in the conversation with its ticks, no frame, under
    // "Plan · 2 of 5"; then ONE status line, "Working · 3m · <current step>".
    const line = (
      <>
        <AgentWorkingMark
          provider={providerDriverId}
          className="shrink-0"
          fallback={<Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />}
        />
        <WorkingStatusText
          headline={part.headline}
          activity={lineActivity}
          title={null}
          verb={general ? { ...stretch, durationLabel: part.durationLabel ?? null } : null}
        />
      </>
    )
    return (
      <div data-testid="codevalanche-live-status-line">
        {part.steps.length > 0 && !ownPlanHidden ? (
          <div id={bodyId} className="mb-1 space-y-1" data-testid="codevalanche-agent-plan-body">
            {part.previousPlan ? <PreviousPlanLine part={part} /> : null}
            {part.planHeader ? <p className={CHAT_META_CLASS} data-testid="codevalanche-agent-plan-progress">{part.planHeader}</p> : null}
            <AgentPlanSteps part={part} />
          </div>
        ) : null}
        <CodevalancheArcadeBreak elapsedMs={arcadeElapsedMs}>
          <WorkingStatusLine runId={readCodevalancheWorkingVerbRunId(part.id)} testId="codevalanche-agent-plan-header">{line}</WorkingStatusLine>
        </CodevalancheArcadeBreak>
      </div>
    )
  }

  return (
    <TimelineSurface tone={part.tone}>
      <div className={TIMELINE_ROW_BODY_CLASS}>
        <Button variant="native" size="unstyled"
          type="button"
          disabled={!hasBody}
          onClick={() => setExpandedOverride(!expanded)}
          data-testid="codevalanche-agent-plan-header"
          // Only a control that actually opens something is a disclosure. When
          // the plan has no body the button is disabled and claiming
          // aria-expanded would promise a region that does not exist.
          aria-expanded={hasBody ? expanded : undefined}
          aria-controls={hasBody ? bodyId : undefined}
          className="flex min-h-[var(--cv-control-sm)] w-full min-w-0 items-center gap-2 text-left disabled:cursor-default"
        >
          {part.running ? (
            <Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
          ) : part.tone === "danger" ? (
            <ErrorNotice className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" />
          ) : part.commandMayStillRun ? (
            <Terminal aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
          ) : part.tone === "waiting" ? (
            <Ban className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
          ) : (
            <CircleCheck className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-success)]" />
          )}
          <span className={`min-w-0 text-platform-caption font-medium leading-[1.5] text-[var(--codevalanche-neutral-900)] ${part.commandMayStillRun ? "whitespace-normal" : "truncate"}`} title={part.headline}>
            {part.headline}
          </span>
          {hasBody ? (
            <ChevronDown className={`size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] transition-transform ${expanded ? "rotate-180" : ""}`} />
          ) : null}
          {!expanded && part.activityLine ? (
            <span className="min-w-0 flex-1 truncate text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]" title={part.activityLine}>
              · {part.activityLine}
            </span>
          ) : null}
          <span className="flex-1" />
          {/* Stop lives in the composer -- see LiveRow. */}
        </Button>

        {expanded && hasBody ? (
          <div id={bodyId} className="mt-2 space-y-1" data-testid="codevalanche-agent-plan-body">
            {part.previousPlan ? <PreviousPlanLine part={part} /> : null}
            <AgentPlanSteps part={part} />
          </div>
        ) : null}
      </div>
    </TimelineSurface>
  )
}

/**
 * Plan in chat 4.3 (Maintainer, 7 Dec 2026): the list before the person's message,
 * when the new one dropped ticked steps (or replaced it whole), stays one line
 * above the plan -- "Plan before your message · 2 of 5 ›" -- and opens on click.
 */
function PreviousPlanLine({ part }: { part: Extract<CodevalancheResponseTimelinePart, { kind: "plan" }> }) {
  const [open, setOpen] = useState(false)
  const previous = part.previousPlan
  if (!previous) return null
  const regionId = `codevalanche-agent-plan-previous-${part.id.replace(/[^A-Za-z0-9_-]/g, "-")}`
  return (
    <div>
      <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-agent-plan-previous"
        aria-expanded={open} aria-controls={regionId} onClick={() => setOpen(!open)}
        className={`${CHAT_META_CLASS} inline-flex items-center gap-1 rounded-[var(--cv-radius-control)] text-left ui-hover-surface`}>
        {previous.line}
        <DisclosureChevron open={open} size="sm" className="text-[var(--cv-fg-muted)]" />
      </Button>
      {open ? (
        <div id={regionId} className="mt-1 space-y-1">
          <AgentPlanSteps part={{ ...part, steps: previous.steps, currentStepId: null, previousPlan: null }} />
        </div>
      ) : null}
    </div>
  )
}

function AgentPlanSteps({ part }: { part: Extract<CodevalancheResponseTimelinePart, { kind: "plan" }> }) {
  // Plan in chat 2.12: past 7 steps, the current one and the next two; the rest one click away.
  const [whole, setWhole] = useState(false)
  const view = whole ? { shown: part.steps, doneLabel: null, restLabel: null } : collapseCodevalanchePlanSteps(part.steps, part.currentStepId)
  const collapsedLine = (label: string, testId: string) => (
    <Button variant="native" size="unstyled" type="button" data-testid={testId} onClick={() => setWhole(true)}
      className={`${CHAT_META_CLASS} rounded-[var(--cv-radius-control)] text-left ui-hover-surface`}>{label}</Button>
  )
  return (
    <>
      {view.doneLabel ? collapsedLine(view.doneLabel, "codevalanche-agent-plan-done-collapsed") : null}
      {view.shown.map((step) => {
        const isCurrent = step.id === part.currentStepId
        return (
          <div key={step.id} className="flex items-start gap-2 text-platform-caption leading-[1.5]">
            {step.state === "done" ? (
              <span className="flex h-[1lh] shrink-0 items-center"><CircleCheck className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-success)]" aria-label={studioT("studio.core.done")} /></span>
            ) : step.state === "in_progress" ? (
              <span className="flex h-[1lh] shrink-0 items-center"><StatusPending className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-brand-primary)]" aria-label={studioT("studio.core.agentPlanStepInProgress")} /></span>
            ) : (
              <span className="flex h-[1lh] shrink-0 items-center"><Circle className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]" aria-label={studioT("studio.core.pending")} /></span>
            )}
            <div className="min-w-0">
              <span className={isCurrent ? "font-medium text-[var(--codevalanche-neutral-900)]" : "text-[var(--codevalanche-neutral-700)]"}>
                {step.title}
              </span>
              {step.mark ? (
                // 4.2: what the person's message changed about this step, until the next turn.
                <span className="ms-1.5 text-[var(--cv-fg-muted)]" data-testid="codevalanche-agent-plan-step-mark">
                  {studioT(step.mark === "new" ? "studio.planInChat.stepNew" : "studio.planInChat.stepChanged")}
                </span>
              ) : null}
              {isCurrent && part.activityLine && !part.running ? (
                <p className="truncate text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]" title={part.activityLine}>
                  {part.activityLine}
                </p>
              ) : null}
            </div>
          </div>
        )
      })}
      {view.restLabel ? collapsedLine(view.restLabel, "codevalanche-agent-plan-rest-collapsed") : null}
      {part.steps.length === 0 && part.activityLine ? (
        <p className={CHAT_META_CLASS}>{part.activityLine}</p>
      ) : null}
    </>
  )
}

type ApprovalPart = Extract<CodevalancheResponseTimelinePart, { kind: "approval" }>
const isSupabaseApproval = (id: string) => id.startsWith("native_supabase_") || id.startsWith("native_service_supabase_")

export function codevalancheStudioApprovalRequestTitle(part: ApprovalPart): string {
  if (part.scope === "unsupported") return studioT("studio.steps.kind.approval")
  if (isSupabaseApproval(part.approvalId)) return studioT("studio.services.confirm", { target: part.cwd || "Supabase" })
  if (part.vercel) return translateCodevalancheSettings(vercelApprovalTitleKey(part.vercel))
  if (part.computerUse) return studioT("studio.core.computerUseApprovalTitle", { application: part.computerUse.application })
  return part.scopeLabel
}

type ApprovalRowProps = {
  part: ApprovalPart
  pendingAction: string | null
  onRunAction: (key: string, action: () => void | Promise<void>) => void
  onApproveOnce: () => void | Promise<void>
  /**
   * Computer Use app questions: "Always allow" for this application. #56: any
   * native request whose harness offered its own "don't ask again" answer.
   */
  onAlwaysAllow?: () => void | Promise<void>
  /** `reason`: the owner's words, asked for only where the agent receives them (`part.denyReason`). */
  onDeny: (reason?: string) => void | Promise<void>
  /** Keeps the unsent words of a "Deny" while the row is off screen. */
  draftKey?: string
}

export function ApprovalRow(props: ApprovalRowProps) {
  const embedded = useCompactDecisionCards()
  const { part } = props
  const content = part.scope === "unsupported"
    ? <p role="status" className="cv-decision-detail">{translateCodevalancheSettings("settings.voice.status.notSupported")}</p>
    : <ApprovalContent {...props} />
  return embedded ? content : <CodevalancheStudioDecisionCard placement="conversation" data-testid="conversation-approval-card"
    icon={<ShieldAlert />} title={codevalancheStudioApprovalRequestTitle(part)} waiting={part.scope === "unsupported" ? undefined : studioT("studio.core.waitingForYourApproval")}
    risk={part.vercel || part.computerUse ? undefined : part.riskLabel}>
    <CompactDecisionCards>{content}</CompactDecisionCards>
  </CodevalancheStudioDecisionCard>
}

/**
 * The full path of a file to write already says its folder; the folder is not written a second time under it.
 * Never for a command: where it runs is part of what the person approves, even when its program is in that folder.
 */
function namesFolder(scope: string | null | undefined, preview: string | null | undefined, folder: string) {
  const plain = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  return scope === "fs.write" && !!preview && !/[\r\n]/.test(preview.trim()) && plain(preview).startsWith(`${plain(folder)}/`)
}

function ApprovalContent({ part, pendingAction, onRunAction, onApproveOnce, onAlwaysAllow, onDeny, draftKey }: ApprovalRowProps) {
  // SPEC-DECISIONS (14 Nov 2026): where the harness hands the words to the agent, "Deny" first asks
  // for them (optional); everywhere else it denies at once, as before.
  const [{ denying, reason }, setDenial] = useStudioRequestDraft(draftKey, () => ({ denying: false, reason: "" }), Boolean(pendingAction))
  // A field that comes back with its row does not take the keyboard from the composer.
  const [openedHere, setOpenedHere] = useState(false)
  const setDenying = (next: boolean) => { setOpenedHere(true); setDenial(current => ({ ...current, denying: next })) }
  if (isSupabaseApproval(part.approvalId)) return <CodevalancheSupabaseApprovalCard project={part.cwd || "Supabase"} query={part.commandPreview || ""} masked={part.maskedText === true} pending={Boolean(pendingAction)} onConfirm={()=>onRunAction("approve",onApproveOnce)} onDeny={()=>onRunAction("deny",onDeny)}/>
  if (part.vercel) return <VercelApprovalCard request={part.vercel} busy={!!pendingAction} onConfirm={()=>onRunAction("approve",onApproveOnce)} onCancel={()=>onRunAction("deny",onDeny)}/>
  if (part.computerUse && onAlwaysAllow) {
    return (
      <CodevalancheComputerUseApprovalRow
        request={part.computerUse}
        pendingAction={pendingAction}
        onRunAction={onRunAction}
        onAllowForTask={onApproveOnce}
        onAlwaysAllow={onAlwaysAllow}
        onDeny={onDeny}
      />
    )
  }
  // #56 (owner, 11 Oct 2026): offered only when the harness itself offers it,
  // labelled by where the harness keeps the answer, with the rules it would keep.
  const allowAlways = part.allowAlways && onAlwaysAllow ? part.allowAlways : null
  const allowAlwaysRules = allowAlways?.rules
    .map(rule => describeCodevalancheStudioApprovalRule(rule, studioT("studio.runCard.approval.ruleAcceptEdits")))
    .filter((rule): rule is string => Boolean(rule)).join(", ") ?? ""
  const hasApprovalBody = part.detail || part.commandPreview || part.cwd || allowAlwaysRules
  const askReason = denying && part.denyReason === true
  const deny = () => onRunAction("deny", () => onDeny(reason.trim() || undefined))

  return (
    <div
      className="cv-decision-surface"
      data-testid={PLAYLIST_TEST_IDS.approvalCard}
      onKeyDown={(event) => {
        if (pendingAction || askReason || event.nativeEvent.isComposing) return
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault()
          onRunAction("approve", onApproveOnce)
        } else if (event.key === "Escape") {
          event.preventDefault()
          if (part.denyReason) setDenying(true)
          else onRunAction("deny", () => onDeny())
        }
      }}
    >
      {hasApprovalBody ? <div className="cv-decision-evidence">
        {part.detail ? <p data-testid="codevalanche-approval-detail" className="cv-decision-detail text-[var(--cv-fg-secondary)]">{part.detail}</p> : null}
        {part.commandPreview ? (
          <p className="cv-decision-code font-mono text-[var(--cv-fg)]" dir="ltr" title={part.commandPreview}>{part.commandPreview}</p>
        ) : null}
        {part.cwd && !namesFolder(part.scope, part.commandPreview, part.cwd) ? <p className="cv-decision-folder" title={part.cwd}><bdi dir="ltr">{part.cwd}</bdi></p> : null}
        {allowAlwaysRules ? (
          <p data-testid="codevalanche-approval-allow-always-rules" className="cv-decision-detail text-[var(--cv-fg-secondary)]">
            {allowAlwaysRules}
          </p>
        ) : null}
      </div> : null}
      {askReason ? <div className="cv-decision-actions">
        <Input
          autoFocus={openedHere}
          value={reason}
          data-testid="codevalanche-approval-deny-reason"
          aria-label={studioT("studio.runCard.approval.denyReason")}
          placeholder={studioT("studio.runCard.approval.denyReason")}
          onChange={(event) => { const next = limitTypedApprovalReason(event.target); setDenial(current => ({ ...current, reason: next })) }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!pendingAction) deny() }
            if (event.key === "Escape") { event.preventDefault(); setDenying(false) }
          }}
          className="h-8 min-w-0 basis-full rounded-full border-[var(--cv-border)] bg-[var(--cv-bg)] px-3 text-platform-caption text-[var(--cv-fg)] placeholder:text-[var(--cv-fg-secondary)]"
        />
        {pendingAction ? null : <TimelineButton testId="codevalanche-approval-deny-back" onClick={() => setDenying(false)}>
          {studioT("studio.runCard.approval.denyBack")}
        </TimelineButton>}
        <TimelineButton active testId="codevalanche-approval-deny-confirm" busy={pendingAction === "deny"} disabled={Boolean(pendingAction)} onClick={deny}>
          {pendingAction === "deny" ? <Spinner size="sm" /> : <Ban />}
          {studioT("studio.runCard.approval.deny")}
        </TimelineButton>
      </div> : <div className="cv-decision-actions">
        <TimelineButton
          active
          testId={PLAYLIST_TEST_IDS.approvalAllow}
          busy={pendingAction === "approve"}
          disabled={Boolean(pendingAction)}
          onClick={() => onRunAction("approve", onApproveOnce)}
        >
          {pendingAction === "approve" ? <Spinner size="sm" /> : <Check />}
          {studioT("studio.runCard.approval.allowOnce")}
        </TimelineButton>
        {allowAlways && onAlwaysAllow ? (
          <TimelineButton
            testId={PLAYLIST_TEST_IDS.approvalAlways}
            busy={pendingAction === "always"}
            disabled={Boolean(pendingAction)}
            onClick={() => onRunAction("always", onAlwaysAllow)}
          >
            {pendingAction === "always" ? <Spinner size="sm" /> : <CheckCheck />}
            {studioT(allowAlways.scope === "persistent"
              ? "studio.runCard.approval.allowAlways"
              : "studio.runCard.approval.allowSession")}
          </TimelineButton>
        ) : null}
        <TimelineButton
          testId={PLAYLIST_TEST_IDS.approvalDeny}
          busy={pendingAction === "deny"}
          disabled={Boolean(pendingAction)}
          onClick={() => part.denyReason ? setDenying(true) : onRunAction("deny", () => onDeny())}
        >
          {pendingAction === "deny" ? <Spinner size="sm" /> : <Ban />}
          {studioT("studio.runCard.approval.deny")}
        </TimelineButton>
      </div>}
    </div>
  )
}

export function ChangesRow({
  part,
  workspaceId,
  conversationId,
}: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "changes" }>
  workspaceId: string | null
  conversationId: string | null
}) {
  const [openOverride, setOpenOverride] = useState<boolean | null>(null)
  const open = openOverride ?? false
  const [inspectionOpen, setInspectionOpen] = useState(false)
  const [inspectionStatus, setInspectionStatus] = useState<"idle" | "loading" | "ready" | "unavailable" | "failed" | "timeout">("idle")
  const [inspectionDiff, setInspectionDiff] = useState<string | null>(null)
  const [inspectionPaths, setInspectionPaths] = useState<readonly string[]>([])
  const inspectionGeneration = useRef(0)
  const artifactId = part.artifactId ?? null
  const targetIdentity = [workspaceId || "", conversationId || "", part.runId || "", artifactId || ""].join("\u0000")
  const previousTargetIdentity = useRef(targetIdentity)

  useEffect(() => {
    if (previousTargetIdentity.current === targetIdentity) return
    previousTargetIdentity.current = targetIdentity
    inspectionGeneration.current += 1
    setInspectionOpen(false)
    setInspectionStatus("idle")
    setInspectionDiff(null)
    setInspectionPaths([])
  }, [targetIdentity])
  useEffect(() => () => {
    inspectionGeneration.current += 1
  }, [])

  const fileLabel = studioT("studio.count.files", { count: part.changedPaths.length })
  // Live defect 3: what the run deleted or emptied, in this card and in the
  // reader's language -- never appended to the model's answer.
  const fileSafety = describeCodevalancheRunFileSafety(part.fileSafety ?? [])
  const hasDetails = part.changedPaths.length > 0 || Boolean(part.diffPreview) || part.proofClaims.length > 0
    || fileSafety.lines.length > 0
  const canInspect = Boolean(part.runId && artifactId)
  const detailsId = `codevalanche-response-timeline-changes-details-${part.id.replace(/[^A-Za-z0-9_-]/g, "-")}`
  const tone = part.decisionResult === "failed" || part.decisionResult === "blocked"
    ? "danger"
    : part.applied ? "success" : "neutral"

  async function inspectChanges() {
    if (!canInspect) return
    const generation = ++inspectionGeneration.current
    // Capture this card's complete scope before the async read starts. A later
    // active run or a row switch cannot retarget the historical request.
    const target = {
      workspaceId,
      conversationId,
      runId: part.runId,
      artifactId,
    }
    setInspectionOpen(true)
    setInspectionStatus("loading")
    setInspectionDiff(null)
    setInspectionPaths([])
    const { readCodevalancheStudioRunDiffInspection } = await import("./codevalancheStudioRunDiffInspection")
    if (generation !== inspectionGeneration.current) return
    const result = await readCodevalancheStudioRunDiffInspection(target)
    if (generation !== inspectionGeneration.current) return
    if (result.status === "ready") {
      setInspectionDiff(result.diff)
      setInspectionPaths(result.changedPaths)
      setInspectionStatus("ready")
    } else if (result.status === "failed") {
      setInspectionStatus(result.reason === "timeout" ? "timeout" : "failed")
    } else {
      setInspectionStatus("unavailable")
    }
  }

  function changeInspectionOpen(nextOpen: boolean) {
    setInspectionOpen(nextOpen)
    if (!nextOpen) {
      inspectionGeneration.current += 1
      setInspectionStatus("idle")
      setInspectionDiff(null)
      setInspectionPaths([])
    }
  }

  return (
    <div data-testid="codevalanche-response-timeline-changes" data-run-id={part.runId || undefined}>
      <TimelineSurface tone={tone} align="center">
        <div className={TIMELINE_ROW_BODY_CLASS}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <FileDiff className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" aria-hidden="true" />
            <p className={`min-w-0 ${CHAT_TITLE_CLASS}`}>
              {part.title}
            </p>
            {part.changedPaths.length > 0 ? <span className={TIMELINE_STATUS_BADGE_CLASS}>{fileLabel}</span> : null}
            {part.addedLineCount > 0 ? (
              <span className="text-platform-caption font-semibold leading-[1.5] tabular-nums text-[var(--cv-success)]">+{part.addedLineCount}</span>
            ) : null}
            {part.deletedLineCount > 0 ? (
              <span className="text-platform-caption font-semibold leading-[1.5] tabular-nums text-[var(--cv-danger)]">-{part.deletedLineCount}</span>
            ) : null}
            {part.statusLabel ? (
              <span className="rounded-full bg-transparent px-1 text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg-muted)]">
                {part.statusLabel}
              </span>
            ) : null}
          </div>
          {part.changedPaths.length > 0 ? (
            <ul data-testid="codevalanche-response-timeline-changes-file-summary" className="mt-1 flex min-w-0 flex-wrap gap-x-2 gap-y-0">
              {part.changedPaths.slice(0, 3).map((path) => (
                <li key={path} className={`max-w-full truncate font-mono ${CHAT_META_CLASS}`} title={path}>
                  {path}
                </li>
              ))}
              {part.changedPaths.length > 3 ? (
                <li className={`shrink-0 ${CHAT_META_CLASS}`}>
                  +{part.changedPaths.length - 3}
                </li>
              ) : null}
            </ul>
          ) : null}
          {fileSafety.summary.length > 0 ? (
            <p
              data-testid="codevalanche-response-timeline-changes-file-safety"
              className={`mt-1 min-w-0 truncate ${CHAT_META_CLASS} text-[var(--cv-warning)]`}
              title={fileSafety.summary.join(" · ")}
            >
              {fileSafety.summary.join(" · ")}
            </p>
          ) : null}
        </div>

        <div className={`flex flex-wrap items-center gap-2 ${TIMELINE_ROW_ACTIONS_CLASS}`}>
          {hasDetails ? (
            <TimelineButton
              ariaExpanded={open}
              ariaControls={detailsId}
              onClick={() => setOpenOverride(!open)}
            >
              <ChevronDown className={`size-[var(--cv-icon)] transition-transform ${open ? "rotate-180" : ""}`} />
              {studioT("studio.runCard.changes.details")}
            </TimelineButton>
          ) : null}
          {canInspect ? (
            <TimelineButton
              ariaHasPopup="dialog"
              onClick={() => void inspectChanges()}
            >
              {studioT("studio.runCard.changes.view")}
            </TimelineButton>
          ) : null}
        </div>
      </TimelineSurface>

      {open ? (
        <div id={detailsId} data-testid="codevalanche-response-timeline-changes-details-content" className="mt-2 space-y-2">
          {part.changedPaths.length > 0 ? (
            <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
              {part.changedPaths.map((path) => (
                <li key={path} className={`max-w-full truncate font-mono ${CHAT_META_CLASS}`} title={path}>
                  {path}
                </li>
              ))}
            </ul>
          ) : null}
          {fileSafety.lines.length > 0 ? (
            <ul data-testid="codevalanche-response-timeline-changes-file-safety-details" className="space-y-1">
              {fileSafety.lines.map((line) => (
                <li key={line.id} className={`min-w-0 ${CHAT_META_CLASS}`}>
                  <span className="break-all font-mono">{line.path}</span>{" "}
                  <span className="text-[var(--cv-fg-muted)]">{line.text}</span>
                  {line.restoreCommand ? (
                    <>
                      {" "}
                      <code className="break-all font-mono text-[var(--codevalanche-neutral-700)]">{line.restoreCommand}</code>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {part.overlapNotice ? (
            <p className={`${CHAT_META_CLASS} text-[var(--cv-warning)]`}>
              {part.overlapNotice} {studioT("studio.runCard.changes.pathsShared")}
            </p>
          ) : null}
          {part.proofClaims.length > 0 ? (
            <ul className="space-y-1">
              {part.proofClaims.map((claim) => (
                <li key={claim.id} className={`flex items-start gap-2 ${CHAT_META_CLASS}`}>
                  <span className="flex h-[1lh] shrink-0 items-center"><span className={`size-1.5 rounded-full ${getClaimDotClass(claim.status, claim.waived)}`} /></span>
                  <span className="min-w-0">
                    {claim.label}
                    {claim.note ? <span className="text-[var(--cv-fg-muted)]"> - {claim.note}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {part.diffHunks.length > 0 ? (
            <div data-diff-group className="space-y-2" aria-label={studioT("studio.runCard.changes.hunksRegion")}>
              {part.diffHunks.map((hunk) => (
                <section
                  key={hunk.id}
                  data-testid="studio-review-hunk"
                  data-hunk-id={hunk.id}
                  aria-label={`${hunk.path} ${hunk.header}`}
                  className="overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2">
                    <span className="max-w-full truncate font-mono text-platform-caption font-semibold leading-[1.5] text-[var(--codevalanche-neutral-700)]">
                      {hunk.path}
                    </span>
                    <span className="font-mono text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
                      {hunk.header}
                    </span>
                  </div>
                  <CodevalancheStudioDiff path={hunk.path} header={hunk.header} lines={hunk.lines} copyText={part.truncationNotice ? null : part.diffPreview} truncated={Boolean(part.truncationNotice)} />
                </section>
              ))}
            </div>
          ) : part.diffPreview ? (
            <CodevalancheStudioDiff patch={part.diffPreview} truncated={Boolean(part.truncationNotice)} />
          ) : null}
          {part.truncationNotice ? (
            <p role="status" className={`${CHAT_META_CLASS} text-[var(--cv-warning)]`}>
              {part.truncationNotice}
            </p>
          ) : null}
        </div>
      ) : null}

      <Dialog open={inspectionOpen} onOpenChange={changeInspectionOpen}>
        <DialogContent
          closeLabel={studioT("studio.core.close")}
          className="flex max-h-[85vh] w-[min(56rem,calc(100vw-2rem))] max-w-[min(56rem,calc(100vw-2rem))] flex-col gap-4 overflow-hidden"
        >
          <DialogHeader>
            <DialogTitle>{part.title}</DialogTitle>
            <DialogDescription>
              {inspectionStatus === "loading"
                ? studioT("studio.runCard.changes.loading")
                : inspectionStatus === "unavailable" || inspectionStatus === "failed" || inspectionStatus === "timeout"
                  ? studioT("studio.runCard.changes.inspectUnavailable")
                  : inspectionStatus === "ready"
                    ? fileLabel
                    : ""}
            </DialogDescription>
          </DialogHeader>
          {/* The engine did not answer (28 Nov 2026): asking again can help,
              so the same Retry the git panels offer. */}
          {inspectionStatus === "failed" || inspectionStatus === "timeout" ? (
            <ErrorState
              presentation="panel"
              className="px-0 py-0"
              testId="codevalanche-response-timeline-changes-inspection-error"
              message={studioT(inspectionStatus === "timeout" ? "studio.failure.appBusy" : "studio.runCard.changes.inspectUnavailable")}
              retryLabel={studioT("studio.core.retry")}
              onRetry={() => void inspectChanges()}
            />
          ) : null}
          {inspectionStatus === "ready" && inspectionDiff ? (
            <div className="min-h-0 space-y-2 overflow-auto">
              {inspectionPaths.length > 0 ? (
                <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
                  {inspectionPaths.map((path) => (
                    <li key={path} className={`max-w-full truncate font-mono ${CHAT_META_CLASS}`} title={path}>
                      {path}
                    </li>
                  ))}
                </ul>
              ) : null}
              <pre
                data-testid="codevalanche-response-timeline-changes-inspection-diff"
                className="max-h-[min(65vh,760px)] overflow-auto whitespace-pre rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 font-mono text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-700)]"
              >
                {inspectionDiff}
              </pre>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function RunningReviewRow({
  part,
  onReview,
}: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "review" }>
  onReview: () => void
}) {
  return (
    <div className={TIMELINE_LIVE_ROW_CLASS}>
      <FileDiff className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
      {part.fileCount > 0 ? <span className="font-medium text-[var(--cv-fg-secondary)]">{studioT("studio.count.files", { count: part.fileCount })}</span> : null}
      {part.partial ? <span>{studioT("studio.diffStats.unknown", { count: part.partial })}</span> : null}
      {part.addedLineCount > 0 ? <span className="font-semibold text-[var(--cv-success)]">+{part.addedLineCount}</span> : null}
      {part.deletedLineCount > 0 ? <span className="font-semibold text-[var(--cv-danger)]">-{part.deletedLineCount}</span> : null}
      {part.durationLabel ? <span className="tabular-nums text-[var(--cv-fg-muted)]">{part.durationLabel}</span> : null}
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        onClick={onReview}
        className="h-[var(--cv-control-sm)] rounded-full px-2 text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg)] ui-hover-surface"
      >
        {studioT("studio.runCard.review")}
      </Button>
    </div>
  )
}

/**
 * W2-A04: what is holding the turn -- a long-running command, or background
 * work the harness is waiting on.
 *
 * Owner, 9 Oct 2026 ("exactly like Claude"): ONE quiet line in the status
 * line's own muted type -- a small terminal glyph, the sentence truncated to
 * the line (whole in its title), and "Move to preview" as a text link when
 * there is a project to preview. It was a rounded warning card with three
 * pills; the composer's Stop is the one place a run (and the command it holds)
 * is stopped. Nothing here runs on a timer: the bounded hold in the provider
 * ends the TURN, never the user's command.
 */
export function BackgroundWorkRow({
  part,
  pendingAction,
  onRunAction,
  onAction,
}: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "background_work" }>
  pendingAction: string | null
  onRunAction: (key: string, action: () => void | Promise<void>) => void
  onAction: (kind: "move_to_preview") => void | Promise<void>
}) {
  // n10 M0-8: work stopped under a finished run (another account, signed out, an error…) is said as a
  // warning with what to do, in full; as a grey line it read like a clean finish.
  if (part.row.tone === "warning") {
    return (
      // RV1 U3: a line in the history is announced politely (status), not as an alert on every mount.
      <Banner tone="warning" role="status" data-testid="codevalanche-background-work-line" data-background-work-state={part.row.state} data-tone="warning">
        <span className="block">{part.row.label}</span>
        {part.row.closure ? <span className="block">{part.row.closure}</span> : null}
        {part.row.hint ? <span className="block">{part.row.hint}</span> : null}
      </Banner>
    )
  }
  return (
    <div
      data-testid="codevalanche-background-work-line"
      data-background-work-state={part.row.state}
      className={TIMELINE_STATUS_LINE_CLASS}
    >
      <Terminal aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
      <span className="min-w-0 truncate" title={part.row.label}>
        {part.row.label}
      </span>
      {part.row.actions.map((action) => {
        const key = `background_work:${action.kind}`
        return (
          <span key={action.kind} className="flex shrink-0 items-center gap-2">
            <span aria-hidden="true">·</span>
            {/* A text link, not a pill; focus reads as the underline, never a coloured ring. */}
            <Button
              variant="unstyled"
              size="unstyled"
              type="button"
              disabled={Boolean(pendingAction)}
              aria-busy={pendingAction === key}
              onClick={() => onRunAction(key, () => onAction(action.kind))}
              className="cv-text-target rounded-sm text-[var(--cv-fg-secondary)] underline-offset-2 hover:text-[var(--cv-fg)] hover:underline focus-visible:text-[var(--cv-fg)] focus-visible:underline"
            >
              {action.label}
            </Button>
            {pendingAction === key ? <Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" /> : null}
          </span>
        )
      })}
    </div>
  )
}
