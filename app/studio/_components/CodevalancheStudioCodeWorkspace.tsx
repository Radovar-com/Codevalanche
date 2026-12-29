"use client"
import { limitTypedWorkspaceFileTitle } from "../../../lib/codevalanche/workspace/workspaceTextLimits.ts"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { Card, CardTitle } from "@/components/ui/card"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { artifactKind, safeArtifactPath } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { Banner } from "@/components/ui/banner"
import { EmptyState, BusyIndicator } from "@/components/ui/screen-states"
import { formatCodevalancheBytes as formatSharedBytes } from "../../../lib/localization/codevalancheDisplayFormat.ts"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
// Lot G — G1 (UI-05b): the words a person reads here come from the Studio bundles (`studio.controls.*`).
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { ChevronRight, CodeXml as Code2, ExternalLink, Eye, FilePlus2, FileText, FolderOpen, Ellipsis as MoreHorizontal, Save, AppWindow, Pencil, Copy, Trash2 } from "@/components/ui/icons"

import { SegmentedControl } from "@/components/ui/segmented-control"
import { CenterSearchInput } from "@/app/_components/CenterControls"
import { Button } from "@/components/ui/button"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import dynamic from "next/dynamic"
import { StudioPanelLoadingState } from "./StudioPanelLoadingState"
import { getStudioPanelDescriptor } from "./studioPanelRegistry"
import type { StudioCodeEditorInput } from "./CodevalancheStudioCodeEditor"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import type { CodevalancheWorkspaceTreeEntry, CodevalancheWorkspaceNewFileChoice } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { codevalancheWorkspaceTreeHidesFiles as codeTreeHidesFiles } from "@/lib/codevalanche/workspace/workspaceTreeCompleteness.ts"
import type { StudioFileEditorConflict } from "@/app/studio/_state/studioReducer"
import {
  filterCodevalancheWorkspaceTree as filterCodeTree,
  flattenCodevalancheWorkspaceTree as flattenCodeTree,
  summarizeCodevalancheWorkspaceProjectFiles as buildCodeFileSummary,
} from "@/lib/codevalanche/workspace/workspaceProjectIntelligence.ts"
import {
  getDefaultNewFilePath,
  fileActionFailureNotice,
  formatFileActionNotice,
  type FileActionNotice,
  getFileTemplateOptions,
  suggestDuplicatedFilePath,
  type FileOperationKind,
} from "@/app/studio/_components/CodevalancheStudioCodeWorkspace.helpers"
import { CodevalancheStudioFileMarkdownPreview } from "@/app/studio/_components/CodevalancheStudioFileMarkdownPreview"
import { CodevalancheStudioSearchReplacePanel } from "@/app/studio/_components/CodevalancheStudioSearchReplacePanel"
import { CodevalancheStudioSearchReplacePreview } from "@/app/studio/_components/CodevalancheStudioSearchReplacePreview"
import type { CodevalancheStudioSearchReplaceController } from "@/app/studio/_components/containers/useCodevalancheStudioSearchReplaceController"
import {
  CODEVALANCHE_STUDIO_EXTERNAL_EDITORS,
  joinCodevalancheStudioWorkspacePath,
  openCodevalancheStudioPathInEditor,
  revealCodevalancheStudioFileFolder,
  type CodevalancheStudioExternalEditor,
} from "@/app/studio/_components/codevalancheStudioFileExternalActions"
import { CodevalancheStudioFileEditorChoice, useCodevalancheStudioOfferedEditors } from "@/app/studio/_components/CodevalancheStudioOpenInEditorMenu"
import {
  CodevalancheStudioIgnoredTreeFolder,
  createCodevalancheStudioIgnoredFolderLoader,
} from "@/app/studio/_components/CodevalancheStudioIgnoredTreeFolder"

const StudioCodeEditor = dynamic<StudioCodeEditorInput>(() => import("./CodevalancheStudioCodeEditor"), { ssr: false })

const STUDIO_FORM_FIELD_CLASS = [
  "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 text-xs text-[var(--codevalanche-neutral-700)] outline-none",
  PLATFORM_TRANSITION_COLORS_CLASS,
  "placeholder:text-[var(--ui-text-placeholder)] focus:border-[var(--codevalanche-teal)]",
].join(" ")

// The template options keep their English labels as data; the words a person
// sees come from the Studio bundle for the active language.
const CODEVALANCHE_STUDIO_FILE_TEMPLATE_LABEL_KEYS = {
  route_page: "studio.files.template.routePage",
  component: "studio.files.template.component",
  contract: "studio.files.template.contract",
} as const satisfies Record<CodevalancheWorkspaceNewFileChoice, string>

