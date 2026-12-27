"use client"
import type { ProjectTaskAction } from "../../../lib/generated/contracts/workspace-routes/project-commands.ts"
import { useState } from "react"
import { CircleCheck, CircleDashed, StatusPending, Clock, FileWarning, GitBranch, History, RotateCw, StatusStopped, Warning } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { DecisionButton } from "@/components/ui/decision-surface"
import { EventLine } from "@/components/ui/event-line"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { CodevalancheStudioClosedRequestNotice } from "./CodevalancheStudioClosedRequestNotice.tsx"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { isCodevalancheStudioMissionClosed } from "./codevalancheStudioSidebarCardModel.ts"
import { codevalancheStudioIntentKey, runCodevalancheStudioIntent } from "./codevalancheStudioCoordinatorIntent.ts"
import { CodevalancheStudioMergeCard } from "./CodevalancheStudioMergeCard.tsx"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import { CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS, codevalancheStudioMergeCard, type MergeCardAction, codevalancheStudioMergeNote } from "./codevalancheStudioMergeCardModel.ts"
import { codevalancheStudioTakenOver } from "./codevalancheStudioDecisionsModel.ts"
import { studioRequestAnchorId, studioTaskDecisionRef } from "./codevalancheStudioRequestAnchor"
import { useCodevalancheAgentLimitReset } from "./useCodevalancheAgentLimitReset.ts"
import { codevalancheStudioQueueReason, codevalancheStudioQueueText } from "./codevalancheStudioQueueReason"
import { codevalancheStudioCheckProblems, codevalancheStudioEvidence, codevalancheStudioFailedCheckRows, isCodevalancheStudioCheckFailed, codevalancheStudioUncheckedTitleKey, formatCodevalancheStudioEvidenceTime, testChangeRows, type EvidenceView } from "./codevalancheStudioEvidenceModel.ts"
import { codevalancheStudioAcceptKey, EvidenceDetails, TestChangeWarning, UncheckedWork, UncheckedWorkProof } from "./CodevalancheStudioUncheckedWork.tsx"
import { CodevalancheStudioAgentRemote } from "./CodevalancheStudioAgentRemote.tsx"
import { codevalancheStudioAgentCopySource } from "./codevalancheStudioAgentCopySource.ts"
import { codevalancheStudioRemoteLine } from "./codevalancheStudioRemoteLine.ts"

type Band = "unverified" | "stopping" | "stopped" | "stoppedAnswering" | "closed" | "queued" | "limit" | "verified" | "sentBack" | "stale" | "checkFailed"

/** Which band an agent's window shows above its composer, if any (SPEC-SINCRONIZARE S7, S9, S10). */
export function codevalancheStudioAgentBand(task: ProjectsOverviewTask | undefined, missionClosed: boolean, currentRunActive = false): Band | null {
  if (!task) return null
  if (task.stopping) return "stopping"
  if (task.stoppedWithCoordinator && missionClosed) return "stopped"
  if (task.ownerStatus?.group === "needs_owner" && !codevalancheStudioTakenOver(task)) {
    if (task.ownerStatus.ownerNeed === "stopped_answering") return "stoppedAnswering"
    if (task.ownerStatus.ownerNeed === "accept_or_send_back") return "unverified"
  }
  // The engine says whether it waits on the owner: work the Coordinator accepted, whose proof reads thin today, does not.
  if (!task.ownerStatus && task.state === "done_not_verified" && task.check?.outcome === "unable") return "unverified"
  if (task.closedBy && !task.activeAssignment) return "closed"
  if (task.waitingForLimit) return "limit"
  if (task.state === "queued") return "queued"
  // n10 U1b.4: a check the agent's later work made stale takes the mark's place, with why.
  if (task.check?.verification === "stale" && task.state !== "working") return currentRunActive ? null : "stale"
  // The loop closing (SPEC-SINCRONIZARE S9): its result reached the coordinator, which verified it or sent it back.
  if (task.state === "verified") return currentRunActive ? null : "verified"
  if (task.state === "working" && task.check?.outcome === "failed") return "sentBack"
  if (task.ownerStatus?.group === "to_check" && !task.verifierOf && isCodevalancheStudioCheckFailed(task.check)) return currentRunActive ? null : "checkFailed"
  // A result that only reached the coordinator takes no row of its own (Maintainer, 13 Nov 2026): the coordinator's side shows it.
  return null
}

const LOOP_LINE = { verified: <CircleCheck />, sentBack: <RotateCw /> } as const

