"use client"
import { replyJson } from "./replyJson.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { folderGroupHeadingKey } from "@/lib/localization/codevalancheFolderGroupHeading"
import { createCodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { presentCodevalancheFailure } from "@/lib/agent/codevalancheUserFacingFailure"
import { displayCodevalancheStudioFailure } from "./codevalancheStudioFailureMessage"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText" // #191

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronDown, ChevronLeft, Check, Folder, FolderGit2, Plus, SquarePen } from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  codevalancheProjectPickerMatches,
  codevalancheProjectNameFromPath,
  dedupeFoldersAgainstProjects,
  resolveCodevalancheProjectPickerSelection,
  toCodevalancheProjectPickerEntry,
  type CodevalancheProjectPickerEntry,
} from "./codevalancheStudioProjectPickerModel"
import { folderListingRequest, readFolderListing, type FolderListing } from "../../../lib/codevalanche/workspace/readFolderListing.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const PROJECT_CONTEXT_ICON_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]"
const PROJECT_CONTEXT_SELECTED_ICON_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]"

/**
 * Two rows, then part of the next. Counted in rows rather than pixels because
 * that is what the reader counts: a cap in pixels shows a different number of
 * projects depending on how many group headings happen to be above them.
 */
const PROJECT_CONTEXT_VISIBLE_ROWS = 2
/** Only a ceiling for pathological content; the row count is the real rule. */
const PROJECT_CONTEXT_PREFERRED_MAX_HEIGHT_PX = 132
const PROJECT_CONTEXT_MIN_MAX_HEIGHT_PX = 96
/**
 * When the cut row is the first of its group, its heading sits above it inside the
 * budget, and the 132 px ceiling would end the list on the bare heading ("Folders on
 * this PC" with nothing under it, 22 Nov 2026). The list then reaches into that row.
 */
const PROJECT_CONTEXT_GROUP_CUT_MAX_HEIGHT_PX = 200

/**
 * A LIST THAT LOOKS SCROLLABLE.
 *
 * A list ending flush against its bottom edge looks like a list that ended. The
 * fix everyone reaches for is "show four and a half rows", but a fixed pixel
 * cap cannot deliver that here: group headings ("PROJECTS", "FOLDERS ON THIS
 * PC") are a different height than rows and appear or vanish with the content,
 * so the same cap lands mid-row for one user and flush for the next. Measured
 * live, this landed at 94% of a row — visually indistinguishable from a whole
 * one.
 *
 * So the cap is MEASURED. Whichever row straddles the preferred height is found
 * after layout, and the list is capped at that row's midpoint, which puts the
 * cut through a row no matter what sits above it. A fade at the bottom edge
 * backs it up and, unlike the cut, disappears at the end of the list — so it can
 * never claim there is more when there is not.
 */
function useCodevalancheListOverflowFade(dependencies: readonly unknown[]) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState({
    hasMoreBelow: false,
    maxHeight: PROJECT_CONTEXT_PREFERRED_MAX_HEIGHT_PX,
  })

  const measureViewport = useCallback((measureCut: boolean) => {
    const node = ref.current
    if (!node) return
    // One pixel of slack: fractional scroll positions otherwise leave the fade
    // painted forever at the very bottom of the list.
    const hasMoreBelow = node.scrollTop + node.clientHeight < node.scrollHeight - 1
    const measuredHeight = measureCut ? readProjectContextListHeight(node) : undefined
    setViewport((previous) => {
      const maxHeight = measuredHeight ?? previous.maxHeight
      if (previous.hasMoreBelow === hasMoreBelow && previous.maxHeight === maxHeight) return previous
      return { hasMoreBelow, maxHeight }
    })
  }, [])

  useLayoutEffect(() => {
    measureViewport(true)
  }, [measureViewport, viewport.maxHeight, ...dependencies])

  return { ref, ...viewport, onScroll: () => measureViewport(false) }
}

