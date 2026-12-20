import { useLayoutEffect } from "react"

/**
 * The presence windows are transparent: only the light or the pill shows over
 * the desktop. The Studio's page background is cleared for them.
 */
export function useTransparentPresenceWindow() {
  useLayoutEffect(() => {
    for (const element of [document.documentElement, document.body]) {
      element.style.background = "transparent"
      element.style.overflow = "hidden"
    }
  }, [])
}
