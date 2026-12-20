"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useId, useMemo, useState } from "react"
import { ChevronRight, Folder } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { CodevalancheFileRowIcon } from "./CodevalancheFileRowIcon"
import {
  buildCodevalancheStudioChangedFilesTree,
  filterCodevalancheStudioChangedFilesTree,
  type CodevalancheStudioChangedFilesTreeNode,
} from "./codevalancheStudioChangedFilesTree.ts"

export function CodevalancheStudioChangedFilesTree(input: {
  changedPaths: readonly string[]
  hidden: boolean
  onSelectFile: (path: string) => void
}) {
  const [query, setQuery] = useState("")
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set())
  const tree = useMemo(
    () => buildCodevalancheStudioChangedFilesTree(input.changedPaths),
    [input.changedPaths],
  )
  const visibleTree = useMemo(
    () => filterCodevalancheStudioChangedFilesTree(tree, query),
    [query, tree],
  )

  function toggleDirectory(key: string) {
    setCollapsedKeys((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div hidden={input.hidden} className="border-t border-[var(--cv-border-subtle)] px-2 pb-2 pt-2">
      <SearchField
        size="sm"
        aria-label={studioT("studio.remaining.filterChangedFiles")}
        clearLabel={studioT("studio.remaining.clearChangedFileFilter")}
        value={query}
        onValueChange={setQuery}
        inputClassName="bg-[var(--cv-surface-raised)] text-platform-caption"
      />
      <div role="tree" aria-label={studioT("studio.remaining.changedFiles")} className="mt-2 text-platform-caption">
        {visibleTree.map((node) => (
          <ChangedFilesTreeNode
            key={node.key}
            node={node}
            collapsedKeys={collapsedKeys}
            searchActive={query.trim().length > 0}
            onSelectFile={input.onSelectFile}
            onToggleDirectory={toggleDirectory}
          />
        ))}
      </div>
    </div>
  )
}

function ChangedFilesTreeNode(input: {
  node: CodevalancheStudioChangedFilesTreeNode
  collapsedKeys: ReadonlySet<string>
  searchActive: boolean
  onSelectFile: (path: string) => void
  onToggleDirectory: (key: string) => void
}) {
  const { node } = input
  const groupId = `codevalanche-files-group-${useId()}`
  if (node.kind === "file") {
    return (
      <div role="treeitem" data-node-kind="file" data-tree-key={node.key} className="ps-4">
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-label={studioT("studio.files.selectNamed", { path: node.path })}
          onClick={() => input.onSelectFile(node.path)}
          className={`flex w-full items-center justify-start gap-2 rounded-[var(--cv-radius-control)] px-2 py-1 text-start text-platform-caption ui-hover-surface ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
        >
          <CodevalancheFileRowIcon path={node.path} />
          <span className="truncate font-mono">{node.label}</span>
        </Button>
      </div>
    )
  }

  const collapsed = input.collapsedKeys.has(node.key)
  const expanded = input.searchActive || !collapsed
  return (
    <div role="treeitem" aria-expanded={expanded} data-node-kind="directory" data-tree-key={node.key}>
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        aria-label={studioT(expanded ? "studio.componentCopy.collapse" : "studio.componentCopy.expand", { path: node.path })}
        aria-expanded={expanded}
        aria-disabled={input.searchActive || undefined}
        aria-controls={groupId}
        data-state={expanded ? "open" : "closed"}
        onClick={() => {
          // Search exposes matching descendants; do not silently change the
          // stored collapse preference while expansion is forced by the query.
          if (input.searchActive) return
          input.onToggleDirectory(node.key)
        }}
        className={`flex w-full items-center justify-start gap-2 rounded-[var(--cv-radius-control)] px-2 py-1 text-start text-platform-caption ui-hover-surface ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
      >
        <ChevronRight className={["cv-tree-chevron size-[var(--cv-icon)] shrink-0", expanded ? "rotate-90" : "rtl:rotate-180"].join(" ")} aria-hidden="true" />
        <Folder className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" aria-hidden="true" />
        <span className="truncate font-mono">{node.label}</span>
      </Button>
      {expanded ? (
        <div id={groupId} role="group" className="cv-tree-children ps-3">
          {node.children.map((child) => (
            <ChangedFilesTreeNode
              key={child.key}
              node={child}
              collapsedKeys={input.collapsedKeys}
              searchActive={input.searchActive}
              onSelectFile={input.onSelectFile}
              onToggleDirectory={input.onToggleDirectory}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
