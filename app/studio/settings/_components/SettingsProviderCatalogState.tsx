"use client"

/**
 * THE ONE SUBSCRIPTION SETTINGS HOLDS ON THE MODELS AUTHORITY, AND THE LINE IT
 * DRAWS - lot D9 (mandate 2026-09-13), closing P5's partial acceptance.
 *
 * The hook subscribes to the snapshot the models client leaves behind; it does
 * not own a fetch, a cache or a timer. That is the point: the composer and this
 * card read the SAME answer, so they cannot disagree about a provider. The one
 * request this module can cause is a bounded cold observation - when nothing in the app
 * has asked the authority yet, which happens on the screens where no composer
 * is mounted (the start screen, the recovery screen) and where the AI Providers
 * card is exactly what the user came for. Once per session, through the same
 * client every other surface uses; that owner completes an explicitly pending answer.
 */

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { useEffect, useSyncExternalStore } from "react"

import {
  readCodevalancheDesktopModelsAuthoritySnapshot,
  subscribeCodevalancheDesktopModelsAuthoritySnapshot,
} from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"

/**
 * At most one cold read per app session. Module scope rather than component
 * state because the AI Providers section mounts and unmounts every time the
 * dialog opens, and a per-mount guard would turn "read once" into "read every
 * time Settings is opened".
 */
let coldReadStarted = false

export function useCodevalancheSettingsProviderCatalogSnapshot(
  options: { readonly readWhenCold?: boolean } = {},
) {
  const snapshot = useSyncExternalStore(
    subscribeCodevalancheDesktopModelsAuthoritySnapshot,
    readCodevalancheDesktopModelsAuthoritySnapshot,
    readCodevalancheDesktopModelsAuthoritySnapshot,
  )
  const readWhenCold = options.readWhenCold !== false
  useEffect(() => {
    const pendingAnswer = snapshot?.answerError === null && (snapshot.presentation?.revalidating === true
      || snapshot.presentation?.providerCatalogs?.some(entry => entry.state === "loading") === true)
    if (!readWhenCold || coldReadStarted || snapshot !== null && !pendingAnswer) return
    coldReadStarted = true
    // Imported here, not at module scope: this is the only path that needs the
    // client, and Settings must not pull the models client into its bundle for
    // the far more common case where the composer has already answered.
    void import("@/lib/desktop/codevalancheDesktopModelPickerClient")
      .then((module) => module.completeCodevalancheDesktopModelsColdRead(codevalancheRouteFetch))
      .catch(() => {
        // The client never throws for a refused authority; this catch covers
        // the import itself. Leaving the card on "not checked yet" is the
        // honest outcome and a later read by any surface still corrects it.
        coldReadStarted = false
      })
  }, [readWhenCold, snapshot])
  return snapshot
}
