"use client"

import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { ChevronRight } from "@/components/ui/icons"

import type { CodevalancheWorkspaceTreeEntry } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import type { CodevalancheStudioIgnoredFolderEntries, CodevalancheStudioIgnoredFolderLoader } from "./codevalancheStudioIgnoredFolderLoader.ts"
export type { CodevalancheStudioIgnoredFolderLoader } from "./codevalancheStudioIgnoredFolderLoader.ts"
export { createCodevalancheStudioIgnoredFolderLoader } from "./codevalancheStudioIgnoredFolderLoader.ts"

/**
 * A FOLDER GIT IGNORES, IN THE FILES PANEL (Q44, lot C).
 *
 * The tree lists such a folder (`.codex-logs`, `.cache`, a build folder the
 * fixed list does not know) without walking it: its row is dimmed, says that
 * git ignores it, and is closed. Opening it asks for that one folder's files,
 * once, and shows them dimmed too; the folders inside open the same way.
 * Nothing is hidden, and nothing is read before someone asks.
 *
 * The rows below the folder are rendered by the caller (`renderEntry`), so
 * the Files tree stays the one place that draws a file row.
 */
type FolderState =
  | { status: "closed" }
  | { status: "loading" }
  | { status: "failed" }
  | { status: "open"; listing: CodevalancheStudioIgnoredFolderEntries }

export function CodevalancheStudioIgnoredTreeFolder(input: {
  entry: CodevalancheWorkspaceTreeEntry
  depth: number
  /** The list this folder was drawn from: a newer one means its files may have changed too. */
  tree: readonly CodevalancheWorkspaceTreeEntry[]
  load: CodevalancheStudioIgnoredFolderLoader | null
  renderEntry: (entry: CodevalancheWorkspaceTreeEntry, depth: number) => ReactNode
}) {
  const [state, setState] = useState<FolderState>({ status: "closed" })
  const requestRef = useRef<AbortController | null>(null)
  useEffect(() => () => requestRef.current?.abort(), [])

  // The rows on screen stay until the folder's fresh ones arrive, or if they never do.
  const treeRef = useRef(input.tree)
  useEffect(() => {
    if (treeRef.current === input.tree) return
    treeRef.current = input.tree
    if (state.status !== "open" || !input.load) return
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    input.load(input.entry.path, controller.signal).then((listing) => {
      if (!controller.signal.aborted) setState({ status: "open", listing })
    }, () => {})
  }, [input.tree])

  const expanded = state.status !== "closed"
  const ignoredLabel = studioT("studio.files.ignoredByGit")
  const listId = useId()

  function open() {
    requestRef.current?.abort()
    if (!input.load) {
      setState({ status: "failed" })
      return
    }
    const controller = new AbortController()
    requestRef.current = controller
    setState({ status: "loading" })
    input.load(input.entry.path, controller.signal).then((listing) => {
      if (controller.signal.aborted) return
      setState({ status: "open", listing })
    }, () => {
      if (controller.signal.aborted) return
      setState({ status: "failed" })
    })
  }

  function toggle() {
    if (expanded) {
      requestRef.current?.abort()
      setState({ status: "closed" })
      return
    }
    open()
  }

  const childIndent = { paddingLeft: 8 + (input.depth + 1) * 12 }
  return (
    <div data-testid="code-tree-ignored-folder" data-path={input.entry.path}>
      <Button variant="native" size="unstyled"
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        title={studioT("studio.files.ignoredFolderHint")}
        onClick={toggle}
        className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-platform-caption font-medium text-[var(--ui-text-placeholder)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
        style={{ paddingLeft: 8 + input.depth * 12 }}
      >
        <ChevronRight
          aria-hidden="true"
          className={`size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)] transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        {/* Italic as well as dimmer: the difference must not rest on color alone. */}
        <span className="truncate italic">{input.entry.name}</span>
        <span className="sr-only">{ignoredLabel}</span>
      </Button>
      {expanded ? (
        <div id={listId}>
          {state.status === "loading" ? (
            <div style={childIndent}><LoadingState label={studioT("studio.core.loading")} rows={2} /></div>
          ) : state.status === "failed" ? (
            <div style={childIndent}><ErrorState message={studioT("studio.files.ignoredFolderFailed")} retryLabel={studioT("studio.core.tryAgain")} onRetry={open} /></div>
          ) : state.status === "open" ? (
            <>
              {state.listing.entries.map((child) => input.renderEntry(child, input.depth + 1))}
              {state.listing.entries.length === 0 ? (
                <div style={childIndent}><EmptyState message={studioT("studio.files.ignoredFolderEmpty")} actionLabel={studioT("studio.core.refresh")} onAction={open} /></div>
              ) : null}
              {state.listing.truncated ? (
                <p className="px-2 py-2 text-platform-caption italic text-[var(--cv-fg-muted)]" style={childIndent} data-testid="code-tree-truncated">
                  {studioT("studio.remaining.moreFilesNotShown")}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
