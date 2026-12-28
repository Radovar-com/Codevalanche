import { useLayoutEffect, useRef, useState } from "react"

/** The panel beside the conversation. One tool holds it at a time. */
export type WorkshopDock = { target: HTMLElement; claim: (name: "Arcade", close: () => void) => (() => void) | null }

/** The place where the workshop draws itself, null when another tool holds it, undefined while it is not asked for. */
export function useWorkshopTarget(dock: WorkshopDock | null | undefined, creating: boolean, close: () => void) {
  const latest = useRef(close)
  useLayoutEffect(() => { latest.current = close })
  const [target, setTarget] = useState<{ dock: typeof dock; place: HTMLElement | null }>()
  useLayoutEffect(() => {
    const release = creating && dock ? dock.claim("Arcade", () => latest.current()) : null
    setTarget(creating ? { dock, place: release && dock ? dock.target : null } : undefined)
    if (release) return release
  }, [dock, creating])
  return creating && target && target.dock === dock ? target.place : undefined
}
