"use client"
import type { MouseEvent, ReactNode } from "react"
import { CalendarClock, CircleHelp, CirclePause, RefreshCw, ShieldAlert } from "@/components/ui/icons"
import { DecisionButton } from "@/components/ui/decision-surface"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import { buildCodevalancheStudioWakeGaveUpCard, type CodevalancheStudioWakeGaveUpOwnerCard } from "./codevalancheStudioWakeGaveUpCardModel"
import { studioRunDecisionRef } from "./codevalancheStudioRequestAnchor"
import type { RoutineProposalCard } from "./codevalancheStudioRoutineProposalModel"
import { CODEVALANCHE_STUDIO_SETTLE_VERDICTS, type OwnerActionWhat, type OwnerApprovalCardSpec, type OwnerApprovalText, type OwnerUnknownActionCardSpec } from "./codevalancheStudioOwnerApprovalsModel"

type Translate = (key: string, values?: Record<string, string | number>) => string

/** What leaves, exactly as the app recorded it: address, every ref, or the whole command (a harness MCP tool as server · tool
 * and its arguments, RV1 A6); and the folder it runs in, whole (RV1 A1). */
function What({ what, t }: { what: OwnerActionWhat; t: Translate }) {
  return <>
    {what.pushUrl ? <span className="block [overflow-wrap:anywhere]" data-testid="owner-approval-to">{t("studio.coordinator.approvalCard.pushTo", { url: what.pushUrl })}</span> : null}
    {what.refs.length + what.deletes.length ? <ul className="cv-sb-decision-members" data-testid="owner-approval-refs">
      {what.refs.map(ref => <li key={ref} dir="ltr" className="font-mono [overflow-wrap:anywhere]" data-testid="owner-approval-ref">{ref}</li>)}
      {what.deletes.map(ref => <li key={`-${ref}`} data-testid="owner-approval-ref-delete">{t("studio.coordinator.approvalCard.refDelete", { destination: ref })}</li>)}
    </ul> : null}
    {what.remote ? <span className="block [overflow-wrap:anywhere]" data-testid="owner-approval-remote">{t("studio.coordinator.approvalCard.pushTo", { url: what.remote })}</span> : null}
    {what.hook === "unreadable" ? <span className="block" data-testid="owner-approval-hook">{t("studio.coordinator.approvalCard.prePushHookUnreadable")}</span>
      : what.hook ? <span className="block [overflow-wrap:anywhere]" data-testid="owner-approval-hook">
        {t("studio.coordinator.approvalCard.prePushHook", { path: "\u0000" }).split("\u0000").flatMap((part, index) =>
          index ? [<bdi key={index} dir="ltr" className="font-mono">{(what.hook as { path: string }).path}</bdi>, part] : [part])}
      </span> : null}
    {what.remoteAddresses.length ? <ul className="cv-sb-decision-members" data-testid="owner-approval-remote-addresses">
      {what.remoteAddresses.map((line, index) => line === null
        ? <li key={index} data-testid="owner-approval-remote-address" data-unreadable="true">{t("studio.coordinator.approvalCard.addressUnreadable")}</li>
        : <li key={index} dir="ltr" className="font-mono [overflow-wrap:anywhere]" data-testid="owner-approval-remote-address">{line}</li>)}
    </ul> : null}
    {what.call ? <>
      <p className="cv-sb-decision-command" dir="ltr" data-testid="owner-approval-tool">{[what.call.server, what.call.tool].filter(Boolean).join(" · ")}</p>
      {what.call.arguments?.length ? <ul className="cv-sb-decision-members" data-testid="owner-approval-arguments">
        {what.call.arguments.map((line, index) => <li key={index} dir="ltr" className="font-mono whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="owner-approval-argument">{line}</li>)}
      </ul> : null}
      {what.call.arguments === null ? <>
        {what.call.question ? <span className="block" data-testid="owner-approval-question">
          <span className="block">{t("studio.coordinator.approvalCard.toolQuestion")}</span>
          <q className="block whitespace-pre-wrap italic [overflow-wrap:anywhere]">{what.call.question}</q>
        </span> : null}
        <span className="block" data-testid="owner-approval-no-arguments">{t("studio.coordinator.approvalCard.noArguments")}</span>
      </> : null}
    </> : what.command ? <p className="cv-sb-decision-command" dir="ltr" data-testid="owner-approval-command">{what.command}</p> : null}
    {what.folder ? <span className="block [overflow-wrap:anywhere]" data-testid="owner-approval-folder">
      {t("studio.coordinator.approvalCard.folder", { folder: "\u0000" }).split("\u0000").flatMap((part, index) =>
        index ? [<bdi key={index} dir="ltr" className="font-mono">{what.folder}</bdi>, part] : [part])}</span> : null}
  </>
}

function Lines({ lines, t }: { lines: OwnerApprovalText[]; t: Translate }) {
  return <>{lines.map(line => <span key={line.key} className="block" data-testid="owner-approval-line">{t(line.key, line.values)}</span>)}</>
}

function Card({ testId, place, kind, requestId, head, icon, source, waiting, children, action }: {
  testId: string; place?: string; kind?: string; requestId?: string; head: string; icon: ReactNode; source?: ReactNode; waiting?: string; children: ReactNode; action: ReactNode
}) {
  return <CodevalancheStudioDecisionCard data-testid={testId} data-decision-place={place} data-kind={kind} data-run-decision-ref={requestId && studioRunDecisionRef("approval", requestId)} title={head} icon={icon} source={source} waiting={waiting}>
    <div className="cv-decision-surface" data-tone="warning">
      <div className="cv-decision-evidence text-platform-caption text-[var(--cv-fg-secondary)]">{children}</div>
      <div className="cv-decision-actions">{action}</div>
    </div>
  </CodevalancheStudioDecisionCard>
}

/** U1a.2 (a): "Yes" approves exactly this action, once; "No" refuses it. */
export function CodevalancheStudioOwnerApprovalCard({ spec, t, onAnswer }: { spec: OwnerApprovalCardSpec; t: Translate; onAnswer: (yes: boolean, result: string) => void }) {
  const yes = t("studio.coordinator.approvalCard.yes"), no = t("studio.coordinator.approvalCard.no")
  return <Card testId="owner-approval" place={spec.key} requestId={spec.requestId} head={t(spec.title.key, spec.title.values)} icon={<ShieldAlert />}
    source={t("studio.coordinator.title")} waiting={t("studio.core.waitingForYourApproval")} action={<>
    <DecisionButton data-answer="yes" onClick={() => onAnswer(true, t("studio.coordinator.approvalCard.approved"))}>{yes}</DecisionButton>
    <DecisionButton variant="outline" data-answer="no" onClick={() => onAnswer(false, t("studio.coordinator.approvalCard.refused"))}>{no}</DecisionButton>
  </>}>
    <What what={spec.what} t={t} />
    <Lines lines={spec.lines} t={t} />
  </Card>
}

/**
 * n10 I3 (Maintainer A4): the Coordinator's scheduled-task proposal: its title, the exact text it will run, the schedule
 * in Automations' own words and the next 3 runs in local time. "Yes" lets the engine create it in Automations.
 */
export function CodevalancheStudioRoutineProposalCard({ card, t, schedule, runs, onAnswer }: { card: RoutineProposalCard; t: Translate; schedule: string
  runs: { iso: string; label: string }[]; onAnswer: (yes: boolean, result: string) => void }) {
  return <Card testId="routine-proposal" place={card.key} requestId={card.requestId} head={card.title} icon={<CalendarClock />}
    source={t("studio.coordinator.title")} waiting={t("studio.core.waitingForYourApproval")} action={<>
    <DecisionButton data-answer="yes" onClick={() => onAnswer(true, t("studio.coordinator.approvalCard.approved"))}>{t("studio.coordinator.approvalCard.yes")}</DecisionButton>
    <DecisionButton variant="outline" data-answer="no" onClick={() => onAnswer(false, t("studio.coordinator.approvalCard.refused"))}>{t("studio.coordinator.approvalCard.no")}</DecisionButton>
  </>}>
    <p className="cv-sb-decision-command" data-testid="routine-proposal-prompt">{card.prompt}</p>
    <span className="block" data-testid="routine-proposal-schedule">{schedule}</span>
    {runs.length ? <>
      <span className="block">{t("studio.coordinator.routineCard.nextRuns")}</span>
      <ul className="cv-sb-decision-members cv-sb-routine-runs">{runs.map(run => <li key={run.iso} data-testid="routine-proposal-run"><time dateTime={run.iso}>{run.label}</time></li>)}</ul>
    </> : null}
    <span className="block" data-testid="owner-approval-line">{t("studio.coordinator.routineCard.where")}</span>
    <span className="block" data-testid="owner-approval-line">{t("studio.coordinator.routineCard.late")}</span>
  </Card>
}

/** U1a.2 (h), K7.10: the owner says what happened; the app does not repeat it until then. */
export function CodevalancheStudioOwnerUnknownActionCard({ spec, t, onSettle }: { spec: OwnerUnknownActionCardSpec; t: Translate; onSettle: (verdict: string, result: string) => void }) {
  return <Card testId="owner-unknown-action" place={spec.key} head={t(spec.title.key, spec.title.values)} icon={<CircleHelp />}
    waiting={t("studio.core.runningQuestionPending")} action={<>
    {CODEVALANCHE_STUDIO_SETTLE_VERDICTS.map((choice, index) => <DecisionButton key={choice.verdict} variant={index === 0 ? "default" : "outline"}
      data-verdict={choice.verdict} onClick={() => onSettle(choice.verdict, t(choice.label))}>{t(choice.label)}</DecisionButton>)}
  </>}>
    <What what={spec.what} t={t} />
    <Lines lines={spec.lines} t={t} />
  </Card>
}

/**
 * n10 A3 UI 0002: the coordinator's updates did not get through (3 failed wakes, or a start refused for
 * good). "Try again" sends them again with the settings of now; the coordinator's own link is offered when
 * the project has one. A message one agent may not have got is shown the same way. There is no "dismiss": it would drop updates the coordinator never got.
 */
export function CodevalancheStudioOwnerWakeCard({ card, t, coordinatorHref, onOpenCoordinator, onRetry }: { card: CodevalancheStudioWakeGaveUpOwnerCard; t: Translate
  coordinatorHref: string | null; onOpenCoordinator: (event: MouseEvent<HTMLAnchorElement>) => void; onRetry: (result: string, title: string) => void }) {
  const spec = buildCodevalancheStudioWakeGaveUpCard(card), retry = t("studio.core.tryAgain")
  const coordinator = t("studio.coordinator.title")
  const source = coordinatorHref ? <a className={PLATFORM_FOCUS_RING_INSET_CLASS} href={coordinatorHref} data-testid="owner-wake-open-coordinator"
    aria-label={t("studio.coordinator.fromBox.openCoordinator")} onClick={onOpenCoordinator}>{coordinator}</a> : coordinator
  return <Card testId="owner-wake-card" kind={spec.kind} head={spec.title} icon={spec.kind === "wake_refused" ? <CirclePause /> : <RefreshCw />} source={source} action={
    <DecisionButton data-testid="owner-wake-retry" onClick={() => onRetry(retry, spec.title)}>{retry}</DecisionButton>
  }>
    <span className="block">{spec.body}</span>
    {card.message ? <q className="block whitespace-pre-wrap italic [overflow-wrap:anywhere]" dir="auto" data-testid="owner-wake-words">{card.message.words}</q> : null}
    {card.from?.length ? <ul className="cv-sb-decision-members" data-testid="owner-wake-from">{card.from.map((agent, index) => <li key={index} dir="auto">{agent}</li>)}</ul> : null}
  </Card>
}
