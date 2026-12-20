"use client"

import { useLayoutEffect, type CSSProperties, type ReactNode } from "react"
import { CODEVALANCHE_STUDIO_FRAME_CHANGED_EVENT } from "./codevalancheStudioTabZone.ts"

/** K4: the titlebar tone kept around the frame, at its start, end and bottom. */
const CODEVALANCHE_STUDIO_FRAME_MARGIN = 8
export const CODEVALANCHE_STUDIO_NAVIGATION_RAIL_WIDTH = 52

/** Shared geometry for the workspace and start-screen rails. */
export function CodevalancheStudioShellLayoutFrame(input: {
  collapsed: boolean
  sidebarWidth: number
  isResizing: boolean
  navigationRail?: { contextHidden: boolean }
  style?: CSSProperties
  /**
   * K4 (Maintainer, 13 Nov 2026): the sidebar and what is beside it are one rounded
   * frame under the selected tab, with the titlebar tone only around it.
   */
  frame?: boolean
  children: ReactNode
}) {
  // The tabs can already be mounted on a screen that has no frame yet.
  useLayoutEffect(() => {
    if (!input.frame) return
    const changed = () => { window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_FRAME_CHANGED_EVENT)) }
    changed()
    return changed
  }, [input.frame])
  const sidebarWidth = input.navigationRail?.contextHidden ? CODEVALANCHE_STUDIO_NAVIGATION_RAIL_WIDTH
    : input.navigationRail ? input.sidebarWidth
    : input.frame ? input.sidebarWidth - CODEVALANCHE_STUDIO_FRAME_MARGIN : input.sidebarWidth
  return <div
    data-testid="codevalanche-studio-shell-layout"
    data-sidebar-state={input.collapsed ? "collapsed" : "open"}
    data-resizing={input.isResizing}
    data-cv-frame={input.frame ? "" : undefined}
    data-navigation-rail={input.navigationRail ? "" : undefined}
    className="cv-studio-shell-layout grid min-h-0 flex-1 overflow-hidden bg-[var(--codevalanche-studio-app-bg)]"
    style={{
      ...input.style,
      // The frame's 8 px titlebar margin is part of the width the drag edge measures from the window edge,
      // so the sidebar's edge stays under the pointer.
      "--codevalanche-studio-shell-columns": input.collapsed ? "0 minmax(0, 1fr)" : `${sidebarWidth}px minmax(0, 1fr)`,
      "--cv-studio-navigation-width": input.navigationRail ? `${CODEVALANCHE_STUDIO_NAVIGATION_RAIL_WIDTH}px` : undefined,
      "--codevalanche-studio-sidebar-row-height": input.collapsed ? "0px" : "14rem",
    } as CSSProperties}
  >{input.children}</div>
}
