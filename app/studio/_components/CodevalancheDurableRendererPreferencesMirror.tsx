"use client"

import { useEffect } from "react"

import { installStudioDurableRendererPreferencesMirror } from "./containers/studioDurableUiStateClient"

/**
 * Audit UI-04 (26 Sep 2026): keeps what the renderer's preference writers
 * announce (`announceCodevalancheDurableRendererPreference`) for the next boot.
 * Rendered once by the Studio layout, ahead of the page, so it listens before
 * anything below can change a preference.
 */
export function CodevalancheDurableRendererPreferencesMirror() {
  useEffect(() => installStudioDurableRendererPreferencesMirror(), [])
  return null
}
