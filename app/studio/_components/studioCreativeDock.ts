"use client"
import { createContext, useLayoutEffect, useRef, useState } from "react"

export type CreativeTool = "Mix" | "Arcade"
type CreativeDock = {
  target: HTMLDivElement
  claim: (name: CreativeTool, close: () => void) => (() => void) | null
  /** Brings back a tool that was set aside. */
  show: () => void
  /** How the tool answered a request for its place: true just before it closes for it, false when anything else happened first. */
  settle: (closing: boolean) => void
}

// A temporary editing surface belongs to this workspace, never to the last
// window to request one. The chat and any existing panes keep their owners.
export const CreativeRail = createContext<{tool:CreativeTool, visible:boolean, toggle?:()=>void, /** Closes the tool that is open, which may ask first, then does this. */ replace?:(next:()=>void)=>void}|null>(null)
export const CreativeVisible = createContext(true)
/** The game workshop is beside this chat: what is typed there is about the game. */
export const WorkshopBeside = createContext(false)
export const StudioCreativeDock = createContext<CreativeDock | null>(null)

export function useCreativeTarget(dock: CreativeDock | null, tool: CreativeTool, active: boolean, close: () => void) {
  const latest = useRef(close)
  useLayoutEffect(() => { latest.current = close })
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const release = active && dock ? dock.claim(tool, () => latest.current()) : null
    setTarget(release && dock ? dock.target : null)
    if (release) return release
  }, [dock, tool, active])
  return active && target === dock?.target ? target : null
}
