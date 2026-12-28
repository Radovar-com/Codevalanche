"use client"

import { memo } from "react"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheStudioProjectSetup } from "./codevalancheStudioProjectKind.ts"

/** A new conversation before its first message. */
export const ComposerStartPage = memo(function ComposerStartPage({ workspaceId, selectedProjectLabel, brief }: {
  workspaceId: string | undefined
  selectedProjectLabel: string | null
  brief?: string
}) {
  useCodevalancheStudioLocalization()
  const kind = useCodevalancheStudioProjectSetup(workspaceId)?.kind
  const projectPlaceholder = "\uE000project\uE001"
  const [headingBeforeProject, headingAfterProject] = studioT("studio.core.startANewTaskIn", { project: projectPlaceholder }).split(projectPlaceholder)
  return (
    <div data-testid="codevalanche-start-page-hero" data-studio-new-task-start="" className="no-scrollbar my-auto flex min-h-0 w-full flex-col overflow-y-auto py-6">
      <div className="relative mx-auto mb-8 flex w-full max-w-2xl flex-col items-center justify-center gap-4 text-[var(--cv-fg)]">
        <img src="/codevalanche-mark-light.svg" alt="" className="h-12 w-12 dark:hidden" />
        <img src="/codevalanche-mark.svg" alt="" className="hidden h-12 w-12 dark:block" />
        <h2 className="w-full px-4 text-center font-normal leading-tight text-2xl sm:text-3xl">
          {kind ? studioT("studio.projectKind.emptyTitle") : selectedProjectLabel !== null
            ? <>{headingBeforeProject}{selectedProjectLabel}{headingAfterProject}</>
            : studioT("studio.core.startANewTaskInCodevalanche")}
        </h2>
        {kind ? <p className="-mt-2 px-4 text-center text-platform-body text-[var(--cv-fg-muted)]">{studioT(`studio.projectKind.empty.${kind}`)}</p> : null}
        {/* The project's brief, on its first empty state only (owner, 11 Oct 2026). */}
        {brief !== undefined ? (
          <div data-testid="codevalanche-project-intake-brief" className="w-full max-w-xl rounded-cv-panel border border-[var(--cv-border-subtle)] px-4 py-3 text-start">
            <p className="text-platform-caption font-semibold text-[var(--cv-fg-muted)]">{studioT("studio.core.initialBrief")}</p>
            <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-platform-caption text-[var(--cv-fg-secondary)]">{brief}</p>
          </div>
        ) : null}
      </div>
    </div>
  )
})