/**
 * The one band above an agent's composer, each with the one thing to do about it:
 * the coordinator could not verify it ("Accept as is", the only place for it), the
 * coordinator is off so the agent stopped too ("Start the coordinator"), or it was
 * ended ("Reopen"; writing a message reopens it as well, and the coordinator gets a
 * line). Waiting its turn or for the AI's limit is a grey line: it goes on by itself,
 * and Stop leaves it out. Nothing in the coordinator's own conversation, nothing outside a project.
 * The same in every pane (execuție 36, Neon Coordonator 1): beside the coordinator's chat
 * and in the agent's own window, which has only the light coordinator (its task list).
 */
export function CodevalancheStudioAgentBands(input: { conversationId?: string; className?: string; currentRunActive?: boolean }) {
  const surface = useCodevalancheStudioAgentWindowCoordinator(), { t } = useCodevalancheStudioLocalization()
  const own = !!surface && !!input.conversationId && input.conversationId !== surface.conversationId
  const task = own ? surface?.overview?.tasks?.find(item => item.conversationId === input.conversationId) : undefined
  const bands = <><CodevalancheStudioClosedRequestNotice conversationId={input.conversationId} className={`${input.className ?? ""} mb-2`} /><CodevalancheStudioAgentBandsFor {...input} /></>
  // n10 H3.4: its turn runs without a snapshot (a folder too large, or held by another turn).
  // A grey line, nothing to do: the turn goes on as in the agent's own CLI.
  const noUndo = !!task && task.snapshot === "none" && task.activeAssignment
  // n10 F4: what its last turn read looked like instructions for it. A signal only: nothing was stopped.
  const hidden = (task?.injectionSignals ?? []).slice(0, HIDDEN_SHOWN)
  // It works in the project folder with others: a file two of them wrote may have lost one's change.
  const shared = task?.sharedFiles ?? []
  const copySource = codevalancheStudioAgentCopySource(task?.worktreeSource)
  if (!copySource && !noUndo && !task?.noVerifier && shared.length === 0 && hidden.length === 0) return bands
  return <>{bands}<div className={`${input.className ?? ""} pb-2 space-y-1`}>
    {copySource && <EventLine data-testid="agent-copy-source" icon={<GitBranch />}>
      <span title={copySource.full}>{t(copySource.label)}{copySource.branch && <> · <bdi dir="ltr">{copySource.branch}</bdi></>} · {t(copySource.detail)}</span>
      {copySource.skippedLinks && <>
        {" · "}{t("studio.coordinator.copySource.skippedLinks", { count: copySource.skippedLinks.count })}
        {" · "}<bdi dir="ltr">{copySource.skippedLinks.paths.join(", ")}</bdi>
      </>}
    </EventLine>}
    {task?.noVerifier && <EventLine data-testid="agent-no-verifier" icon={<Warning />}>{t("studio.coordinator.evidence.noVerifier")}</EventLine>}
    {noUndo && <EventLine data-testid="agent-no-undo" icon={<History />}>{t("studio.coordinator.band.noUndo")}</EventLine>}
    {shared.map(other => <EventLine key={other.agentId} data-testid="agent-shared-files" icon={<Warning />}>
      <span title={other.files.join("\n")}>{t("studio.coordinator.band.sharedFiles", { agent: other.title, files: sharedFilesShown(other.files) })}</span>
    </EventLine>)}
    {hidden.map(signal => <EventLine key={signal.path} data-testid="agent-hidden-instruction" icon={<FileWarning />}>
      {signal.path === HIDDEN_IN_ANSWER ? t("studio.coordinator.band.hiddenInstructionAnswer") : t("studio.coordinator.band.hiddenInstruction", { file: signal.path })}
    </EventLine>)}
  </div></>
}

/** The engine's name for the agent's own answer in a signal (`injection::ANSWER_PATH`). */
const HIDDEN_IN_ANSWER = "(its answer)"
const HIDDEN_SHOWN = 3
const SHARED_SHOWN = 3

/** The first files of a warning; the rest are counted, and all of them are in its title. */
function sharedFilesShown(files: readonly string[]): string {
  const more = files.length - SHARED_SHOWN
  return files.slice(0, SHARED_SHOWN).join(", ") + (more > 0 ? ` +${more}` : "")
}

type BandTaskRequestFeedback =
  | { phase: "pending"; scope: string }
  | { phase: "failed"; scope: string; band: Band }