export type CodeWorkspaceInput = {
  workspaceId: string
  /** Shown as the first breadcrumb segment above the open file. */
  workspaceName?: string
  /** Absolute workspace root; enables "Reveal in folder" / "Open in VS Code". */
  workspaceRoot?: string
  tree: CodevalancheWorkspaceTreeEntry[]
  treeTruncated?: boolean
  selectedPath: string | null
  /** The file just chosen is still being read; the list beside it stays usable. */
  fileLoading?: boolean
  codeContent: string
  conflict: StudioFileEditorConflict | null
  onResolveConflict: (
    action: "reload_theirs" | "keep_ours" | "merge" | "save_copy",
  ) => void
  draftRestored: boolean
  draftPersistenceFailed: boolean
  onDismissDraftNotice: () => void
  selectedFileUnsupported: { kind: "binary" | "not_utf8" | "too_large"; sizeBytes: number } | null
  isDirty: boolean
  isSaving: boolean
  isCreatingFile: boolean
  fileSearch: string
  /**
   * Workspace-wide search lives HERE and only here.
   *
   * There used to be a second, older source-search surface beside it: its own
   * query, results, summary and busy flag, a controller, five props and a
   * fetch — and no renderer anywhere. It was removed rather than wired, because
   * the Search sidebar mode the product actually offers is this one, and this
   * one can also replace.
   */
  searchReplace?: CodevalancheStudioSearchReplaceController
  fileOperationTargetPath: string
  deleteConfirmation: string
  isRunningFileOperation: boolean
  newFilePath: string
  newFileTemplate: CodevalancheWorkspaceNewFileChoice
  newFileTitle: string
  onSelectPath: (path: string) => void
  onChangeContent: (content: string) => void
  onSave: () => void
  /** True once the file exists, which closes the form. */
  onCreateFile: (event: FormEvent<HTMLFormElement>) => Promise<boolean>
  onChangeFileSearch: (value: string) => void
  onChangeFileOperationTargetPath: (value: string) => void
  onChangeDeleteConfirmation: (value: string) => void
  onRunFileOperation: (operation: FileOperationKind) => Promise<boolean>
  onDeleteSelectedFile: () => Promise<boolean>
  onChangeNewFilePath: (path: string) => void
  onChangeNewFileTemplate: (template: CodevalancheWorkspaceNewFileChoice) => void
  onChangeNewFileTitle: (title: string) => void
}

