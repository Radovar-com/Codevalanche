"use client"

import { useState } from "react"
import { Archive, Check, FileDown, FolderArchive, FolderOpen, Ellipsis as MoreHorizontal, Pencil, Pin, PinOff, Settings, Star, X  } from "@/components/ui/icons"
import { useRouter } from "next/navigation"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { showToast, showUndoToast } from "@/components/ui/toast"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioProjectSettingsWindow } from "./project-settings/CodevalancheStudioProjectSettingsWindow"
import { CodevalancheConversationImportDialog, translateConversationTransfer } from "./CodevalancheConversationTransfer"
import type { ProjectsCoordinatorSummary } from "@/lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { isSidebarGoalRunning } from "./codevalancheStudioSidebarCardModel.ts"
import { archiveCodevalancheStudioProject, unarchiveCodevalancheStudioProject } from "./project-settings/codevalancheStudioArchiveProject.ts"
import { useCodevalancheStudioArchivedProjects } from "./project-settings/useCodevalancheStudioArchivedProjects.ts"
import { readProjectSettingsCoordinatorState } from "./project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { CodevalancheStudioOpenInEditorMenu } from "./CodevalancheStudioOpenInEditorMenu"
// Lot G — G1 (UI-11): the project menu in the reader's language (`studio.controls.projectMenu.*`).

