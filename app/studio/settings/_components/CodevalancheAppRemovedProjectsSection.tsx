"use client"
import { useCallback, useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { ErrorState } from "@/components/ui/screen-states"
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter } from "@/components/ui/alert-dialog"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat"
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import {
  finishCodevalancheAppRemovedProjectsDeletion,
  loadCodevalancheAppRemovedProjects,
  type CodevalancheAppRemovedProject,
} from "./codevalancheAppRemovedProjectsModel"

/**
 * #94: projects removed from the list before "Delete project" existed. Their
 * deletion finishes only when the person asks, here; their code folders stay.
 * The section is absent when there is nothing to finish and the read said so. The list of projects
 * the sidebar skips (#153 (c)) is no longer shown (owner, 17 Oct 2026): such a
 * project returns to the sidebar by itself once its folder is back.
 */
export function CodevalancheAppRemovedProjectsSection(input: { readonly onDeleted: () => void }) {
  const { translator, presentation } = useCodevalancheLocalization()
  const [{ projects, loadFailed }, setList] = useState<{ projects: readonly CodevalancheAppRemovedProject[]; loadFailed: boolean }>({ projects: [], loadFailed: false })
  const [reloadToken, setReloadToken] = useState(0)
  const [target, setTarget] = useState<readonly string[] | null>(null)
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<{ deleted: number; failed: number } | null>(null)

  useEffect(() => {
    let active = true
    void loadCodevalancheAppRemovedProjects()
      .then((next) => { if (active) setList({ projects: next.removed, loadFailed: false }) })
      // A failed read is not "nothing to finish": the known rows stay and the failure is said.
      .catch(() => { if (active) setList((known) => ({ ...known, loadFailed: true })) })
    return () => { active = false }
  }, [reloadToken])

  const deleteConfirmed = useCallback(async () => {
    if (!target || pending) return
    setPending(true)
    try {
      const result = await finishCodevalancheAppRemovedProjectsDeletion(target)
      setOutcome({ deleted: result.deleted.length, failed: result.failed.length })
      if (result.deleted.length > 0) input.onDeleted()
    } finally {
      setPending(false)
      setTarget(null)
      setReloadToken((token) => token + 1)
    }
  }, [input, pending, target])

  if (projects.length === 0 && !outcome && !loadFailed) return null
  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid="codevalanche-app-removed-projects">
      {/* A title only (owner, 12 Oct 2026): each row already says its code folder is kept, and so does the confirmation. */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1"><h3 className={SETTINGS_GROUP_TITLE_CLASS}>{translator.t("archive.removedProjects.title")}</h3></div>
        {projects.length > 1 ? (
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setTarget(projects.map((project) => project.workspaceId))}>
            {translator.t("archive.removedProjects.deleteAll")}
          </Button>
        ) : null}
      </header>
      {outcome && outcome.deleted > 0 ? (
        <p role="status" className="text-sm text-[var(--cv-fg-secondary)]">{translator.t("archive.removedProjects.deleted", { count: outcome.deleted })}</p>
      ) : null}
      {outcome && outcome.failed > 0 ? (
        <p role="status" className="text-sm text-[var(--cv-fg-secondary)]">{translator.t("archive.removedProjects.failed", { count: outcome.failed })}</p>
      ) : null}
      {loadFailed ? <ErrorState message={translator.t("archive.list.loadFailed")} retryLabel={translator.t("common.refresh")} onRetry={() => setReloadToken((token) => token + 1)} /> : null}
      <div className="space-y-1">
        {projects.map((project) => (
          <article key={project.workspaceId} className="flex items-start gap-3 rounded-[var(--cv-radius-control)] border-b border-[var(--cv-border-subtle)] px-3 py-2 last:border-b-0">
            <div className="min-w-0 flex-1">
              <h4 className="truncate text-sm font-medium text-[var(--cv-fg)]" title={project.name}>{project.name}</h4>
              {project.cleanupIncomplete ? (
                <p className="mt-1 text-xs text-[var(--cv-fg-secondary)]" data-testid="codevalanche-app-removed-project-cleanup-incomplete">
                  {translator.t("archive.removedProjects.cleanupIncomplete")}
                </p>
              ) : null}
              {project.removedAt ? (
                <p className="mt-1 text-xs text-[var(--cv-fg-muted)]">
                  {translator.t("archive.removedProjects.removedAt", { time: formatCodevalancheDateTime(project.removedAt, presentation) })}
                </p>
              ) : null}
              {project.codeFolder ? (
                <p className="mt-1 truncate text-xs text-[var(--cv-fg-muted)]" title={project.codeFolder}>
                  {translator.t("archive.removedProjects.codeFolder", { folder: project.codeFolder })}
                </p>
              ) : null}
            </div>
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setTarget([project.workspaceId])}>
              {translator.t("archive.removedProjects.delete")}
            </Button>
          </article>
        ))}
      </div>

      <AlertDialog open={target !== null} onOpenChange={(open) => { if (!open && !pending) setTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{translator.t("archive.removedProjects.confirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>{target ? translator.t("archive.removedProjects.confirm.description", { count: target.length }) : null}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setTarget(null)}>{translator.t("archive.list.delete.cancel")}</Button>
            <Button type="button" disabled={pending} onClick={() => void deleteConfirmed()}>
              {pending ? translator.t("archive.removedProjects.deleting") : translator.t("archive.removedProjects.delete")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

