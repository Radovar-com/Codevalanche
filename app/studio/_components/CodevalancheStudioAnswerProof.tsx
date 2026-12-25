"use client"

import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsOverviewTask } from "@/lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioEvidence, codevalancheStudioFailedCheckRows, codevalancheStudioUncheckedTitleKey } from "./codevalancheStudioEvidenceModel.ts"

/**
 * Under the Coordinator's summary: what the app saw when it checked the threads the summary is about, each with its
 * own verdict, passed or not. A thread nobody checked has no proof here and its line in the list says so.
 */
export function CodevalancheStudioAnswerProof({ tasks }: { tasks: readonly ProjectsOverviewTask[] }) {
  const { t } = useCodevalancheStudioLocalization(), words = (key: string) => t(key as never)
  const proofs = tasks.flatMap(task => {
    const evidence = codevalancheStudioEvidence(task.check, words)
    const rows = evidence?.rows.length ? evidence.rows : codevalancheStudioFailedCheckRows(task.check, words)
    if (!rows.length) return []
    const how = evidence ? t(evidence.line.key as never, evidence.line.values) : null
    const passed = evidence && evidence.kind !== "stale" && !evidence.differ
    const skipped = evidence?.skippedTests ? ` · ${t(evidence.skippedTests.key as never, evidence.skippedTests.values)}` : ""
    return [{ id: task.assignmentId, title: task.title, rows, verdict: how ? passed ? t("studio.coordinator.evidence.verified", { how }) + skipped : how : t(codevalancheStudioUncheckedTitleKey(task.check)) }]
  })
  if (!proofs.length) return null
  return <AnchoredPopover side="bottom" openOnHover={false} testId="answer-proof-list" label={t("studio.coordinator.evidence.detailTitle")}
    content={<ul className="grid max-h-96 gap-4 overflow-y-auto p-3">{proofs.map(proof => <li key={proof.id} className="grid min-w-0 gap-1.5">
      <p className="truncate text-platform-label font-medium text-[var(--cv-fg)]"><bdi>{proof.title}</bdi></p>
      <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{proof.verdict}</p>
      <PropertyList rows={proof.rows} /></li>)}</ul>}>
    <Button type="button" variant="ghost" size="xs" data-testid="answer-proof">{t("studio.coordinator.sources.proof")}</Button>
  </AnchoredPopover>
}
