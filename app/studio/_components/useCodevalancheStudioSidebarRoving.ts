import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import {
  isCodevalancheSidebarRovingKeyEvent,
  moveCodevalancheSidebarRovingFocus,
  planCodevalancheSidebarTabStops,
  resolveCodevalancheSidebarRowTabIndex,
} from "./codevalancheStudioSidebarRovingFocus.ts"
import {
  collectCodevalancheSidebarLogicalRows,
  createCodevalancheSidebarRowRegistry,
  focusCodevalancheSidebarLogicalRow,
} from "./codevalancheStudioSidebarLogicalRows.ts"

export function useCodevalancheStudioSidebarRoving(selectedConversationId: string) {
  const [rovingConversationId, setRovingConversationId] = useState<string | null>(null)
  const [renderedRowIds, setRenderedRowIds] = useState<readonly string[]>([])
  const sidebarNavRef = useRef<HTMLElement | null>(null)
  // Windowed lists register all their rows, including those outside the viewport.
  const [sidebarRowRegistry] = useState(createCodevalancheSidebarRowRegistry)

  // A fresh draft has no row yet. Keep one Tab stop on an existing row.
  const sidebarTabStopPlan = planCodevalancheSidebarTabStops({
    rovingConversationId,
    selectedConversationId,
    renderedRowIds,
  })

  // Rows a windowed list must keep mounted wherever the viewport is: the open conversation and the list's one Tab stop.
  const sidebarRowWindow = {
    registry: sidebarRowRegistry,
    keepMountedRowIds: [
      selectedConversationId,
      sidebarTabStopPlan.rovingConversationId,
      sidebarTabStopPlan.fallbackStopConversationId,
    ].filter((id): id is string => typeof id === "string" && id.length > 0),
  }

  function resolveConversationRowTabIndex(conversationId: string, isActive: boolean): number {
    return resolveCodevalancheSidebarRowTabIndex({
      rowConversationId: conversationId,
      rovingConversationId: sidebarTabStopPlan.rovingConversationId,
      isActive,
      fallbackStopConversationId: sidebarTabStopPlan.fallbackStopConversationId,
    })
  }

  function handleSidebarRovingKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    const target = event.target as HTMLElement | null
    if (!target || !event.currentTarget.contains(target)) return
    if (!isCodevalancheSidebarRovingKeyEvent({
      key: event.key,
      defaultPrevented: event.defaultPrevented,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      targetTagName: target?.tagName ?? null,
      targetIsEditable: Boolean(target?.isContentEditable),
    })) return
    const container = event.currentTarget
    const active = typeof document === "undefined" ? null : document.activeElement
    // Every row of the sidebar, mounted or not: a windowed list mounts the row the keys land on.
    const nextRowId = moveCodevalancheSidebarRovingFocus({
      key: event.key,
      rows: collectCodevalancheSidebarLogicalRows(container, sidebarRowRegistry).map((row) => ({
        id: row.id,
        isFocused: row.element !== null && row.element === active,
        focus: () => focusCodevalancheSidebarLogicalRow(row, sidebarRowRegistry),
      })),
    })
    if (nextRowId === null) return
    event.preventDefault()
    setRovingConversationId(nextRowId)
  }

  // Rows may change after a render without a change to the selected conversation.
  // Read logical rows after every commit and update only when their order changes.
  useEffect(() => {
    const container = sidebarNavRef.current
    if (!container) return
    // Windowed lists answer with every row they hold, not only the rows they have mounted: the tab stop must
    // not depend on where a list happens to be scrolled.
    const nextRowIds = collectCodevalancheSidebarLogicalRows(container, sidebarRowRegistry).map((row) => row.id)
    setRenderedRowIds((current) =>
      current.length === nextRowIds.length && current.every((id, index) => id === nextRowIds[index])
        ? current
        : nextRowIds,
    )
  })

  return { sidebarNavRef, rovingConversationId, setRovingConversationId, sidebarRowWindow,
    resolveConversationRowTabIndex, handleSidebarRovingKeyDown }
}