function readProjectContextListHeight(node: HTMLDivElement) {
  const rows = node.querySelectorAll<HTMLElement>("[data-picker-row='true']")
  const cutRow = rows[PROJECT_CONTEXT_VISIBLE_ROWS]
  // When all rows fit, let the list end where the content ends.
  if (!cutRow) return PROJECT_CONTEXT_PREFERRED_MAX_HEIGHT_PX
  const listTop = node.getBoundingClientRect().top - node.scrollTop
  const rect = cutRow.getBoundingClientRect()
  const midpoint = Math.round(rect.top - listTop + rect.height / 2)
  const lastWhole = rows[PROJECT_CONTEXT_VISIBLE_ROWS - 1].getBoundingClientRect()
  const headingAboveCut = Array.from(node.querySelectorAll<HTMLElement>("[data-slot='dropdown-menu-label']"))
    .some((heading) => { const box = heading.getBoundingClientRect(); return box.top >= lastWhole.bottom - 1 && box.bottom <= rect.top + 1 })
  return Math.min(
    headingAboveCut ? PROJECT_CONTEXT_GROUP_CUT_MAX_HEIGHT_PX : PROJECT_CONTEXT_PREFERRED_MAX_HEIGHT_PX,
    Math.max(PROJECT_CONTEXT_MIN_MAX_HEIGHT_PX, midpoint),
  )
}

type CodevalancheFolderListingState = { listing: FolderListing | null } & (
  | { status: "idle" | "loading" }
  | { status: "failed" | "refused" | "malformed" | "unavailable"; error: CodevalancheStudioDisplayMessage }
)

/**
 * The disk half of the picker, fetched only while the menu is open.
 *
 * A folder list is a live view of a machine, so it is read when the menu opens
 * and re-read on every navigation rather than cached across openings: a project
 * created in another window between two openings would otherwise be missing
 * with no way for the user to tell why.
 */
function useCodevalancheFolderListing(open: boolean) {
  const [state, setState] = useState<CodevalancheFolderListingState>({ status: "idle", listing: null })
  const requestIdRef = useRef(0)

  const load = useCallback(async (target: string | null) => {
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    setState(({ listing }) => ({ status: "loading", listing }))
    try {
      const request = folderListingRequest(target)
      if (!request) {
        const error = createCodevalancheStudioMessage("studio.core.thoseFoldersCouldNotBeRead")
        setState(({ listing }) => ({ status: "refused", listing, error }))
        return
      }
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/folders") + request.query,
        { method: request.method, cache: "no-store" })
      const raw: unknown = await replyJson(response)
      // A stale response must never overwrite a newer one: the user can walk
      // two directories deep faster than a slow volume answers.
      if (requestIdRef.current !== requestId) return
      const payload = readFolderListing(raw, response.status)
      if (!payload.ok) {
        // #191: the server's `message` is the folded detail, never the sentence.
        const error = displayCodevalancheStudioFailure(presentCodevalancheFailure(payload.message, studioT("studio.core.thoseFoldersCouldNotBeRead")))
        setState(({ listing }) => ({ status: payload.kind, listing, error }))
        return
      }
      setState({ status: "idle", listing: payload })
    } catch {
      if (requestIdRef.current !== requestId) return
      const error = createCodevalancheStudioMessage("studio.core.thoseFoldersCouldNotBeRead")
      setState(({ listing }) => ({ status: "failed", listing, error }))
    }
  }, [])

  useEffect(() => {
    if (!open) return
    void load(null)
  }, [open, load])

  return {
    path: state.listing?.path ?? null,
    listing: state.listing,
    isLoading: state.status === "loading",
    error: "error" in state ? state.error : null,
    failure: "error" in state ? state.status : undefined,
    navigate: load,
  }
}

/**
 * Where a NEW conversation lands. It lives on New task's shelf, and a run in
 * any other conversation is no reason to lock it: conversations are
 * independent, and New task starts its own run (owner, 11 Oct 2026).
 */