type ProjectOptionsMenuProps = {
  workspace: CodevalancheWorkspaceSummary
  pinned: boolean
  triggerClassName?: string
  triggerIconClassName?: string
  /**
   * Controlled state, so a right-click on the project row can raise this exact
   * menu instead of a second one that would drift from it. Left undefined the
   * menu stays uncontrolled and the trigger works on its own.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onTogglePin: () => void
  /** With the new bar a project is not pinned: it is a favorite, on the same preference. */
  favoriteMode?: boolean
  onOpenInExplorer: () => void
  onRename: () => void
  onMarkAllRead: () => void
  onArchiveChats: () => void
  onRemove: () => void
  /** Already-confirmed removal through the same real sidebar controller. */
  onDelete?: () => Promise<boolean>
  /** A local board example can archive its sample without touching the project store. */
  preview?: { onArchive: () => void }
}
export function ProjectOptionsMenu(input: ProjectOptionsMenuProps) {
  return <ProjectOptionsMenuForWorkspace key={input.workspace.id} {...input} />
}
function ProjectOptionsMenuForWorkspace(input: ProjectOptionsMenuProps) {
  const [localOpen, setLocalOpen] = useState(false)
  const menuOpen = input.open ?? localOpen
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  // Archive project (SPEC-BARA-STANGA "Menus", new): the same as in Project settings › General; it asks only while agents work.
  const router = useRouter(), archived = useCodevalancheStudioArchivedProjects()
  const summary = (input.workspace as { coordinatorSummary?: ProjectsCoordinatorSummary | null }).coordinatorSummary ?? null
  const [confirmArchive, setConfirmArchive] = useState(false), [archiving, setArchiving] = useState(false), [archiveFailed, setArchiveFailed] = useState(false)
  async function archiveProject() {
    if (archiving) return
    if (input.preview) {
      input.preview.onArchive()
      setConfirmArchive(false)
      return
    }
    setArchiving(true); setArchiveFailed(false)
    const ok = await archiveCodevalancheStudioProject({ workspaceId: input.workspace.id, coordinatorOn: readProjectSettingsCoordinatorState(summary) === "on" })
    setArchiving(false)
    if (ok) {
      setConfirmArchive(false)
      router.refresh()
      showUndoToast({
        message: `${input.workspace.name} · ${studioT("studio.projectSettings.window.boardArchived")}`,
        undoLabel: studioT("studio.projectSettings.window.unarchive"),
        onUndo: () => {
          void unarchiveCodevalancheStudioProject?.(input.workspace.id).then((restored) => {
            if (restored) router.refresh()
            else showToast({ kind: "error", message: studioT("studio.projectSettings.window.unarchiveFailed") })
          })
        },
      })
      return
    }
    if (confirmArchive) setArchiveFailed(true)
    else showToast({ kind: "error", message: studioT("studio.projectSettings.window.archiveFailed") })
  }
  return (<>
    <DropdownMenu
      open={menuOpen}
      onOpenChange={open => { setLocalOpen(open); input.onOpenChange?.(open) }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-slot="project-options-trigger"
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)]",
            PLATFORM_TRANSITION_COLORS_CLASS,
            PLATFORM_FOCUS_RING_INSET_CLASS,
            input.triggerClassName,
          )}
          aria-label={studioT("studio.controls.projectMenu.optionsFor", { name: input.workspace.name })}
          title={studioT("studio.controls.projectMenu.options")}
        >
          <MoreHorizontal className={cn("size-[var(--cv-icon)]", input.triggerIconClassName)} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-max min-w-[calc(var(--cv-u)*224)] max-w-[calc(100vw-32px)]">
        {/* Maintainer, 30 Oct 2026: name, icon, the folder's Claude rules and the coordinator live in Project settings.
            Maintainer, 8 Nov 2026 (1.1.36): no separate "Coordinator mode" entry here; it opens from Project settings. */}
        {!input.preview ? <>
        <DropdownMenuItem data-testid="project-menu-settings" onSelect={() => setProjectSettingsOpen(true)}>
          <Settings className="size-[var(--cv-icon)]" />
          {studioT("studio.projectSettings.title")}
        </DropdownMenuItem>
        {archived[input.workspace.id] === undefined ? (
          <DropdownMenuItem onSelect={() => setImportOpen(true)}>
            <FileDown aria-hidden="true" className="size-[var(--cv-icon)]" />
            {translateConversationTransfer("studio.transfer.import")}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        </> : null}
        <DropdownMenuItem onSelect={input.onTogglePin}>
          {input.favoriteMode ? <Star className="size-[var(--cv-icon)]" fill={input.pinned ? "currentColor" : "none"} /> : input.pinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
          {studioT(input.favoriteMode ? input.pinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite"
            : input.pinned ? "studio.controls.projectMenu.unpin" : "studio.controls.projectMenu.pin")}
        </DropdownMenuItem>
        {!input.preview ? <>
        <DropdownMenuItem onSelect={input.onOpenInExplorer}>
          <FolderOpen className="size-[var(--cv-icon)]" />
          {studioT("studio.controls.projectMenu.openInExplorer")}
        </DropdownMenuItem>
        <CodevalancheStudioOpenInEditorMenu rootDir={input.workspace.rootDir} testIdPrefix="project-menu" />
        </> : null}
        <DropdownMenuItem onSelect={input.onRename}>
          <Pencil className="size-[var(--cv-icon)]" />
          {studioT("studio.controls.projectMenu.rename")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={input.onMarkAllRead}>
          <Check className="size-[var(--cv-icon)]" />
          {studioT("studio.controls.projectMenu.markAllRead")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={input.onArchiveChats}>
          <Archive className="size-[var(--cv-icon)]" />
          {studioT("studio.controls.projectMenu.archiveChats")}
        </DropdownMenuItem>
        {input.preview || archived[input.workspace.id] === undefined ? <DropdownMenuItem data-testid="project-menu-archive"
          onSelect={() => isSidebarGoalRunning(summary) ? setConfirmArchive(true) : void archiveProject()}>
          <FolderArchive className="size-[var(--cv-icon)]" />
          {studioT("studio.projectSettings.window.archiveProject")}
        </DropdownMenuItem> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={input.onRemove}
          variant="destructive"
        >
          <X className="size-[var(--cv-icon)]" />
          {studioT("studio.controls.projectMenu.remove")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {importOpen ? <CodevalancheConversationImportDialog workspaceId={input.workspace.id}
      workspaceName={input.workspace.name} onClose={() => setImportOpen(false)} /> : null}
    {/* Maintainer, 10 Nov 2026: one "Project settings" window with five tabs (General, Coordinator, Folders, Memory, Usage). */}
    {!input.preview ? <CodevalancheStudioProjectSettingsWindow open={projectSettingsOpen} onOpenChange={setProjectSettingsOpen} onDelete={input.onDelete}
      workspace={{ id: input.workspace.id, name: input.workspace.name, rootDir: (input.workspace as { rootDir?: string | null }).rootDir ?? null,
        coordinatorSummary: (input.workspace as { coordinatorSummary?: ProjectsCoordinatorSummary | null }).coordinatorSummary ?? null }} /> : null}
    <ConfirmDialog open={confirmArchive} onOpenChange={open => { if (!archiving && !open) { setConfirmArchive(false); setArchiveFailed(false) } }} testId="project-menu-archive-confirm"
      title={studioT("studio.projectSettings.window.archiveConfirmTitle", { name: input.workspace.name })}
      description={`${studioT("studio.projectSettings.window.archiveConfirmDescription")} ${studioT("studio.projectSettings.window.archiveConfirmAgents")}`}
      confirmLabel={studioT("studio.projectSettings.window.archiveAction")} destructive={false} isPending={archiving}
      error={archiveFailed ? studioT("studio.projectSettings.window.archiveFailed") : null} onConfirm={() => void archiveProject()} />
    {/* Today's Missions window keeps opening from the Missions screen (CodevalancheStudioCoordinatorWorkspace). */}
  </>)
}
