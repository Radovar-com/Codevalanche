"use client"

import { useEffect, useState, type RefObject } from "react"

import type { CodevalancheDesktopUserBrowserBridge } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import {
  CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE,
  createCodevalancheUserBrowserCutoutSender,
  createCodevalancheUserBrowserFloatingCover,
  observeCodevalancheUserBrowserFloatingLayers,
  readCodevalancheUserBrowserScreenshotFrame,
  type CodevalancheUserBrowserFloatingCoverState,
} from "@/lib/codevalanche/browser/codevalancheUserBrowserFloatingCover.ts"

/** The shell's tab tools (`userBrowser.agent`); only its picture of one tab is used here. */
type ScreenshotAgent = (request: { workspaceId: string; action: "screenshot"; tabId: string; owner?: string }) => Promise<unknown>

/**
 * Owner, 14 Oct 2026: a tooltip, card or menu that reaches over a native
 * Browser page shows ON it. The page's window is opened where the layer is; only
 * a layer that wants a still page (or a shell that cannot open the window)
 * freezes it in its place (its picture laid there, the window stepped aside); see
 * `codevalancheUserBrowserFloatingCover.ts`. Off (idle) unless the page is on
 * screen in a native window: no Browser pane, a preview frame, a blank tab or a
 * modal over the page change nothing here.
 */
export function useCodevalancheUserBrowserFloatingCover(input: {
  surfaceRef: RefObject<HTMLElement | null>
  /** The page is on screen in its native window (its tab selected, an address loaded, no modal over it). */
  active: boolean
  bridge: CodevalancheDesktopUserBrowserBridge | null
  workspaceId: string
  tabId: string
  /** The conversation the tab belongs to: the shell pictures its tabs only for it. */
  owner?: string
}): CodevalancheUserBrowserFloatingCoverState {
  const [state, setState] = useState(CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE)
  const { surfaceRef, active, bridge, workspaceId, tabId, owner } = input
  useEffect(() => {
    const surface = surfaceRef.current
    const idle = () => setState((current) => current === CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE ? current : CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE)
    if (!active || !bridge || !surface || typeof document === "undefined") {
      idle()
      return
    }
    // An older shell has no tab pictures: the page then steps aside blank.
    const agent = (bridge as { agent?: unknown }).agent
    const capture = typeof agent === "function"
      ? () => (agent as ScreenshotAgent).call(bridge, { workspaceId, action: "screenshot", tabId, ...(owner ? { owner } : {}) })
        .then(readCodevalancheUserBrowserScreenshotFrame)
      : null
    const cover = createCodevalancheUserBrowserFloatingCover({
      capture,
      prepareFrame: (frame) => {
        const image = new Image()
        image.src = frame
        return image.decode()
      },
      // Two frames: the one that paints the picture, and the next.
      afterPaint: (callback) => {
        let frameId = window.requestAnimationFrame(() => { frameId = window.requestAnimationFrame(callback) })
        return () => window.cancelAnimationFrame(frameId)
      },
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      now: () => performance.now(),
      onChange: setState,
    })
    // Openings in the page's window; without them (an older shell, a refusal) the page freezes instead.
    const cuts = typeof bridge.setTabCutouts === "function"
    let canCut = cuts
    const sender = createCodevalancheUserBrowserCutoutSender({
      send: (cutouts) => bridge.setTabCutouts!(tabId, cutouts),
      onRefused: () => { canCut = false },
    })
    let open = false
    // A press in the page never reaches this document: the window only loses
    // the keyboard while the pointer is outside it. Layers that close on an
    // outside press are told of one. A file dialog opened from a layer leaves
    // the pointer inside, and closes nothing.
    let pointerInside = true
    const onPointerOver = () => { pointerInside = true }
    const onPointerLeave = () => { pointerInside = false }
    const onBlur = () => {
      if (open && !pointerInside) surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }))
    }
    document.addEventListener("pointerover", onPointerOver, true)
    document.documentElement.addEventListener("pointerleave", onPointerLeave)
    window.addEventListener("blur", onBlur)
    const stopObserving = observeCodevalancheUserBrowserFloatingLayers({
      document,
      surface,
      createMutationObserver: (callback) => {
        if (typeof MutationObserver === "undefined") return null
        const observer = new MutationObserver(callback)
        return {
          observe: (target, options) => observer.observe(target as Node, options),
          disconnect: () => observer.disconnect(),
        }
      },
      requestAnimationFrame: (callback) => window.requestAnimationFrame(callback),
      cancelAnimationFrame: (frameId) => window.cancelAnimationFrame(frameId),
      canCut: () => canCut,
      readRadius: (layer) => Number.parseFloat(getComputedStyle(layer.matches("[data-radix-popper-content-wrapper]") ? layer.firstElementChild ?? layer : layer).borderTopLeftRadius),
      onChange: (layers) => {
        open = layers.cutouts.length > 0
        sender.set(layers.cutouts)
        cover.setCovered(layers.freeze)
        // A refusal (a tab still being created) holds only for the layers it met.
        if (!open && !layers.freeze) canCut = cuts
      },
    })
    return () => {
      stopObserving()
      sender.dispose()
      document.removeEventListener("pointerover", onPointerOver, true)
      document.documentElement.removeEventListener("pointerleave", onPointerLeave)
      window.removeEventListener("blur", onBlur)
      cover.dispose()
      idle()
    }
  }, [surfaceRef, active, bridge, workspaceId, tabId, owner])
  return state
}
