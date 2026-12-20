"use client"

import { useEffect, useState } from "react"

/**
 * Whether Back and Forward have anywhere to go.
 *
 * `null` means UNKNOWN, and unknown leaves the buttons enabled. Only the
 * Navigation API can answer this — `history.length` counts entries in both
 * directions and cannot tell you which side you are on — so on a runtime that
 * does not expose it the honest move is to keep offering the control rather
 * than to grey out a button that might well work.
 */
export type CodevalancheNavigationAvailability = {
  readonly canGoBack: boolean | null
  readonly canGoForward: boolean | null
}

type NavigationLike = {
  canGoBack?: boolean
  canGoForward?: boolean
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

function readNavigation(): NavigationLike | null {
  if (typeof window === "undefined") return null
  const candidate = (window as typeof window & { navigation?: NavigationLike }).navigation
  if (!candidate || typeof candidate.canGoForward !== "boolean") return null
  return candidate
}

export function useCodevalancheNavigationAvailability(): CodevalancheNavigationAvailability {
  // Starts unknown so the server render and the first client render agree; the
  // effect below is what corrects it once `navigation` is observable.
  const [availability, setAvailability] = useState<CodevalancheNavigationAvailability>({
    canGoBack: null,
    canGoForward: null,
  })

  useEffect(() => {
    const navigation = readNavigation()
    if (!navigation) return
    let scheduledFrame: number | null = null
    const read = () => {
      setAvailability({
        canGoBack: navigation.canGoBack ?? null,
        canGoForward: navigation.canGoForward ?? null,
      })
    }
    // Navigation events can fire synchronously while Next/React is committing
    // history work in an insertion effect. A setState from that stack is
    // forbidden and warns in development. One frame both leaves the commit and
    // coalesces the paired currententrychange/navigatesuccess notifications.
    const scheduleRead = () => {
      if (scheduledFrame !== null) return
      scheduledFrame = window.requestAnimationFrame(() => {
        scheduledFrame = null
        read()
      })
    }
    read()
    // `currententrychange` fires after the entry actually moved, which is the
    // point at which both flags are true again. `navigatesuccess` covers the
    // pushes that add an entry ahead of the current one.
    const events = ["currententrychange", "navigatesuccess"]
    for (const event of events) navigation.addEventListener?.(event, scheduleRead)
    return () => {
      for (const event of events) navigation.removeEventListener?.(event, scheduleRead)
      if (scheduledFrame !== null) window.cancelAnimationFrame(scheduledFrame)
    }
  }, [])

  return availability
}