export function CodeWorkspace(input: CodeWorkspaceInput) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const artifacts = useStudioArtifacts()
  // Q44: the "N files" line counts the project's files, not what git ignores.
  // Every key typed in the editor renders this component; the list is read again only when it changes.
  const summary = useMemo(() => ({ ...buildCodeFileSummary(flattenCodeTree(input.tree, { skipIgnored: true })), hidesFiles: codeTreeHidesFiles(input.tree) }), [input.tree])
  const filteredTree = useMemo(() => filterCodeTree(input.tree, input.fileSearch), [input.tree, input.fileSearch])
  // A filter can hide the very branch where the walk stopped.
  const partialTree = input.treeTruncated || summary.hidesFiles
  const query = input.fileSearch.trim()
  const onSelectPathRef = useRef(input.onSelectPath)
  onSelectPathRef.current = input.onSelectPath
  // A file just deleted or renamed leaves the list now, not when the next list arrives.
  const [removed, setRemoved] = useState<{ tree: CodeWorkspaceInput["tree"]; path: string } | null>(null)
  const removedPath = removed?.tree === input.tree ? removed.path : null
  const selectPath = useCallback((path: string) => onSelectPathRef.current(path), [])
  // The original label includes the separator before the size in some locales.
  const sizeSeparator = studioT("studio.remaining.files").endsWith(" -") ? " - " : " "
  const selectedPath = input.selectedPath
  const isMarkdown = isMarkdownPath(selectedPath)
  const createFileDetailsRef = useRef<HTMLDivElement | null>(null)
  // Audit 23 Nov 2026: the form stays closed until "Create file" is chosen;
  // it opened by default beside a second "Create file" in the empty editor.
  const [createFileOpen, setCreateFileOpen] = useState(false)
  async function createFile(event: FormEvent<HTMLFormElement>) {
    if (await input.onCreateFile(event)) setCreateFileOpen(false)
  }
  function openCreateFile() {
    setSidebarMode("files")
    setCreateFileOpen(true)
  }
  useEffect(() => {
    if (createFileOpen) createFileDetailsRef.current?.querySelector<HTMLInputElement>("input")?.focus()
  }, [createFileOpen])
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered")
  const [sidebarMode, setSidebarMode] = useState<"files" | "search">("files")
  const [fileAction, setFileAction] = useState<FileOperationKind | "delete" | null>(null)
  const [failure, setFileActionError] = useState<FileActionNotice | null>(null)
  const fileActionError = failure ? formatFileActionNotice(failure) : null
  const fileActionOwnerRef = useRef({ workspaceId: input.workspaceId, path: selectedPath })
  if (fileActionOwnerRef.current.workspaceId !== input.workspaceId || fileActionOwnerRef.current.path !== selectedPath) {
    fileActionOwnerRef.current = { workspaceId: input.workspaceId, path: selectedPath }
  }
  const fileActionOwner = fileActionOwnerRef.current
  const [notice, setExternalNotice] = useState<{ owner: typeof fileActionOwner; message: FileActionNotice | null } | null>(null)
  const externalNotice = notice?.owner === fileActionOwner && notice.message ? formatFileActionNotice(notice.message) : null
  const searchReplace = input.searchReplace
  const showReplacementPreview = searchReplace?.state.status === "preview" &&
    searchReplace.state.plan !== null
  const treeOnly = sidebarMode === "files" && !selectedPath && !input.fileLoading && !showReplacementPreview
  const openedFromFullTree = useRef(false)

  // A newly opened file starts in its natural view and closes the old file's actions.
  useEffect(() => {
    setViewMode("rendered")
    setFileAction(null)
    setFileActionError(null)
  }, [selectedPath, input.workspaceId])

  function openFileAction(action: FileOperationKind | "delete") {
    if (!selectedPath || input.isRunningFileOperation) return
    setFileActionError(null)
    input.onChangeFileOperationTargetPath(action === "rename" ? selectedPath : suggestDuplicatedFilePath(selectedPath))
    input.onChangeDeleteConfirmation("")
    setFileAction(action)
  }
  async function performFileAction() {
    if (!fileAction || !selectedPath || input.isRunningFileOperation) return
    if (fileAction === "delete" && input.deleteConfirmation !== selectedPath) {
      setFileActionError({ key: "studio.files.typePathToConfirmDelete" })
      return
    }
    const owner = fileActionOwnerRef.current
    setFileActionError(null)
    try {
      const completed = fileAction === "delete"
        ? await input.onDeleteSelectedFile()
        : await input.onRunFileOperation(fileAction)
      if (completed && fileAction !== "duplicate") setRemoved({ tree: input.tree, path: selectedPath })
      if (owner === fileActionOwnerRef.current && completed) setFileAction(null)
    } catch (error) {
      if (owner === fileActionOwnerRef.current) {
        // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
        console.warn("Codevalanche file action failed", error)
        setFileActionError(fileActionFailureNotice(fileAction, error))
      }
    }
  }

  const reveal = searchReplace?.revealTarget

  const showRenderedMarkdown = isMarkdown && viewMode === "rendered" && !input.selectedFileUnsupported
  const absolutePath = selectedPath && input.workspaceRoot
    ? joinCodevalancheStudioWorkspacePath(input.workspaceRoot, selectedPath)
    : null

  async function handleRevealFolder() {
    if (!absolutePath || fileActionOwner !== fileActionOwnerRef.current) return
    const outcome = await revealCodevalancheStudioFileFolder(absolutePath)
    // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
    if ("error" in outcome) console.warn("Codevalanche folder reveal failed", outcome.error)
    if (fileActionOwner !== fileActionOwnerRef.current) return
    const message: FileActionNotice | null = outcome.status === "copied"
      ? { key: "studio.files.folderPathCopied" }
      : "error" in outcome
        ? fileActionFailureNotice("reveal", outcome.error)
        : outcome.status === "unavailable"
          ? fileActionFailureNotice("reveal")
          : null
    setExternalNotice({ owner: fileActionOwner, message })
  }

  // f45: this file opens in the installed editor the person picked last (VS Code first otherwise).
  const offeredEditors = useCodevalancheStudioOfferedEditors(Boolean(input.workspaceRoot))
  async function handleOpenInEditor(editor: CodevalancheStudioExternalEditor = offeredEditors.primary ?? "vscode") {
    if (!absolutePath || fileActionOwner !== fileActionOwnerRef.current) return
    const outcome = await openCodevalancheStudioPathInEditor(absolutePath, editor)
    // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
    if ("error" in outcome) console.warn("Codevalanche external editor open failed", outcome.error)
    if (fileActionOwner !== fileActionOwnerRef.current) return
    const name = CODEVALANCHE_STUDIO_EXTERNAL_EDITORS.find(entry => entry.id === editor)?.name ?? editor
    const message: FileActionNotice | null = "error" in outcome && outcome.error === "workspace_editor_not_installed"
      ? { key: "studio.controls.projectMenu.editorNotInstalled", values: { editor: name } }
      : "error" in outcome || outcome.status === "unavailable"
        ? editor === "vscode"
          ? fileActionFailureNotice("vscode", "error" in outcome ? outcome.error : undefined)
          : { key: "studio.files.editorOpenFailed", values: { editor: name } }
        : null
    setExternalNotice({ owner: fileActionOwner, message })
  }

  return (
    // The file tree keeps 208 px (it took 160 px at a 1280 px window, which read
    // "Filt", "codev…", "READM…"): enough for the filter box and a name.
    <div className={"grid h-full min-h-0 bg-[var(--cv-surface)] " + (treeOnly
      ? "grid-cols-1 grid-rows-[var(--cv-rows-content-footer)]"
      : "grid-cols-[minmax(0,1fr)_minmax(min(calc(var(--cv-u)*208),55%),36%)]")}>
      <aside className={"order-2 flex min-h-0 flex-col border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]" + (treeOnly ? "" : " border-l")}>
        {searchReplace ? <div className="px-3 pt-3">
          <SegmentedControl
            value={sidebarMode}
            onValueChange={setSidebarMode}
            ariaLabel={`${studioT("studio.controls.editor.modeFiles")} / ${studioT("studio.controls.editor.modeSearch")}`}
            className="w-full"
            options={[
              { value: "files", label: studioT("studio.controls.editor.modeFiles"), testId: "code-workspace-mode-files" },
              { value: "search", label: studioT("studio.controls.editor.modeSearch"), testId: "code-workspace-mode-search" },
            ]}
          />
        </div> : null}
        {sidebarMode === "search" && searchReplace ? (
          <div className="flex min-h-0 flex-1 flex-col pt-3">
            {searchReplace.refreshError ? <Banner tone="warning" className="mx-3 mb-3">
              {searchReplace.refreshError}
              <Button type="button" variant="outline" size="sm" disabled={searchReplace.refreshing}
                onClick={() => void searchReplace.onRetryWorkspaceRead()}>{studioT("studio.core.retry")}</Button>
            </Banner> : null}
            <CodevalancheStudioSearchReplacePanel controller={searchReplace} />
          </div>
        ) : (
        <>
        <div className="px-3 py-3">
          <div className="flex flex-col gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <CenterSearchInput clearLabel={studioT("studio.core.clear")}
                value={input.fileSearch}
                onChange={input.onChangeFileSearch}
                placeholder={studioT("studio.remaining.filterFiles")}
                aria-label={studioT("studio.remaining.filterFiles2")}
                data-codevalanche-pane-focus="files-filter"
                className="min-w-0 flex-1"
                inputClassName="h-[var(--cv-control-md)]"
              />
              {/* The one way in to a new file, beside the filter. */}
              {!createFileOpen ? <Button type="button" variant="ghost" size="icon" data-testid="codevalanche-studio-create-file-open"
                aria-label={studioT("studio.remaining.createFile")} title={studioT("studio.remaining.createFile")} onClick={openCreateFile}>
                <FilePlus2 aria-hidden />
              </Button> : null}
            </div>
            {createFileOpen ? <Card ref={createFileDetailsRef} variant="inset" padding="sm" data-testid="codevalanche-studio-create-file-form">
              <CardTitle as="h3" className="mb-2 text-platform-caption">{studioT("studio.remaining.createNewFile")}</CardTitle>
              <form
                onSubmit={(event) => void createFile(event)}
                className="min-w-0"
              >
                <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
                  <Select
                    value={input.newFileTemplate}
                    onValueChange={(value) => input.onChangeNewFileTemplate(value as CodevalancheWorkspaceNewFileChoice)}
                  >
                    <SelectTrigger presentation="small" size="default" className="w-full rounded-[var(--cv-radius-control)] border-[var(--cv-border-subtle)] px-3 py-0 text-[var(--codevalanche-neutral-700)]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {getFileTemplateOptions().map((template) => (
                        <SelectItem key={template.id} value={template.id}>
                          {studioT(CODEVALANCHE_STUDIO_FILE_TEMPLATE_LABEL_KEYS[template.id])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    value={input.newFileTitle}
                    onChange={(event) => input.onChangeNewFileTitle(limitTypedWorkspaceFileTitle(event.target))}
                    placeholder={studioT("studio.remaining.optionalDisplayTitle")}
                    className={STUDIO_FORM_FIELD_CLASS}
                  />
                  <Input
                    dir="ltr"
                    value={input.newFilePath}
                    onChange={(event) => input.onChangeNewFilePath(event.target.value)}
                    placeholder={getDefaultNewFilePath(input.newFileTemplate)}
                    className={`${STUDIO_FORM_FIELD_CLASS} font-mono`}
                  />
                  {!(input.isCreatingFile) ? <Button
                    type="submit"
                    variant="unstyled"

                    className={`inline-flex h-[var(--cv-control-md)] items-center justify-center gap-2 rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-xs font-medium text-[var(--codevalanche-neutral-50)] hover:bg-[var(--codevalanche-neutral-800)] disabled:cursor-not-allowed disabled:bg-[var(--codevalanche-neutral-200)] disabled:text-[var(--cv-fg-muted)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
                  >
                    {input.isCreatingFile ? <BusyIndicator decorative size="sm" /> : <FilePlus2 className="size-[var(--cv-icon)]" />}
                    {input.isCreatingFile ? studioT("studio.controls.editor.creating") : studioT("studio.remaining.createFile")}
                  </Button> : <BusyIndicator size="sm" showLabel label={studioT("studio.controls.editor.creating")} />}
                  {!input.isCreatingFile ? <Button type="button" variant="ghost" size="sm" onClick={() => setCreateFileOpen(false)}>
                    {studioT("studio.core.cancel")}
                  </Button> : null}
                </div>
              </form>
            </Card> : null}
          </div>
          {!partialTree || summary.fileCount > 0 ? (
            <p className="mt-2 px-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {partialTree ? "≥ " : null}<bdi>{studioT("studio.count.files", { count: summary.fileCount })}</bdi>
              {!partialTree ? <>{sizeSeparator}<bdi>{formatBytes(summary.totalBytes)}</bdi></> : null}
            </p>
          ) : null}
        </div>
        <div data-codevalanche-pane-scroll="file-tree" className="min-h-0 flex-1 overflow-auto px-2 pb-2"
          onClickCapture={event => {
            openedFromFullTree.current = treeOnly && event.detail === 1 && !!(event.target as Element).closest("button")
          }}>
          {filteredTree.length > 0 ? (
            <CodeTree entries={filteredTree} tree={input.tree} removedPath={removedPath} selectedPath={input.selectedPath || ""} onSelectPath={selectPath} workspaceId={input.workspaceId} />
          ) : query ? (
            <div data-testid="code-tree-empty">
              <EmptyState testId={partialTree ? "code-tree-root-truncated" : undefined}
                message={partialTree ? studioT("studio.remaining.moreFilesNotShown") : studioT("studio.remaining.noFilesMatchQuery", { query })}
                actionLabel={studioT("studio.core.clear")} onAction={() => input.onChangeFileSearch("")} />
            </div>
          ) : (
            <EmptyState variant="inline" testId={partialTree ? "code-tree-root-truncated" : "code-tree-empty"}
              message={partialTree ? studioT("studio.remaining.moreFilesNotShown") : studioT("studio.remaining.projectHasNoFiles")}
              className="px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]" />
          )}
          {filteredTree.length > 0 && (input.treeTruncated || (query && summary.hidesFiles)) ? (
            <div className="px-2 py-2 text-platform-caption italic text-[var(--cv-fg-muted)]" data-testid="code-tree-root-truncated">
              {studioT("studio.remaining.moreFilesNotShown")}
            </div>
          ) : null}
        </div>
        </>
        )}
      </aside>

      {/* Keep the hint below the list so opening a file does not shift the other rows up. */}
      <section className={"flex min-h-0 min-w-0 flex-col bg-[var(--cv-surface)] " + (treeOnly ? "order-3 border-t border-[var(--cv-border-subtle)]" : "order-1")}
        onClickCapture={event => {
          // A fast Markdown preview can put a link under the second click on a file.
          const fromTree = openedFromFullTree.current
          openedFromFullTree.current = false
          if (fromTree && event.detail === 2 && showRenderedMarkdown && (event.target as Element).closest("a[href]")) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}>
        {showReplacementPreview ? (
          <CodevalancheStudioSearchReplacePreview controller={searchReplace} />
        ) : (
        <>
        {selectedPath ? (
          // A narrow pane (the 208 px file tree beside a 1280 px window leaves
          // the editor ~220 px) wraps the actions under the path instead of
          // spilling them under the file tree, where Save could not be clicked.
          <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-[var(--cv-border-subtle)] px-4 py-2">
            <nav dir="ltr" aria-label={studioT("studio.remaining.filePath")} className="flex min-w-0 flex-[1_1_5rem] flex-wrap items-center gap-x-2 text-start [unicode-bidi:isolate]">
              {input.workspaceName ? (
                <>
                  <span className="max-w-full shrink-0 truncate text-platform-caption text-[var(--cv-fg-muted)]">
                    {input.workspaceName}
                  </span>
                  <ChevronRight className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                </>
              ) : null}
              <SimpleTooltip label={selectedPath}>
              <span
                data-testid="codevalanche-studio-file-breadcrumb-path"
                className="min-w-0 max-h-[var(--cv-size-wrapped-note-max-h)] overflow-y-auto [overflow-wrap:anywhere] text-platform-caption font-semibold text-[var(--cv-fg)]"
              >
                {fileNameWithBreaks(selectedPath)}
              </span>
              </SimpleTooltip>
            </nav>
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {input.isDirty ? (
                <span className="hidden text-xs text-[var(--cv-warning)] min-[1180px]:inline">{studioT("studio.remaining.unsaved")}</span>
              ) : null}
              {isMarkdown && !input.selectedFileUnsupported ? (
                <Button
                  type="button"
                  variant="unstyled"
                  data-testid="codevalanche-studio-file-view-toggle"
                  onClick={() => setViewMode((current) => (current === "rendered" ? "source" : "rendered"))}
                  className={`inline-flex h-8 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-xs font-medium text-[var(--cv-fg-secondary)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
                >
                  {viewMode === "rendered" ? <Code2 className="size-[var(--cv-icon)]" /> : <Eye className="size-[var(--cv-icon)]" />}
                  {viewMode === "rendered" ? studioT("studio.remaining.viewSource") : studioT("studio.remaining.viewRendered")}
                </Button>
              ) : null}
              {absolutePath ? (
                <>
                  <SimpleTooltip label={studioT("studio.remaining.revealInFolder")}>
                  <Button
                    type="button"
                    variant="unstyled"
                    aria-label={studioT("studio.remaining.revealInFolder")}
                    data-testid="codevalanche-studio-file-reveal-folder"
                    onClick={() => void handleRevealFolder()}
                    className={`grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
                  >
                    <FolderOpen className="size-[var(--cv-icon)]" />
                  </Button>
                  </SimpleTooltip>
                  {offeredEditors.primary ? <>
                  <SimpleTooltip label={studioT("studio.files.openInEditorNamed", { editor: CODEVALANCHE_STUDIO_EXTERNAL_EDITORS.find(entry => entry.id === offeredEditors.primary)?.name ?? "" })}>
                  <Button
                    type="button"
                    variant="unstyled"
                    data-testid="codevalanche-studio-file-open-external"
                    onClick={() => void handleOpenInEditor()}
                    className={`inline-flex h-8 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-xs font-medium text-[var(--cv-fg-secondary)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
                  >
                    <ExternalLink className="size-[var(--cv-icon)]" />
                    {studioT("studio.remaining.open")}
                  </Button>
                  </SimpleTooltip>
                  <CodevalancheStudioFileEditorChoice offered={offeredEditors} onOpen={(editor) => { offeredEditors.pick(editor); void handleOpenInEditor(editor) }} />
                  </> : null}
                </>
              ) : null}
              {!(!input.isDirty || input.isSaving || Boolean(input.conflict)) ? <Button
                type="button"
                variant="unstyled"

                onClick={input.onSave}
                className="inline-flex h-8 items-center gap-2 rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-xs font-semibold text-[var(--codevalanche-neutral-50)] transition-opacity disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[var(--codevalanche-neutral-100)] dark:text-[var(--codevalanche-neutral-900)]"
              >
                {input.isSaving ? <BusyIndicator decorative size="sm" /> : <Save className="size-[var(--cv-icon)]" />}
                {studioT(input.isSaving ? "studio.controls.editor.saving" : "studio.controls.editor.save")}
              </Button> : input.isSaving ? <BusyIndicator size="sm" showLabel label={studioT("studio.controls.editor.saving")} /> : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  {!(input.isRunningFileOperation || input.isSaving) ? <Button type="button" variant="unstyled" aria-label={studioT("studio.files.actions", { path: selectedPath })}  className={`grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface ${PLATFORM_FOCUS_RING_INSET_CLASS}`}>
                    <MoreHorizontal className="size-[var(--cv-icon)]" />
                  </Button> : null}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {artifacts && artifactKind(selectedPath) === "html" && safeArtifactPath(selectedPath) ? <DropdownMenuItem onSelect={() => artifacts.open(selectedPath)}><AppWindow className="size-[var(--cv-icon)]" />{studioT("studio.artifacts.openPage")}</DropdownMenuItem> : null}
                  <DropdownMenuItem onSelect={() => openFileAction("rename")}><Pencil className="size-[var(--cv-icon)]" />{studioT("studio.files.rename")}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => openFileAction("duplicate")}><Copy className="size-[var(--cv-icon)]" />{studioT("studio.files.duplicate")}</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => openFileAction("delete")}><Trash2 className="size-[var(--cv-icon)]" />{studioT("studio.files.delete")}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        ) : null}
        {externalNotice ? (
          <Banner tone="info"
            data-testid="codevalanche-studio-file-external-notice"
            className="shrink-0"
          >
            {externalNotice}
          </Banner>
        ) : null}
        {selectedPath && input.draftRestored ? (
          <Banner tone="info"
            data-testid="file-editor-draft-notice"
            className="shrink-0"
          >
            <p className="min-w-0 text-xs text-[var(--ui-code-muted)]">
              {studioT("studio.remaining.restoredYourUnsavedDraftFromTheLastSession")}
            </p>
            <Button
              type="button"
              variant="unstyled"
              data-testid="file-editor-draft-dismiss"
              onClick={input.onDismissDraftNotice}
              className={`inline-flex h-[var(--cv-control-sm)] shrink-0 items-center rounded-[var(--cv-radius-control)] px-2 text-xs font-medium text-[var(--ui-code-muted)] hover:text-[var(--ui-code-fg)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
            >
              {studioT("studio.remaining.dismiss")}
            </Button>
          </Banner>
        ) : null}
        {selectedPath && input.draftPersistenceFailed ? (
          <Banner tone="warning"
            data-testid="file-editor-draft-persistence-failed"
          >
            {studioT("studio.remaining.yourBufferIsStillOpenButCodevalancheCouldNotPersistThisDraft")}
          </Banner>
        ) : null}
        {selectedPath && input.conflict ? (
          <Banner tone="warning"
            data-testid="file-editor-conflict-banner"
          >
            <p className="min-w-0 text-xs text-[var(--cv-warning)]">
              {input.conflict.kind === "external_unsupported"
                ? input.conflict.unsupportedKind === "not_utf8"
                  ? studioT("studio.controls.editor.notUtf8", { path: selectedPath, size: formatBytes(input.conflict.sizeBytes) })
                  : studioT(input.conflict.unsupportedKind === "binary" ? "studio.controls.editor.becameBinary" : "studio.controls.editor.becameTooLarge")
                : input.conflict.kind === "external_delete"
                ? studioT("studio.remaining.thisFileWasDeletedOutsideTheEditorYourUnsavedChangesAreStill")
                : studioT("studio.remaining.thisFileChangedOutsideTheEditorWhileYouHaveUnsavedChangesNothing")}
            </p>
            {/* Not shrink-0: in a narrow editor the actions wrap instead of
                running under the file tree, where Merge could not be clicked. */}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ConflictActionButton
                data-testid="file-editor-conflict-reload-theirs"
                label={
                  input.conflict.kind === "external_unsupported"
                    ? studioT("studio.remaining.openFileInfo")
                    : input.conflict.kind === "external_delete"
                      ? studioT("studio.remaining.acceptDeletion")
                      : studioT("studio.remaining.reloadTheirs")
                }
                onClick={() => input.onResolveConflict("reload_theirs")}
              />
              {input.conflict.kind !== "external_unsupported" ? (
                <ConflictActionButton
                  data-testid="file-editor-conflict-keep-ours"
                  label={studioT("studio.controls.editor.keepOurs")}
                  onClick={() => input.onResolveConflict("keep_ours")}
                />
              ) : null}
              {input.conflict.kind === "external_edit" ? (
                <ConflictActionButton
                  data-testid="file-editor-conflict-merge"
                  label={studioT("studio.controls.editor.merge")}
                  onClick={() => input.onResolveConflict("merge")}
                />
              ) : null}
              <ConflictActionButton
                data-testid="file-editor-conflict-save-copy"
                label={studioT("studio.controls.editor.saveCopy")}
                onClick={() => input.onResolveConflict("save_copy")}
              />
            </div>
          </Banner>
        ) : null}
        {selectedPath && input.selectedFileUnsupported ? (
          <div
            data-testid="file-editor-unsupported"
            className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-[var(--ui-code-muted)]"
          >
            {input.selectedFileUnsupported.kind === "binary"
              ? studioT("studio.controls.editor.binaryFile", { size: formatBytes(input.selectedFileUnsupported.sizeBytes) })
              : input.selectedFileUnsupported.kind === "not_utf8"
                ? studioT("studio.controls.editor.notUtf8", { path: selectedPath, size: formatBytes(input.selectedFileUnsupported.sizeBytes) })
                : studioT("studio.controls.editor.tooLarge", { size: formatBytes(input.selectedFileUnsupported.sizeBytes) })}
          </div>
        ) : showRenderedMarkdown && selectedPath ? (
          <CodevalancheStudioFileMarkdownPreview content={input.codeContent} />
        ) : selectedPath ? (
          <StudioCodeEditor
            key={`${input.workspaceId}:${selectedPath}`}
            path={selectedPath}
            ariaLabel={studioT("studio.controls.editor.codeEditorFor", { path: selectedPath })}
            value={input.codeContent}
            onChange={input.onChangeContent}
            onSave={input.onSave}
            canSave={input.isDirty && !input.isSaving && !input.conflict}
            reveal={reveal?.path === selectedPath ? reveal : null}
          />
        ) : input.fileLoading ? (
          <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("files")} className="flex-1" />
        ) : (
          <EmptyState variant="inline" as="div" testId="codevalanche-studio-file-empty-state" message={studioT("studio.remaining.selectAFileFromTheWorkspaceTree")}
            className="grid flex-1 content-center px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]" />
        )}
        </>
        )}
      </section>
      <Dialog open={fileAction === "rename" || fileAction === "duplicate"} onOpenChange={(open) => { if (!open && !input.isRunningFileOperation) setFileAction(null) }}>
        <DialogContent closeLabel={studioT("studio.core.close")}>
          <DialogTitle>{fileAction === "rename" ? studioT("studio.files.rename") : studioT("studio.files.duplicate")}</DialogTitle>
          <DialogDescription className="break-all">{selectedPath}</DialogDescription>
          <form onSubmit={(event) => { event.preventDefault(); void performFileAction() }} className="grid gap-3">
            <label className="grid gap-2 text-sm">{studioT("studio.files.destinationPath")}
              <Input dir="ltr" value={input.fileOperationTargetPath} onChange={(event) => input.onChangeFileOperationTargetPath(event.target.value)} readOnly={input.isRunningFileOperation} autoFocus />
            </label>
            {fileActionError ? <Banner tone="danger">{fileActionError}</Banner> : null}
            {!(input.isRunningFileOperation || !input.fileOperationTargetPath.trim()) ? <Button type="submit" >{input.isRunningFileOperation ? studioT("studio.remaining.working") : fileAction === "rename" ? studioT("studio.files.rename") : studioT("studio.files.duplicate")}</Button> : input.isRunningFileOperation ? <span role="status">{studioT("studio.remaining.working")}</span> : null}
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={fileAction === "delete"}
        onOpenChange={(open) => { if (!open && !input.isRunningFileOperation) setFileAction(null) }}
        title={studioT("studio.files.deleteTitle")}
        objectName={selectedPath ?? undefined}
        description={<span>{studioT("studio.files.deleteDescription")}<Input className="mt-3" dir="ltr" aria-label={studioT("studio.files.deleteExactPath")} value={input.deleteConfirmation} onChange={(event) => input.onChangeDeleteConfirmation(event.target.value)} readOnly={input.isRunningFileOperation} /></span>}
        confirmLabel={studioT("studio.files.delete")}
        pendingLabel={studioT("studio.files.deleting")}
        isPending={input.isRunningFileOperation}
        error={fileActionError}
        onConfirm={() => void performFileAction()}
        testId="codevalanche-delete-file-confirmation"
      />
    </div>
  )
}

function ConflictActionButton(input: {
  "data-testid": string
  label: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="unstyled"
      data-testid={input["data-testid"]}
      onClick={input.onClick}
      className={`inline-flex h-[var(--cv-control-sm)] items-center rounded-[var(--cv-radius-control)] border border-[var(--ui-code-border)] px-2 text-xs font-medium text-[var(--ui-code-fg)] hover:bg-[var(--ui-code-border)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
    >
      {input.label}
    </Button>
  )
}

/** The whole list, drawn again only when the list, the open file or the language changes. */
const CodeTree = memo(function CodeTree(input: {
  entries: CodevalancheWorkspaceTreeEntry[]
  tree: CodevalancheWorkspaceTreeEntry[]
  removedPath: string | null
  selectedPath: string
  onSelectPath: (path: string) => void
  workspaceId: string
}) {
  useCodevalancheStudioLocalization()
  return input.entries.map((entry) => (
    <CodeTreeNode
      key={entry.path}
      entry={entry}
      tree={input.tree}
      removedPath={input.removedPath}
      selectedPath={input.selectedPath}
      depth={0}
      onSelectPath={input.onSelectPath}
      workspaceId={input.workspaceId}
    />
  ))
})

function CodeTreeNode(input: {
  entry: CodevalancheWorkspaceTreeEntry
  tree: CodevalancheWorkspaceTreeEntry[]
  removedPath: string | null
  selectedPath: string
  depth: number
  onSelectPath: (path: string) => void
  /** Q44: the project, so a folder git ignores can list its files when opened. */
  workspaceId?: string
}) {
  const { entry, depth, selectedPath } = input
  if (entry.path === input.removedPath) return null

  // Q44 (lot C): a folder git ignores is listed but not walked. It opens on
  // demand, dimmed, and says why; see CodevalancheStudioIgnoredTreeFolder.
  if (entry.kind === "directory" && entry.ignored) {
    return (
      <CodevalancheStudioIgnoredTreeFolder
        entry={entry}
        depth={depth}
        tree={input.tree}
        load={input.workspaceId ? createCodevalancheStudioIgnoredFolderLoader(input.workspaceId) : null}
        renderEntry={(child, childDepth) => (
          <CodeTreeNode
            key={child.path}
            entry={child}
            tree={input.tree}
            removedPath={input.removedPath}
            selectedPath={selectedPath}
            depth={childDepth}
            onSelectPath={input.onSelectPath}
            workspaceId={input.workspaceId}
          />
        )}
      />
    )
  }

  if (entry.kind === "directory") {
    return (
      <div>
        <div
          className="flex min-h-[var(--cv-control-md)] items-center gap-2 px-2 py-1 text-platform-caption font-medium text-[var(--codevalanche-neutral-600)]"
        >
          {/* The tree's indent is a spacer, not a padding: 12 per level, the same steps as before. */}
          {depth > 0 ? <span aria-hidden className="shrink-0" style={{ width: depth * 12 - 8 }} /> : null}
          <ChevronRight className="size-[var(--cv-icon)] text-[var(--ui-text-placeholder)]" />
          {entry.name}
        </div>
        {entry.children?.map((child) => (
          <CodeTreeNode
            key={child.path}
            entry={child}
            tree={input.tree}
            removedPath={input.removedPath}
            selectedPath={selectedPath}
            depth={depth + 1}
            onSelectPath={input.onSelectPath}
            workspaceId={input.workspaceId}
          />
        ))}
        {entry.truncated ? (
          // The walk stopped inside this directory (tree budget): the entries
          // above are real, the list is not complete. Saying so beats a
          // project that silently appears to end here.
          <div
            className="flex px-2 py-2 text-platform-caption italic text-[var(--cv-fg-muted)]"
            data-testid="code-tree-truncated"
          >
            <span aria-hidden className="shrink-0" style={{ width: (depth + 1) * 12 }} />
            {studioT("studio.remaining.moreFilesNotShown")}
          </div>
        ) : null}
      </div>
    )
  }

  const active = entry.path === selectedPath
  // Q44 (lot C): a file git ignores (a log, a build output) stays in the tree,
  // dimmed, and says why in its tooltip and to a screen reader.
  const ignoredLabel = entry.ignored ? studioT("studio.files.ignoredByGit") : null
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      data-testid={PLAYLIST_TEST_IDS.file(entry.path)}
      onClick={() => input.onSelectPath(entry.path)}
      title={ignoredLabel ?? undefined}
      data-ignored={entry.ignored ? "true" : undefined}
      className={[
        `flex w-full whitespace-normal items-center justify-between gap-3 min-h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] px-2 py-1 text-left text-sm ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`,
        active
          ? "bg-[var(--codevalanche-teal)]/10 text-[var(--codevalanche-neutral-900)]"
          : entry.ignored
            ? "text-[var(--ui-text-placeholder)] ui-hover-surface hover:text-[var(--cv-fg-muted)]"
            : "text-[var(--codevalanche-neutral-700)] ui-hover-surface",
      ].join(" ")}
    >
      <span className="flex min-w-0 items-center gap-2">
        {depth > 0 ? <span aria-hidden className="shrink-0" style={{ width: depth * 12 - 8 }} /> : null}
        <FileText className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]" />
        {/* Italic as well as dimmer: the difference must not rest on color alone. */}
        <span className={entry.ignored ? "min-w-0 [overflow-wrap:anywhere] italic" : "min-w-0 [overflow-wrap:anywhere]"}>{fileNameWithBreaks(entry.name)}</span>
        {ignoredLabel ? <span className="sr-only">{ignoredLabel}</span> : null}
      </span>
      {typeof entry.size === "number" ? <bdi className="shrink-0 text-xs text-[var(--cv-fg-muted)]">{formatBytes(entry.size)}</bdi> : null}
    </Button>
  )
}

function fileNameWithBreaks(name: string) {
  const parts = name.split(/(?<=\p{Ll})(?=\p{Lu})/u)
  return parts.length === 1 ? name : parts.flatMap((part, i) => i ? [<wbr key={i} />, part] : [part])
}

function isMarkdownPath(path: string | null): boolean {
  return typeof path === "string" && /\.(md|mdx|markdown)$/i.test(path)
}

function formatBytes(value: number) {
  return formatSharedBytes(value, { base: 1000 })
}