export function CodevalancheStudioChatProjectContextPicker(input: {
  presentation?: "heading" | "shelf"
  compact?: boolean
  open: boolean
  query: string
  workspaces: CodevalancheWorkspaceSummary[]
  filteredWorkspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspaceId: string | null
  selectedProjectLabel: string
  /** True when the draft already sits in the reserved Tasks home workspace. */
  individualTaskSelected: boolean
  /** The Tasks home workspace id, when it already exists. */
  tasksHomeWorkspaceId: string | null
  isCreatingContextWorkspace: boolean
  contextWorkspaceError: string | null
  /** Lot G — G1 (UI-14): progress, such as the project the route is moving to. */
  contextWorkspaceStatus?: string | null
  onOpenChange: (open: boolean) => void
  onQueryChange: (query: string) => void
  onSelectWorkspace: (workspaceId: string) => void
  onSelectIndividualTask: () => void
  onCreateContextWorkspace: (mode: "scratch" | "existing-folder") => void | Promise<void>
  /** Adopts a folder that is on disk but is not yet a Codevalanche project. */
  onAdoptFolder: (folderPath: string) => void | Promise<void>
  additionalFolderPaths?: readonly string[]
  onChooseTaskFolder?: (folderPath: string) => void
  onPickTaskFolder?: () => void | Promise<void>
}) {
  const inHeading = input.presentation === "heading"
  const taskFolders = input.additionalFolderPaths ?? []
  const workOutsideProject = input.individualTaskSelected && (!input.onChooseTaskFolder || taskFolders.length === 0)
  const contextLabel = input.individualTaskSelected && input.onChooseTaskFolder
    ? (taskFolders[0] ? codevalancheProjectNameFromPath(taskFolders[0]) : studioT("studio.newTask.noFolder"))
    : input.selectedProjectLabel
  const folders = useCodevalancheFolderListing(input.open)
  const listOverflow = useCodevalancheListOverflowFade([
    input.open,
    input.query,
    folders.listing,
    input.filteredWorkspaces.length,
  ])

  const projectEntries = input.filteredWorkspaces.map(toCodevalancheProjectPickerEntry)
  const allProjectEntries = input.workspaces.map(toCodevalancheProjectPickerEntry)
  const folderEntries: CodevalancheProjectPickerEntry[] = (folders.listing?.entries ?? []).map((entry) => ({
    kind: "folder",
    name: entry.name,
    path: entry.path,
    isGitRepository: entry.isGitRepository,
  }))
  const offerableFolders = dedupeFoldersAgainstProjects({
    folders: folderEntries,
    projects: allProjectEntries,
  }).filter((entry) => codevalancheProjectPickerMatches(entry, input.query))

  function handleEntrySelected(entry: CodevalancheProjectPickerEntry) {
    const selection = resolveCodevalancheProjectPickerSelection(entry)
    if (selection.action === "select-project") {
      input.onSelectWorkspace(selection.workspaceId)
      return
    }
    if (input.onChooseTaskFolder) {
      input.onChooseTaskFolder(selection.path)
      return
    }
    void input.onAdoptFolder(selection.path)
  }

  return (
    <DropdownMenu open={input.open} onOpenChange={input.onOpenChange}>
      <DropdownMenuTrigger asChild>
        {inHeading ? (
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            className="inline max-w-full whitespace-normal break-words align-baseline text-inherit underline decoration-dotted decoration-[var(--cv-fg-muted)] underline-offset-4 [font:inherit] hover:text-[var(--cv-fg-secondary)]"
          >
            {contextLabel}
          </Button>
        ) : (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-label={studioT("studio.core.projectContext")}
          title={input.individualTaskSelected
            ? contextLabel
            : studioT("studio.control.projectLabel", { project: contextLabel })}
          className="inline-flex h-8 min-w-0 max-w-[18rem] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-label font-medium text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)] disabled:opacity-60"
        >
          <Folder className="size-[var(--cv-icon)] shrink-0" aria-hidden="true" />
          {input.compact ? null : (
            <span className="min-w-0 truncate">{contextLabel}</span>
          )}
          <ChevronDown className="cv-chevron size-[var(--cv-icon)] shrink-0" aria-hidden="true" />
        </Button>
        )}
      </DropdownMenuTrigger>
      {/* Pinned upward. The shelf sits directly on top of the composer, which
          is at the bottom of the screen on the new-task view and the bottom of
          the thread everywhere else, so downward is where there is never room —
          letting Radix decide meant the menu flipped depending on how tall the
          list happened to be. */}
      <DropdownMenuContent presentation="compact"
        side={inHeading ? "bottom" : "top"}
        align={inHeading ? "center" : "start"}
        sideOffset={6}
        collisionPadding={12}
        className="w-[min(240px,calc(100vw-48px))]"
      >
        {/* The search box is unconditional now. It filters projects AND the
            folders below them, so hiding it under a count threshold would mean
            the disk list could only ever be walked, never searched. */}
        <div className="px-1 pb-1">
          <SearchField
            value={input.query}
            onValueChange={input.onQueryChange}
            clearLabel={studioT("studio.core.clear")}
            aria-label={studioT("studio.core.searchProjects")}
            onKeyDown={(event) => {
              // Escape closes the menu; Down moves into the list. Other keys stay in the field.
              if (event.key === "ArrowDown") {
                event.preventDefault()
                event.currentTarget.closest("[role='menu']")?.querySelector<HTMLElement>("[data-picker-row='true']")?.focus()
              } else if (event.key !== "Escape") event.stopPropagation()
            }}
            placeholder={studioT("studio.core.searchProjects")}
            size="sm"
          />
        </div>

        {/* Audit 23 Nov 2026: the decisions come first, the disk inventory after them. */}
        <DropdownMenuItem
          role="menuitemradio"
          aria-checked={workOutsideProject}
          title={studioT("studio.core.individualTask")}
          onSelect={input.onSelectIndividualTask}
          {...(input.tasksHomeWorkspaceId
            ? { "data-codevalanche-workspace-switch-id": input.tasksHomeWorkspaceId }
            : {})}
        >
          <SquarePen className={PROJECT_CONTEXT_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate">{studioT("studio.core.workOutsideAProject")}</span>
          {workOutsideProject ? <Check className={PROJECT_CONTEXT_SELECTED_ICON_CLASS} /> : null}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={input.isCreatingContextWorkspace}
          onSelect={() => openCodevalancheStudioNewProject(() => void input.onCreateContextWorkspace("scratch"))}
        >
          {input.isCreatingContextWorkspace ? (
            <Spinner className={PROJECT_CONTEXT_ICON_CLASS} />
          ) : (
            <Plus className={PROJECT_CONTEXT_ICON_CLASS} />
          )}
          <span className="min-w-0 flex-1 truncate">{studioT("studio.core.newProject")}</span>
        </DropdownMenuItem>
        {/* The native dialog stays, as the one door to anywhere the browse
            roots deliberately do not reach. */}
        <DropdownMenuItem
          disabled={input.isCreatingContextWorkspace}
          onSelect={() => void (input.onPickTaskFolder ? input.onPickTaskFolder() : input.onCreateContextWorkspace("existing-folder"))}
        >
          <Folder className={PROJECT_CONTEXT_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate">{studioT(input.onPickTaskFolder ? "studio.newTask.chooseFolder" : input.selectedWorkspaceId ? "studio.core.addFolder" : "studio.core.openFolder")}</span>
        </DropdownMenuItem>
        {input.contextWorkspaceError ? (
          <div className="px-2 py-2 text-platform-caption font-medium text-[var(--cv-danger)]">
            {input.contextWorkspaceError}
          </div>
        ) : input.contextWorkspaceStatus ? (
          // Lot G — G1 (UI-14): progress reads as a status, not in the error's red.
          <div role="status" className="px-2 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
            {input.contextWorkspaceStatus}
          </div>
        ) : null}
        <DropdownMenuSeparator />

        <div className="relative">
        <div
          ref={listOverflow.ref}
          onScroll={listOverflow.onScroll}
          data-testid="codevalanche-project-context-workspace-list"
          className="overflow-y-auto"
          style={{ maxHeight: `${listOverflow.maxHeight}px` }}
        >
          {projectEntries.length > 0 ? (
            <DropdownMenuLabel>{studioT("studio.core.projectsTitlecase")}</DropdownMenuLabel>
          ) : null}
          {projectEntries.map((entry) => {
            const selected = entry.kind === "project" && entry.id === input.selectedWorkspaceId
            return (
              <DropdownMenuItem
                key={entry.kind === "project" ? entry.id : entry.path}
                data-codevalanche-workspace-switch-id={entry.kind === "project" ? entry.id : undefined}
                role="menuitemradio"
                data-picker-row="true"
                aria-checked={selected}
                title={entry.path ?? studioT("studio.projectContext.useFor", { name: entry.name })}
                onSelect={() => handleEntrySelected(entry)}
              >
                {entry.isGitRepository
                  ? <FolderGit2 className={PROJECT_CONTEXT_ICON_CLASS} />
                  : <Folder className={PROJECT_CONTEXT_ICON_CLASS} />}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {selected ? <Check className={PROJECT_CONTEXT_SELECTED_ICON_CLASS} /> : null}
              </DropdownMenuItem>
            )
          })}

          {/* The disk group. Its heading names the MACHINE, not the OS, and is
              chosen from the shape of the path the sidecar answered with — the
              UI can be a browser on a different machine than the sidecar. */}
          <div className="flex items-center justify-between gap-1 pr-1">
            <DropdownMenuLabel>
              {studioT(folderGroupHeadingKey(folders.listing?.groupKind))}
            </DropdownMenuLabel>
            {folders.listing?.parentPath ? (
              <Button variant="native" size="unstyled"
                type="button"
                onClick={(event) => {
                  event.preventDefault()
                  if (input.query) input.onQueryChange("")
                  void folders.navigate(folders.listing?.parentPath ?? null)
                }}
                aria-label={studioT("studio.core.upOneFolder")}
                title={folders.listing.parentPath}
                className="inline-flex h-6 items-center gap-1 rounded-[var(--cv-radius-control)] px-2 text-platform-caption text-[var(--cv-fg-muted)] transition-colors ui-hover-surface"
              >
                <ChevronLeft className="size-[var(--cv-icon)] shrink-0" />
                {studioT("studio.core.up")}
              </Button>
            ) : null}
          </div>

          {folders.listing?.incomplete && !folders.isLoading && !folders.error ? (
            <div role="status" className="px-2 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
              {studioT("studio.core.thoseFoldersCouldNotBeRead")}
            </div>
          ) : null}
          {folders.isLoading ? (
            <div className="flex items-center gap-2 px-2 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
              <Spinner size="sm" />
              {studioT("studio.core.readingFolders")}
            </div>
          ) : folders.error ? (
            <div role="alert" data-folder-failure={folders.failure} className="px-2 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
              <CodevalancheStudioDisplayMessageText message={folders.error} />
            </div>
          ) : offerableFolders.length === 0 ? (
            <div className="px-2 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
              {studioT("studio.core.noFoldersHere")}
            </div>
          ) : (
            offerableFolders.map((entry) => (
              <div key={entry.path ?? entry.name} className="flex items-center gap-1">
                <DropdownMenuItem
                  role="menuitem"
                  data-picker-row="true"
                  title={entry.path ?? entry.name}
                  onSelect={() => handleEntrySelected(entry)}
                  className="min-w-0 flex-1"
                >
                  {entry.isGitRepository
                    ? <FolderGit2 className={PROJECT_CONTEXT_ICON_CLASS} />
                    : <Folder className={PROJECT_CONTEXT_ICON_CLASS} />}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                </DropdownMenuItem>
                {/* Opening a folder and working in it are different intents, so
                    they are different targets. Walking into a directory must
                    not adopt it as a project by accident. */}
                <Button variant="native" size="unstyled"
                  type="button"
                  aria-label={studioT("studio.message.attachmentOpen", { name: entry.name })}
                  title={studioT("studio.message.attachmentOpen", { name: entry.name })}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    // A search narrows one folder; walking somewhere else starts unfiltered.
                    if (input.query) input.onQueryChange("")
                    void folders.navigate(entry.path)
                  }}
                  className="inline-flex h-[var(--cv-control-sm)] w-6 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors ui-hover-surface"
                >
                  <ChevronLeft className="size-[var(--cv-icon)] rotate-180" />
                </Button>
              </div>
            ))
          )}
        </div>
        {listOverflow.hasMoreBelow ? (
          <div
            aria-hidden="true"
            data-testid="codevalanche-project-context-scroll-fade"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-6 rounded-b-lg bg-gradient-to-b from-transparent to-[var(--cv-surface)]"
          />
        ) : null}
        </div>

      </DropdownMenuContent>
    </DropdownMenu>
  )
}