function CodevalancheStudioAgentBandsFor(input: { conversationId?: string; className?: string; currentRunActive?: boolean }) {
  const surface = useCodevalancheStudioAgentWindowCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [actionState, setActionState] = useState<BandTaskRequestFeedback | null>(null)
  const own = !!surface && !!input.conversationId && input.conversationId !== surface.conversationId
  const task = own ? surface?.overview?.tasks?.find(item => item.conversationId === input.conversationId) : undefined
  // Its AI's own reset time, when that provider reports one (never invented).
  const reset = useCodevalancheAgentLimitReset({
    assignmentId: task?.assignmentId ?? null,
    modelId: task?.modelId,
    enabled: !!task?.waitingForLimit,
    translate: t as Parameters<typeof useCodevalancheAgentLimitReset>[0]["translate"],
  })
  if (!surface || !own) return null
  // A direct owner's run stays observational Idle in Missions. Its own scoped
  // runtime activity, including while Overview still has the last answer,
  // prevents that previous result's terminal notice from describing new work.
  const band = codevalancheStudioAgentBand(task, isCodevalancheStudioMissionClosed(surface.summary), input.currentRunActive === true)
  // The coordinator's merge of this agent's work (n10 U1a): its card while it asks the owner, else its line.
  const mergeLine = task && (codevalancheStudioMergeCard(task) || codevalancheStudioRemoteLine(task.remote).length) ? <>
    <CodevalancheStudioAgentRemote remote={task.remote} t={t} />
    {codevalancheStudioMergeCard(task) ? <CodevalancheStudioAgentMerge task={task} /> : null}
  </> : null
  if (!task || !band) return mergeLine ? <div className={input.className}>{mergeLine}</div> : null
  if (band === "stopping") return <div className={input.className}>{mergeLine}
    <EventLine data-testid="agent-band" data-band={band} icon={<Clock />}>{t(task.stopUnconfirmed ? "studio.coordinator.why.stopUnconfirmed" : "studio.run.retryStopping")}</EventLine>
  </div>
  // n10 U1b.1/U1b.4/U1b.7: with the app's evidence, the mark is one row with how it was checked and when.
  const evidence = band === "verified" || band === "stale" || band === "unverified" ? codevalancheStudioEvidence(task.check, key => t(key as never)) : null
  if (evidence && (band === "verified" || band === "stale")) return <div className={`${input.className ?? ""} pb-2`}>{mergeLine}
    <CodevalancheStudioEvidenceRow evidence={evidence} verifier={task.check?.evidence?.verifier} /></div>
  if (band === "stale") return mergeLine ? <div className={input.className}>{mergeLine}</div> : null
  const warningRows = band === "sentBack" || band === "unverified" || band === "checkFailed" ? testChangeRows(task.check, key => t(key as never)) : []
  const warning = warningRows.length ? <TestChangeWarning rows={warningRows} /> : null
  if (band === "verified" || band === "sentBack") {
    const check = task.check, note = check?.note?.trim()
    const sentence = band === "verified" ? typeof check?.tests === "number" ? t("studio.coordinator.band.verified", { count: check.tests }) : t("studio.coordinator.band.verifiedPlain")
        : note ? t("studio.coordinator.band.sentBackNote", { round: check?.round ?? 2, note }) : t("studio.coordinator.band.sentBack", { round: check?.round ?? 2 })
    return <div className={`${input.className ?? ""} pb-2`}>{mergeLine}
      <EventLine data-testid="agent-band" data-band={band} tone={band === "verified" ? "success" : "neutral"} icon={LOOP_LINE[band]}>{sentence}</EventLine>
      {warning}
    </div>
  }
  if (band === "checkFailed") {
    const note = task.check?.note?.trim(), problems = codevalancheStudioCheckProblems(task.check), proof = codevalancheStudioFailedCheckRows(task.check, key => t(key as never))
    return <div className={`${input.className ?? ""} pb-2`}>{mergeLine}
      <EventLine data-testid="agent-band" data-band={band} tone="warning" icon={<Warning />}
        action={proof.length ? <EvidenceDetails rows={proof} verifier={task.check?.evidence?.verifier} /> : undefined}>
        {t("studio.coordinator.evidence.failedTitle")}{note ? <> · <bdi>{note}</bdi></> : null}</EventLine>
      {problems.length ? <ul data-testid="agent-check-problems" className="cv-decision-detail list-disc ps-5 text-[var(--cv-fg-secondary)]">{problems.map(problem => <li key={problem}><bdi>{problem}</bdi></li>)}</ul> : null}
      {warning}
    </div>
  }
  const actionScope = JSON.stringify([surface.workspaceId, surface.conversationId, input.conversationId, task.assignmentId, task.assignmentRevision])
  const busy = actionState?.scope === actionScope && actionState.phase === "pending"
  const act = async (run: () => Promise<unknown>) => {
    if (busy) return
    const pending = { phase: "pending", scope: actionScope } as const
    setActionState(pending)
    try {
      await run()
      surface.refresh()
      setActionState(previous => previous === pending ? null : previous)
    } catch {
      setActionState(previous => previous === pending ? { phase: "failed", scope: actionScope, band } : previous)
    }
  }
  // One click = one intent: pressing again after a failed request of the same revision reuses its requestId.
  const taskAction = (taskAction: ProjectTaskAction) => runCodevalancheStudioIntent(
    codevalancheStudioIntentKey({ workspaceId: surface.workspaceId, assignmentId: task.assignmentId, revision: task.assignmentRevision, action: taskAction }),
    requestId => requestCodevalancheStudioProjectsAction(surface.workspaceId, {
      action: "task", taskAction, assignmentId: task.assignmentId, expectedTaskRevision: task.assignmentRevision, requestId }))
  const button = (label: string, onClick: () => Promise<unknown>, testId: string, primary = false) =>
    <DecisionButton variant={primary ? "default" : "outline"} data-testid={testId} aria-busy={busy || undefined} onClick={() => void act(onClick)}>{label}</DecisionButton>
  const failure = actionState?.scope === actionScope && actionState.phase === "failed" && actionState.band === band
  if (band === "queued" || band === "limit") return <div className={`${input.className ?? ""} pb-2`}>{mergeLine}
    <EventLine data-testid="agent-band" data-band={band} data-queue={band === "queued" ? codevalancheStudioQueueReason(task) ?? undefined : undefined} icon={band === "limit" ? <Clock /> : <CircleDashed />}
      action={button(t("studio.decisions.stop"), () => taskAction("stop"), "agent-band-stop")}>
      {band === "limit" ? reset ? t("studio.coordinator.band.limitAt", { reset }) : t("studio.coordinator.band.limit")
        : task.pausedWithProject ? t("studio.coordinator.pause.row") : codevalancheStudioQueueText(task, (key, values) => t(key as never, values as never))}
      {failure ? <span role="alert"> · {t("studio.coordinator.band.failed")}</span> : null}</EventLine>
  </div>
  const decisionId = (need: string) => studioRequestAnchorId(studioTaskDecisionRef(task.assignmentId, need))

  let banner
  if (band === "unverified") {
    banner = <CodevalancheStudioDecisionCard id={decisionId("accept_or_send_back")} placement="conversation"
      data-testid="agent-band" data-band={band} data-tone="warning" role="alert" icon={<StatusPending />}
      title={t(codevalancheStudioUncheckedTitleKey(task.check))} waiting={t("studio.core.runningQuestionPending")}>
      <UncheckedWork check={task.check} separate={Boolean(task.worktreePath)} failure={failure ? t("studio.coordinator.band.failed") : null} />
      <div className="cv-decision-actions">
        {button(t(codevalancheStudioAcceptKey(task.check)), () => taskAction("accept_as_is"), "agent-band-accept", true)}
        {task.ownerStatus?.ownerNeed === "accept_or_send_back" ? button(t("studio.decisions.sendBack"), () => taskAction("reopen"), "agent-band-send-back") : null}
        <UncheckedWorkProof check={task.check} repeat={button(t("studio.coordinator.evidence.repeat"), () => taskAction("repeat_check"), "agent-check-repeat")} />
      </div>
    </CodevalancheStudioDecisionCard>
  } else if (band === "stoppedAnswering") {
    banner = <Banner id={decisionId("stopped_answering")} data-testid="agent-band" data-band={band} tone="warning" icon={<StatusStopped className="size-4" />} actionPlacement="end"
      action={<>
        {button(t("studio.decisions.restart"), () => taskAction("reopen"), "agent-band-restart", true)}
        {button(t("studio.decisions.stop"), () => taskAction("stop"), "agent-band-stop")}
      </>}>
      {failure ? t("studio.coordinator.band.failed") : t("studio.decisions.stoppedAnswering")}
    </Banner>
  } else if (band === "stopped") {
    banner = <Banner data-testid="agent-band" data-band={band} tone="neutral" icon={<StatusStopped className="size-4" />} actionPlacement="end"
      action={button(t("studio.coordinator.band.startCoordinator"), () => requestCodevalancheStudioProjectsAction(surface.workspaceId, { action: "reopen_mission" }), "agent-band-start")}>
      {failure ? t("studio.hub.project.coordinatorOnFailed") : t("studio.coordinator.band.stopped")}
    </Banner>
  } else {
    banner = <Banner data-testid="agent-band" data-band={band} tone="info" icon={<CircleCheck className="size-4" />} actionPlacement="end"
      title={t(task.closedBy === "owner" ? "studio.coordinator.band.closedByYou" : "studio.coordinator.band.closedByCoordinator")}
      // B4: one atomic call; the engine itself tells the Coordinator ("you reopened"). A separate note first
      // advanced the revision and made Reopen always refused (409).
      action={button(t("studio.coordinator.band.reopen"), () => taskAction("reopen"), "agent-band-reopen")}>
      {failure ? t("studio.coordinator.band.failed") : task.closedBy === "owner" && task.worktreePath && task.check?.outcome !== "passed"
        ? t("studio.coordinator.decision.acceptCopy") : t("studio.coordinator.band.closedHint")}
    </Banner>
  }
  return <div className={`${input.className ?? ""} pb-2`}>{mergeLine}{banner}</div>
}

