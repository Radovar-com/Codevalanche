"use client"
import { readCreatedProject } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"

import { useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { FolderOpen } from "@/components/ui/icons"
import { pickCodevalancheDesktopWorkspaceFolderFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { useCodevalancheStudioLocalization, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { createCodevalancheStudioRequestError, presentCodevalancheStudioFailure } from "./codevalancheStudioFailureMessage"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText"
import { restoreCodevalancheStudioWorkspaceFolder } from "./codevalancheStudioWorkspaceCreateOnce"

/**
 * A project whose folder was moved, renamed or replaced (23 Dec 2026). It keeps
 * its place in the list, says why it cannot be opened, and takes its folder
 * back from wherever the person shows it. The engine compares the folder
 * itself, never its name. Another folder (a copy, a backup put back) is used
 * only after a yes to the question that names the project and the whole path;
 * the engine takes that yes for the folder it showed and no other (24 Dec 2026).
 */
export function CodevalancheStudioMissingFolder({ workspaceId, problem, project }: {
  workspaceId: string
  problem: "folder_unavailable" | "folder_replaced"
  project: { readonly name: string; readonly rootDir: string } | null
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const router = useRouter()
  /** Choosing, or why the last choice was not taken. */
  const [attempt, setAttempt] = useState<"idle" | "choosing" | CodevalancheStudioDisplayMessage>("idle")
  /** A folder that is not the one the project had, as the engine saw it. */
  const [question, setQuestion] = useState<{ readonly folder: string; readonly confirmFolder: string } | null>(null)
  const busy = useRef(false)

  async function chooseFolder(agreed: typeof question) {
    if (busy.current) return
    busy.current = true
    setAttempt("choosing")
    let refused: CodevalancheStudioDisplayMessage | null = null
    let next: typeof question = null
    try {
      let rootDir = agreed?.folder
      if (!rootDir) {
        const picked = await pickCodevalancheDesktopWorkspaceFolderFromGlobal()
        if (picked.canceled) return
        if (!picked.ok || !picked.path) throw createCodevalancheStudioRequestError(picked, studioT("studio.shell.openFolderFailed"))
        rootDir = picked.path
      }
      const response = await restoreCodevalancheStudioWorkspaceFolder({ name: project?.name || workspaceId, rootDir, restoreWorkspaceId: workspaceId, ...(agreed ? { confirmFolder: agreed.confirmFolder } : {}) })
      const payload = await readCreatedProject(response, { restore: workspaceId })
      // A lost link leaves nothing to tell by whether the folder in the old place is the project's own
      // (`folder_in_place`): the engine then asks the same question, and only a yes links the chosen one.
      if (!payload.ok && (payload.code === "folder_replaced" || payload.code === "folder_in_place") && payload.folder && payload.confirmFolder) {
        next = { folder: payload.folder, confirmFolder: payload.confirmFolder }
        return
      }
      // The project's own folder came back meanwhile: the list opens it as before.
      if (!payload.ok && payload.code === "folder_in_place") {
        router.refresh()
        return
      }
      if (!payload.ok && payload.code === "folder_replaced") {
        refused = { key: "studio.start.folderNotThisProject" }
        return
      }
      if (!payload.ok) throw createCodevalancheStudioRequestError(payload, studioT("studio.shell.openFolderFailed"))
      // The address, or the saved session of a start, still names this project and its conversation.
      router.refresh()
    } catch (failure) {
      refused = presentCodevalancheStudioFailure(failure, studioT("studio.shell.openFolderFailed"))
    } finally {
      busy.current = false
      setQuestion(next)
      setAttempt(refused ?? "idle")
    }
  }

  return (
    <div className="grid h-full min-h-0 place-items-center overflow-y-auto bg-[var(--codevalanche-studio-app-bg)] px-6 text-center">
      <section className="min-w-0 max-w-md" data-testid="project-folder-missing" aria-labelledby="project-folder-missing-title">
        <div className="mx-auto grid h-[var(--cv-control-md)] w-9 place-items-center rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg-muted)]">
          <FolderOpen className="size-[var(--cv-icon)]" />
        </div>
        <h1 id="project-folder-missing-title" className="mt-3 break-words text-platform-label font-medium text-[var(--codevalanche-neutral-900)]">
          {project ? `${project.name}: ${studioT("studio.projectTabs.folderMissing")}` : studioT("studio.projectTabs.folderMissing")}
        </h1>
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT(problem === "folder_replaced" ? "studio.start.folderReplacedBody" : "studio.start.folderUnavailableBody")}
        </p>
        {project ? <p dir="ltr" className="mt-2 break-all font-mono text-platform-caption text-[var(--cv-fg-muted)]">{project.rootDir}</p> : null}
        <Button variant="outline" type="button" className="mt-4" data-testid="project-folder-choose" aria-busy={attempt === "choosing" || undefined} onClick={() => void chooseFolder(null)}>
          <FolderOpen aria-hidden="true" />{studioT("studio.onboarding.project.chooseFolder")}
        </Button>
        {question ? (
          <div className="mt-4 border-t border-[var(--cv-border-subtle)] pt-4 text-platform-caption" data-testid="project-folder-question">
            <div role="alert">
              <p className="break-words text-[var(--codevalanche-neutral-900)]">{studioT("studio.start.folderUseQuestion", { project: project?.name || workspaceId })}</p>
              <p dir="ltr" className="mt-2 break-all font-mono text-[var(--cv-fg-muted)]">{question.folder}</p>
              <p className="mt-2 text-[var(--cv-fg-muted)]">{studioT("studio.start.folderUseNote")}</p>
            </div>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              <Button variant="outline" type="button" onClick={() => { if (!busy.current) setQuestion(null) }}>{studioT("studio.core.cancel")}</Button>
              <Button type="button" onClick={() => void chooseFolder(question)}>{studioT("studio.start.folderUseYes")}</Button>
            </div>
          </div>
        ) : null}
        {typeof attempt === "object" ? <div role="alert" className="mt-3 break-words text-platform-caption text-[var(--cv-danger)]"><CodevalancheStudioDisplayMessageText message={attempt} /></div> : null}
      </section>
    </div>
  )
}
