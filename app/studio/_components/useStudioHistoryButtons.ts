"use client"

import { useEffect } from "react"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"

/**
 * The keys the window itself answers with Back or Forward. On a Mac, Option with an arrow moves the caret;
 * in a terminal Alt with an arrow moves by a word, and on a project's tab it moves the tab.
 */
function movesThroughHistory(event: KeyboardEvent): boolean {
  if (event.key === "BrowserBack" || event.key === "BrowserForward") return true
  return (event.key === "ArrowLeft" || event.key === "ArrowRight") && event.altKey &&
    !event.ctrlKey && !event.metaKey && !event.shiftKey && !/mac/i.test(navigator.platform) &&
    !(event.target instanceof Element && event.target.closest(".xterm, [data-tab-moves]"))
}

/** The mouse's own Back and Forward buttons, and their keys, move through history without the menu, so they ask here. */
export function useStudioHistoryButtons(): void {
  useEffect(() => {
    const ask = (event: Event) => { if (!mayLeaveStudioConversation()) event.preventDefault() }
    const onRelease = (event: MouseEvent) => { if (event.button === 3 || event.button === 4) ask(event) }
    const onKey = (event: KeyboardEvent) => { if (movesThroughHistory(event)) ask(event) }
    window.addEventListener("mouseup", onRelease, true)
    window.addEventListener("keydown", onKey, true)
    return () => {
      window.removeEventListener("mouseup", onRelease, true)
      window.removeEventListener("keydown", onKey, true)
    }
  }, [])
}