const EVIDENCE_ICON = { stale: <Warning />, legacy: <History /> } as const

/**
 * n10 U1b.1: the mark with how it was checked and when; its whole evidence (covers, the command,
 * the exit code, the files, the output's end) opens in the agent card's own detail popover
 * (AnchoredPopover + PropertyList, as the composer's annotation chips), never a new pattern.
 */
function CodevalancheStudioEvidenceRow(input: { evidence: EvidenceView; verifier?: string | null; testId?: string }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { evidence } = input
  const passing = evidence.kind !== "stale"
  const how = t(evidence.line.key as never, evidence.line.values)
  const sentence = passing ? t("studio.coordinator.evidence.verified", { how }) : how
  const details = evidence.rows.length ? <EvidenceDetails rows={evidence.rows} verifier={input.verifier} /> : null
  const time = formatCodevalancheStudioEvidenceTime(evidence.atMs, (translator as { formattingLocale?: string }).formattingLocale)
  return <><EventLine data-testid={input.testId ?? "agent-evidence"} data-kind={evidence.kind} tone={evidence.kind === "stale" ? "warning" : evidence.kind === "legacy" ? "neutral" : "success"}
    icon={evidence.kind === "stale" || evidence.kind === "legacy" ? EVIDENCE_ICON[evidence.kind] : <CircleCheck />} time={time} action={details}>
    {sentence}
    {evidence.skippedTests ? <span data-testid="agent-evidence-skipped"> · {t(evidence.skippedTests.key as never, evidence.skippedTests.values)}</span> : null}
    {evidence.changedTests ? <span data-testid="agent-evidence-changed-tests"> · {t("studio.coordinator.evidence.changedTests", { count: evidence.changedTests })}</span> : null}
  </EventLine>
  {evidence.testWarning && <TestChangeWarning />}</>
}

