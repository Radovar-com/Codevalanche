"use client"
import Link from "next/link"
import type { ReactNode } from "react"
import { Warning } from "@/components/ui/icons"
import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { EventLine } from "@/components/ui/event-line"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { codevalancheStudioSubmoduleNote, codevalancheStudioCheckProblems, codevalancheStudioEvidence, codevalancheStudioFailedCheckRows, testChangeRows, type EvidenceView } from "./codevalancheStudioEvidenceModel.ts"

type WorkCheck = ProjectsOverviewTask["check"]

/** Work whose check could not be made, or that was sent back as often as it may, is accepted with that limit. */
const limited = (check: WorkCheck) => check?.outcome === "unable" || check?.correctionsEnded === true

export const codevalancheStudioAcceptKey = (check: WorkCheck) =>
  limited(check) ? "studio.coordinator.decision.acceptWithLimit" as const : "studio.coordinator.band.acceptAsIs" as const

/** What the owner reads before accepting work that did not pass: the same in the project's list and in the agent's conversation. */
export function UncheckedWork({ check, failure, separate }: { check: WorkCheck; failure?: string | null; separate: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  const note = check?.note?.trim() ?? ""
  const link = codevalancheStudioSubmoduleNote(note, check?.reason)
  const first = failure || (link ? [t(link.key, link.values), link.review].filter(Boolean).join(" ") : note)
  const problems = codevalancheStudioCheckProblems(check)
  const evidence = codevalancheStudioEvidence(check, key => t(key as never)), warning = testChangeRows(check, key => t(key as never))
  const detail = "cv-decision-detail text-[var(--cv-fg-secondary)]"
  return <>
    {first ? <p className={detail}>{first}</p> : null}
    {problems.length ? <ul data-testid="agent-check-problems" className={`${detail} list-disc ps-5`}>{problems.map(problem => <li key={problem}><bdi>{problem}</bdi></li>)}</ul> : null}
    {check?.correctionsEnded ? <p className={detail} data-testid="agent-corrections-ended">{t("studio.coordinator.evidence.correctionsEnded")}</p> : null}
    {/* n10 U1b.5: two models that did not agree, each with its value. */}
    {evidence?.differ ? <p className={detail} data-testid="agent-evidence-differ">{t(evidence.line.key as never, evidence.line.values)}</p> : null}
    {/* The owner's yes is a decision, not a test: the work stays marked as not verified. */}
    {limited(check) ? <p className={detail} data-testid="agent-stays-unverified">{t("studio.coordinator.decision.staysUnverified")}</p> : null}
    {separate ? <p className={detail} data-testid="agent-accept-copy">{t("studio.coordinator.decision.acceptCopy")}</p> : null}
    {check?.evidence && !check.checking && !check.canRepeat ? <p className={detail} data-testid="agent-check-no-repeat">{t("studio.coordinator.evidence.cannotRepeat")}</p> : null}
    {warning.length ? <TestChangeWarning rows={warning} /> : null}
  </>
}

/** Beside the owner's choices: the check that runs now or can run again, and its proof. */
export function UncheckedWorkProof({ check, repeat }: { check: WorkCheck; repeat: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const proof = codevalancheStudioFailedCheckRows(check, key => t(key as never))
  return <>
    {check?.checking ? <span role="status" data-testid="agent-check-running" className="text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.coordinator.evidence.repeating")}</span>
      : check?.canRepeat ? repeat : null}
    {proof.length ? <EvidenceDetails rows={proof} verifier={check?.evidence?.verifier} inCard /> : null}
  </>
}

/** F10: opens the thread of the agent that checked: beside the Coordinator when it is open, else on its own page. */
function OpenReview({ verifier }: { verifier: string }) {
  const { t } = useCodevalancheStudioLocalization(), surface = useCodevalancheStudioAgentWindowCoordinator(), beside = useCodevalancheStudioCoordinator()
  const target = surface?.overview?.tasks?.find(task => task.assignmentId === verifier)?.conversationId
  if (!surface || !target) return null
  return <Button asChild variant="outline" size="sm"><Link data-testid="agent-evidence-open-review" href={buildStudioConversationHref(surface.workspaceId, target)}
    onClick={event => {
      if (!beside || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return
      event.preventDefault()
      beside.openThread(target)
    }}>{t("studio.coordinator.evidence.openReview")}</Link></Button>
}

export function EvidenceDetails({ rows, verifier, inCard }: Pick<EvidenceView, "rows"> & { verifier?: string | null; inCard?: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  return <AnchoredPopover label={t("studio.coordinator.evidence.detailTitle")} testId="agent-evidence-detail" openOnHover={false}
    content={<div className="grid justify-items-start gap-3 p-3"><PropertyList rows={rows} testId="agent-evidence-rows" />{verifier ? <OpenReview verifier={verifier} /> : null}</div>}>
    <Button type="button" variant="ghost" size={inCard ? "xs" : "sm"} data-testid="agent-evidence-open">{t("studio.coordinator.evidence.details")}</Button>
  </AnchoredPopover>
}

export function TestChangeWarning({ rows }: Partial<Pick<EvidenceView, "rows">>) {
  const { t } = useCodevalancheStudioLocalization()
  return <EventLine tone="warning" icon={<Warning />} data-testid="agent-evidence-test-warning" action={rows && <EvidenceDetails rows={rows} />}>
    {t("studio.coordinator.evidence.testWarning")}
  </EventLine>
}
