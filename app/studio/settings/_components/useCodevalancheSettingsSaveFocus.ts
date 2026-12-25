import { useEffect, useRef, type RefObject } from "react"

/**
 * Keep the person on the control they just used while Settings saves it.
 *
 * Controls are disabled during a save, and a disabled control cannot hold focus:
 * it drops to the window itself, so a keyboard or screen reader user starts
 * again from the top after every change. When the save ends, focus goes back to
 * the last control used, unless the person has moved to another one.
 */
export function useCodevalancheSettingsSaveFocus(panelRef: RefObject<HTMLElement | null>, isSaving: boolean): void {
  const lastControlRef = useRef<HTMLElement | null>(null)
  const wasSavingRef = useRef(false)

  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) lastControlRef.current = event.target
    }
    panel.addEventListener("focusin", remember)
    return () => panel.removeEventListener("focusin", remember)
  }, [panelRef])

  useEffect(() => {
    const finished = wasSavingRef.current && !isSaving
    wasSavingRef.current = isSaving
    const panel = panelRef.current
    const control = lastControlRef.current
    if (!finished || !panel || !control?.isConnected) return
    const active = document.activeElement
    // Only the page or the window around the panel holds focus: nobody chose that.
    if (active === null || active === control || active === document.body || active.contains(panel)) {
      control.focus({ preventScroll: true })
    }
  }, [isSaving, panelRef])
}
