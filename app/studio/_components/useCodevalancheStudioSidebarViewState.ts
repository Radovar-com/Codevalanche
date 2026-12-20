"use client"

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import { parseSidebarViewState, type SidebarViewState } from "./codevalancheStudioSidebarViewState.ts"

type Input = {
  contentReady: boolean
  scope: string
  navRef: RefObject<HTMLElement | null>
  state: Omit<SidebarViewState, "version" | "scrollTop">
  restore: (value: SidebarViewState) => void
}

/** Waits for asynchronously loaded rows before restoring, and never steals focus on reload. */
export function useCodevalancheStudioSidebarViewState(input: Input) {
  const latest = useRef(input)
  latest.current = input
  const settleRestoreRef = useRef<(() => void) | null>(null)
  const saveRef = useRef<(() => void) | null>(null)
  useLayoutEffect(() => {
    const nav = input.navRef.current
    const scroller = nav?.querySelector<HTMLElement>("[data-sidebar-reorder-scope]")
    if (!scroller) return
    const key = `codevalanche-studio:sidebar-view:${input.scope}`
    let saved: SidebarViewState | null = null
    try { saved = parseSidebarViewState(localStorage.getItem(key)) } catch { /* Storage may be disabled. */ }
    let restoring = saved !== null
    let timer: ReturnType<typeof setTimeout> | undefined
    if (saved) latest.current.restore(saved)
    const restoreScroll = (clamp = false) => {
      if (!restoring || !saved) return
      // Do not clamp a saved offset against a provisional, still empty list.
      if (!clamp && scroller.scrollHeight - scroller.clientHeight + 1 < saved.scrollTop) return
      scroller.scrollTop = saved.scrollTop
      restoring = false
      scheduleSave()
    }
    const save = () => {
      if (restoring) return
      try { localStorage.setItem(key, JSON.stringify({ version: 1, ...latest.current.state, scrollTop: scroller.scrollTop })) } catch { /* In-memory navigation still works. */ }
    }
    saveRef.current = save
    const scheduleSave = () => { clearTimeout(timer); timer = setTimeout(save, 120) }
    const takeOver = () => { restoring = false; scheduleSave() }
    const observer = new MutationObserver(() => restoreScroll())
    observer.observe(scroller, { childList: true, subtree: true, attributes: true })
    const size = new ResizeObserver(() => restoreScroll())
    size.observe(scroller)
    settleRestoreRef.current = () => { if (latest.current.contentReady) restoreScroll(true) }
    restoreScroll()
    scroller.addEventListener("scroll", scheduleSave, { passive: true })
    scroller.addEventListener("wheel", takeOver, { passive: true })
    scroller.addEventListener("pointerdown", takeOver)
    scroller.addEventListener("keydown", takeOver)
    window.addEventListener("pagehide", save)
    return () => {
      clearTimeout(timer); save(); saveRef.current = null; settleRestoreRef.current = null
      observer.disconnect(); size.disconnect()
      scroller.removeEventListener("scroll", scheduleSave)
      scroller.removeEventListener("wheel", takeOver)
      scroller.removeEventListener("pointerdown", takeOver)
      scroller.removeEventListener("keydown", takeOver)
      window.removeEventListener("pagehide", save)
    }
  }, [input.scope, input.navRef])
  // The caller builds `state` as a fresh literal on every render. Keyed by its
  // content, the save runs when the view state changes, not on every sidebar
  // render (each keystroke and running-work tick was a synchronous
  // localStorage write; performance audit, 7 Nov 2026). Scroll is saved by its
  // own listener, on pagehide and on unmount.
  const stateKey = JSON.stringify(input.state)
  useEffect(() => {
    saveRef.current?.()
    // Let loader effects and restored section state commit before clamping a shorter final list.
    const timer = setTimeout(() => settleRestoreRef.current?.(), 0)
    return () => clearTimeout(timer)
  }, [stateKey, input.contentReady])
}
