"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_STUDIO_SIDEBAR_ORDER_FREEZE_QUIET_MS, freezeCodevalancheStudioSidebarOrder, readCodevalancheStudioSidebarOrder } from "./codevalancheStudioSidebarOrderFreeze"

/** Hold visual order during pointer targeting and drag; data and status remain live. */
export function useCodevalancheStudioSidebarOrderHold() {
  const [frozenSidebarOrders, setFrozenSidebarOrders] = useState<Record<string, readonly string[]> | null>(null)
  const sidebarOrderSnapshotRef = useRef<Record<string, string[]>>({})
  const sidebarOrderQuietTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearSidebarOrderQuietTimer = useCallback(() => {
    if (sidebarOrderQuietTimerRef.current === null) return
    clearTimeout(sidebarOrderQuietTimerRef.current)
    sidebarOrderQuietTimerRef.current = null
  }, [])
  const sidebarOrderFrozenRef = useRef(false)
  const sidebarReorderGestureActiveRef = useRef(false)
  const releaseSidebarOrder = useCallback(() => {
    clearSidebarOrderQuietTimer()
    if (sidebarReorderGestureActiveRef.current) return
    if (!sidebarOrderFrozenRef.current) return
    sidebarOrderFrozenRef.current = false
    setFrozenSidebarOrders(null)
  }, [clearSidebarOrderQuietTimer])
  const holdSidebarOrder = useCallback(() => {
    clearSidebarOrderQuietTimer()
    // A pointer resting motionless over the list is not aiming at a row, so the
    // list goes live again after a quiet period. Movement restarts it.
    sidebarOrderQuietTimerRef.current = setTimeout(() => {
      sidebarOrderQuietTimerRef.current = null
      if (sidebarReorderGestureActiveRef.current) return
      sidebarOrderFrozenRef.current = false
      setFrozenSidebarOrders(null)
    }, CODEVALANCHE_STUDIO_SIDEBAR_ORDER_FREEZE_QUIET_MS)
    // Already frozen: the snapshot taken on entry stands, and no later one
    // replaces it. Only the very first move over the list schedules a render.
    if (sidebarOrderFrozenRef.current) return
    sidebarOrderFrozenRef.current = true
    setFrozenSidebarOrders({ ...sidebarOrderSnapshotRef.current })
  }, [clearSidebarOrderQuietTimer])
  useEffect(() => clearSidebarOrderQuietTimer, [clearSidebarOrderQuietTimer])

  function withHeldSidebarOrder<T>(listId: string, entries: T[], keyOf: (entry: T) => string): T[] {
    const held = freezeCodevalancheStudioSidebarOrder({
      entries,
      keyOf,
      frozenOrder: frozenSidebarOrders?.[listId] ?? null,
    })
    sidebarOrderSnapshotRef.current[listId] = readCodevalancheStudioSidebarOrder(held, keyOf)
    return held
  }
  const adoptHeldSidebarOrder = useCallback((listId: string, ids: string[]) => {
    sidebarOrderSnapshotRef.current[listId] = ids
    if (sidebarOrderFrozenRef.current) setFrozenSidebarOrders((current) => current ? { ...current, [listId]: ids } : current)
  }, [])
  const setSidebarReorderGestureActive = (active: boolean) => {
    sidebarReorderGestureActiveRef.current = active
    holdSidebarOrder()
  }
  return { withHeldSidebarOrder, adoptHeldSidebarOrder, holdSidebarOrder, releaseSidebarOrder, setSidebarReorderGestureActive }
}
