"use client"

import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, MouseEvent as ReactMouseEvent } from "react"
import { useEffect, useRef, useState } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { saveStudioAppSidebarOrganizerStateConfirmed } from "./containers/studioDurableUiStateClient.ts"
import {
  CODEVALANCHE_STUDIO_SIDEBAR_REORDER_DRAG_THRESHOLD_PX,
  planCodevalancheStudioSidebarConversationMove,
  planCodevalancheStudioSidebarProjectMove,
  readCodevalancheStudioSidebarReorderableIds,
  resolveCodevalancheStudioSidebarDropIndex,
  withCodevalancheStudioSidebarConversationOrder,
  withCodevalancheStudioSidebarProjectOrder,
  withCodevalancheStudioSidebarPinnedConversationOrder,
  type CodevalancheStudioSidebarReorderableList,
  type CodevalancheStudioSidebarReorderPlan,
} from "./codevalancheStudioSidebarManualOrder.ts"
import type { CodevalancheStudioSidebarOrganizerState } from "./codevalancheStudioSidebarOrganizerModel"

type Drag = { kind: "project"; id: string } | { kind: "conversation"; workspaceId: string; id: string } | { kind: "pinned"; id: string }
export type CodevalancheStudioSidebarDropTarget = Drag & { position: "before" | "after" }
type ApplyOrder = (state: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState | null

/**
 * Owner report 5: drag (or Alt+ArrowUp / Alt+ArrowDown) project folders and the
 * conversations inside a project into the user's own order.
 *
 * The order lives in the sidebar organizer document -- the per-user/tenant
 * owner of the sidebar's sort mode -- and is written through the CONFIRMED
 * save: the new order appears only after the store answered that it wrote it.
 * A refused or lost write, or a move the document cannot hold, leaves the old
 * order on screen and says so; a boot whose organizer read failed refuses to
 * reorder at all, because publishing the whole organizer over a document it
 * never read could cost the user their groups. One save at a time; a gesture
 * during a save is ignored. Only rows on screen move, and only inside their own
 * list (a project's conversations; pinned or unpinned projects).
 */
export function useCodevalancheStudioSidebarManualOrder(input: {
  organizerState: CodevalancheStudioSidebarOrganizerState
  setOrganizerState: (updater: (current: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState) => void
  durablePublishable: boolean
  /** The pinned, then the unpinned projects, as displayed. */
  projects: () => readonly CodevalancheStudioSidebarReorderableList[]
  /** One project's unpinned conversations, as displayed. */
  conversations: (workspaceId: string) => CodevalancheStudioSidebarReorderableList
  pinnedConversations?: () => CodevalancheStudioSidebarReorderableList
  liveWorkspaceIds: readonly string[]
  /** Puts a saved conversation order on screen even while the pointer holds the list still. */
  adoptHeldOrder: (listId: string, ids: string[]) => void
  /** Keeps the existing live-order freeze held through a stationary gesture. */
  setGestureActive?: (active: boolean) => void
  setError: (message: string | null) => void
  now?: () => number
}) {
  const latest = useRef(input)
  latest.current = input
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)
  const dragRef = useRef<Drag | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [dropTarget, setDropTarget] = useState<CodevalancheStudioSidebarDropTarget | null>(null)
  const pointerRef = useRef<{ target: Drag; pointerId: number; x: number; y: number; row: HTMLElement; scope: Element; started: boolean } | null>(null)
  const swallowClickRef = useRef(false)
  const refuse = () => latest.current.setError(studioT("studio.controls.sidebar.reorderFailed"))
  const nowMs = () => (latest.current.now ?? Date.now)()

  async function commit(plan: CodevalancheStudioSidebarReorderPlan, apply: (list: Extract<CodevalancheStudioSidebarReorderPlan, { kind: "save" }>["list"]) => ApplyOrder, onSaved?: () => void) {
    if (plan.kind === "none" || savingRef.current) return
    const current = latest.current
    if (plan.kind === "refused" || !current.durablePublishable) return refuse()
    const applyOrder = apply(plan.list)
    const next = applyOrder(current.organizerState)
    if (!next) return refuse()
    savingRef.current = true
    setSaving(true)
    current.setError(null)
    try {
      if (!await saveStudioAppSidebarOrganizerStateConfirmed(JSON.stringify(next))) return refuse()
      latest.current.setOrganizerState((state) => applyOrder(state) ?? state)
      onSaved?.()
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  function moveProject(id: string, toIndex: number) {
    const plan = planCodevalancheStudioSidebarProjectMove({ groups: latest.current.projects(), id, toIndex, nowMs: nowMs() })
    void commit(plan, (list) => (state) => withCodevalancheStudioSidebarProjectOrder(state, list),
      () => { if (plan.kind === "save") latest.current.adoptHeldOrder("projects", plan.list.ids) })
  }

  function movePinned(id: string, toIndex: number) {
    const list = latest.current.pinnedConversations?.() ?? { rows: [], reorderable: 0 }
    const plan = planCodevalancheStudioSidebarConversationMove({ list, id, toIndex, nowMs: nowMs() })
    void commit(plan, (order) => (state) => withCodevalancheStudioSidebarPinnedConversationOrder(state, order, list.rows.map((row) => row.id)),
      () => { if (plan.kind === "save") latest.current.adoptHeldOrder("pinned-conversations", plan.list.ids) })
  }

  function moveConversation(workspaceId: string, id: string, toIndex: number) {
    const list = latest.current.conversations(workspaceId)
    const plan = planCodevalancheStudioSidebarConversationMove({ list, id, toIndex, nowMs: nowMs() })
    // After a save the list reads: the saved ids, then the rest as they already stand (most recent first).
    const saved = plan.kind === "save" ? new Set(plan.list.ids) : new Set<string>()
    const display = plan.kind === "save" ? [...plan.list.ids, ...list.rows.map((row) => row.id).filter((rowId) => !saved.has(rowId))] : []
    void commit(
      plan,
      (order) => (state) => withCodevalancheStudioSidebarConversationOrder(state, workspaceId, order, latest.current.liveWorkspaceIds),
      () => latest.current.adoptHeldOrder(`project:${workspaceId}`, display),
    )
  }

  /** The reorderable ids of the list `target` belongs to, or null. */
  function listOf(target: Drag): string[] | null {
    if (target.kind === "project") {
      const group = latest.current.projects()
        .map(readCodevalancheStudioSidebarReorderableIds)
        .find((ids) => ids.includes(target.id))
      return group ?? null
    }
    if (target.kind === "pinned") {
      const list = latest.current.pinnedConversations?.()
      const ids = list ? readCodevalancheStudioSidebarReorderableIds(list) : []
      return ids.includes(target.id) ? ids : null
    }
    const ids = readCodevalancheStudioSidebarReorderableIds(latest.current.conversations(target.workspaceId))
    return ids.includes(target.id) ? ids : null
  }

  function keyDelta(event: ReactKeyboardEvent<HTMLElement>): number {
    // A control inside the row that already used the key (a menu trigger opening on ArrowDown) wins.
    if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0
    return event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0
  }

  /** Same kind, same list (one project's rows; pinned or unpinned projects), both on screen. */
  function sameList(target: Drag): boolean {
    const current = dragRef.current
    if (!current || current.kind !== target.kind || current.id === target.id) return false
    if (current.kind === "conversation" && (target.kind !== "conversation" || current.workspaceId !== target.workspaceId)) return false
    const ids = listOf(current)
    return Boolean(ids?.includes(target.id))
  }

  function endDrag() {
    const pointer = pointerRef.current
    pointerRef.current = null
    if (pointer) latest.current.setGestureActive?.(false)
    if (pointer?.row.hasPointerCapture(pointer.pointerId)) pointer.row.releasePointerCapture(pointer.pointerId)
    dragRef.current = null
    setDrag(null)
    setDropTarget(null)
  }

  function move(dragged: Drag, target: Drag, position: "before" | "after") {
    const ids = listOf(dragged) ?? []
    const toIndex = resolveCodevalancheStudioSidebarDropIndex(ids, dragged.id, target.id, position)
    if (dragged.kind === "project") moveProject(dragged.id, toIndex)
    else if (dragged.kind === "pinned") movePinned(dragged.id, toIndex)
    else moveConversation(dragged.workspaceId, dragged.id, toIndex)
  }

  function pointerTarget(event: ReactPointerEvent<HTMLElement>): CodevalancheStudioSidebarDropTarget | null {
    const pointer = pointerRef.current
    const row = event.currentTarget.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-sidebar-reorder-kind]")
    if (!pointer || !row || row.closest("[data-sidebar-reorder-scope]") !== pointer.scope) return null
    const kind = row.dataset.sidebarReorderKind
    const id = row.dataset.sidebarReorderId
    if (!id || (kind !== "project" && kind !== "conversation" && kind !== "pinned")) return null
    const target: Drag = kind === "conversation" ? { kind, id, workspaceId: row.dataset.sidebarReorderWorkspace ?? "" } : { kind, id }
    if (!sameList(target)) return null
    const rect = row.getBoundingClientRect()
    return { ...target, position: event.clientY < rect.top + rect.height / 2 ? "before" : "after" }
  }

  function pointerDown(event: ReactPointerEvent<HTMLElement>, target: Drag) {
    swallowClickRef.current = false
    if (event.defaultPrevented || event.button !== 0 || event.isPrimary === false || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || savingRef.current || !listOf(target)) return
    const element = event.target as Element
    const control = element.closest("a,button,input,textarea,select,[role=button],[role=menuitem]")
    if (control && !control.hasAttribute("data-sidebar-reorder-link")) return
    const row = event.currentTarget
    const scope = row.closest("[data-sidebar-reorder-scope]")
    if (!scope) return
    // Navigation begins on click. A down is still a possible drag, so it must
    // not stage a project toggle or a conversation's optimistic navigation.
    event.stopPropagation()
    pointerRef.current = { target, pointerId: event.pointerId, x: event.clientX, y: event.clientY, row, scope, started: false }
    latest.current.setGestureActive?.(true)
  }

  function pointerMove(event: ReactPointerEvent<HTMLElement>) {
    const pointer = pointerRef.current
    if (!pointer || pointer.pointerId !== event.pointerId) return
    if (!pointer.started) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < CODEVALANCHE_STUDIO_SIDEBAR_REORDER_DRAG_THRESHOLD_PX) return
      pointer.started = true
      dragRef.current = pointer.target
      setDrag(pointer.target)
      pointer.row.setPointerCapture(event.pointerId)
    }
    event.preventDefault()
    const target = pointerTarget(event)
    setDropTarget((current) => current?.kind === target?.kind && current?.id === target?.id
      && current?.position === target?.position ? current : target)
  }

  function pointerUp(event: ReactPointerEvent<HTMLElement>) {
    const pointer = pointerRef.current
    if (!pointer || pointer.pointerId !== event.pointerId) return
    const target = pointer.started ? pointerTarget(event) : null
    swallowClickRef.current = pointer.started
    endDrag()
    if (target) move(pointer.target, target, target.position)
  }

  function cancelPointer() {
    if (pointerRef.current?.started) swallowClickRef.current = true
    endDrag()
  }

  useEffect(() => {
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape" && pointerRef.current) cancelPointer() }
    const blur = () => { if (pointerRef.current) cancelPointer() }
    window.addEventListener("keydown", cancel)
    window.addEventListener("blur", blur)
    return () => { window.removeEventListener("keydown", cancel); window.removeEventListener("blur", blur); endDrag() }
  }, [])

  function pointerProps(target: Drag) {
    return {
      "data-sidebar-reorder-kind": target.kind,
      "data-sidebar-reorder-id": target.id,
      "data-sidebar-reorder-workspace": target.kind === "conversation" ? target.workspaceId : undefined,
      onPointerDownCapture: (event: ReactPointerEvent<HTMLElement>) => pointerDown(event, target),
      onLostPointerCapture: () => { if (pointerRef.current?.started) cancelPointer() },
      onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
        if (!swallowClickRef.current || event.detail === 0) return
        swallowClickRef.current = false
        event.preventDefault()
        event.stopPropagation()
      },
    }
  }

  function keyMove(event: ReactKeyboardEvent<HTMLElement>, target: Drag) {
    const control = (event.target as Element).closest("button,input,textarea,select,[role=button],[role=menuitem]")
    if (control && !control.hasAttribute("data-sidebar-reorder-link")) return
    const delta = keyDelta(event)
    if (!delta) return
    event.preventDefault()
    // Off screen, or past the first/last row on screen: not a move.
    const ids = listOf(target)
    if (!ids) return
    const toIndex = ids.indexOf(target.id) + delta
    if (target.kind === "project") moveProject(target.id, toIndex)
    else if (target.kind === "pinned") movePinned(target.id, toIndex)
    else moveConversation(target.workspaceId, target.id, toIndex)
  }

  return {
    saving,
    drag,
    dropTarget,
    endDrag,
    pointerScopeProps: { onPointerMove: pointerMove, onPointerUp: pointerUp, onPointerCancel: cancelPointer },
    projectPointerProps: (id: string) => pointerProps({ kind: "project", id }),
    conversationPointerProps: (workspaceId: string, id: string) => pointerProps({ kind: "conversation", workspaceId, id }),
    pinnedPointerProps: (id: string) => pointerProps({ kind: "pinned", id }),
    pinnedKeyDown: (event: ReactKeyboardEvent<HTMLElement>, id: string) => keyMove(event, { kind: "pinned", id }),
    projectKeyDown: (event: ReactKeyboardEvent<HTMLElement>, id: string) => keyMove(event, { kind: "project", id }),
    conversationKeyDown: (event: ReactKeyboardEvent<HTMLElement>, workspaceId: string, id: string) =>
      keyMove(event, { kind: "conversation", workspaceId, id }),
  }
}

export type CodevalancheStudioSidebarManualOrder = ReturnType<typeof useCodevalancheStudioSidebarManualOrder>