/**
 * The merge's card or line above the agent's composer (n10 U1a; "Undo merge" since 1.1.69.2).
 * A refused action says why in place of its sentence and changes nothing; the engine's next
 * state replaces the card, so a choice is always followed by what happened (U1a.3).
 */
function CodevalancheStudioAgentMerge(input: { task: ProjectsOverviewTask }) {
  const surface = useCodevalancheStudioAgentWindowCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<{ key: string; action: string } | null>(null)
  const spec = codevalancheStudioMergeCard(input.task)
  if (!surface || !spec) return null
  const act = async (action: MergeCardAction) => {
    if (busy) return
    setBusy(true); setFailed(null)
    try {
      await requestCodevalancheStudioProjectsAction(surface.workspaceId, { action: "task", taskAction: action.taskAction, assignmentId: input.task.assignmentId, note: codevalancheStudioMergeNote(input.task.merge),
        expectedTaskRevision: input.task.assignmentRevision, requestId: crypto.randomUUID() })
      surface.refresh()
    } catch { setFailed({ key: spec.key, action: action.taskAction }) } finally { setBusy(false) }
  }
  const failure = failed?.key === spec.key ? failed.action === "merge_undo" ? t("studio.coordinator.band.mergeUndoUnavailable") : t("studio.coordinator.band.failed") : null
  const need = input.task.ownerStatus?.ownerNeed
  const id = need && (CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS as readonly string[]).includes(need)
    ? studioRequestAnchorId(studioTaskDecisionRef(input.task.assignmentId, need)) : undefined
  return <div className="pb-2"><CodevalancheStudioMergeCard spec={spec} shown={{ assignmentId: input.task.assignmentId, version: codevalancheStudioMergeNote(input.task.merge), changed: input.task.merge?.heldChanged }} t={t as never} onAction={action => void act(action)} busy={busy} failure={failure}
    id={id} failureTestId={failed?.action === "merge_undo" ? "agent-merge-undo-unavailable" : undefined} testId="agent-merge" state={input.task.merge?.state} /></div>
}
