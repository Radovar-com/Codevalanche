"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

import {
  CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  CODEVALANCHE_ACTIVITY_INBOX_LEGACY_STORAGE_KEY,
  CODEVALANCHE_ACTIVITY_INBOX_PREFERENCES_CHANGED_EVENT,
  CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY,
  parseCodevalancheActivityInboxPreferences,
  readCodevalancheActivityInboxPreferences,
  serializeCodevalancheActivityInboxPreferences,
  setCodevalancheActivityInboxModuleVisible,
  setCodevalancheActivityInboxPanelDefaultOpen,
  type CodevalancheActivityInboxModuleId,
  type CodevalancheActivityInboxPreferences,
} from "../../../lib/ui/activity-inbox-preferences.ts"
import { CODEVALANCHE_ACTIVITY_OVERLAY_SESSION_AUTO_OPEN } from "./codevalancheStudioActivityOverlayAutoOpen.ts"

/**
 * React binding over the canonical Activity Inbox preference schema.
 *
 * The schema, the defaults and the migration live in
 * `lib/ui/activity-inbox-preferences.ts` and are shared with the Settings
 * section and the restore-defaults registry. This file adds exactly two things
 * React needs and a pure module must not have: reading the browser's storage,
 * and telling every mounted surface when the document changed.
 *
 * BOTH SURFACES ARE IN ONE DOCUMENT. The Settings dialog renders inside the same
 * window as the overlay it configures, and `storage` events fire only in OTHER
 * windows. So a write publishes a same-document event as well; without it,
 * flipping a switch in Settings would leave the open overlay unchanged, which is
 * the definition of a control with no runtime effect.
 */

/**
 * The overlay's section order, including the sections that carry no switch.
 *
 * Kept as one list because ORDER is a product decision that spans both kinds:
 * the run statuses sit above Environment whether or not Repository is on. The
 * two conversation sections were renamed with the labels they show — `pinned`
 * became `pinned_messages`, `markers` became `text_markers` — so this list and
 * the module ids speak one vocabulary.
 */
export const CODEVALANCHE_STUDIO_ACTIVITY_SECTION_ORDER = [
  "automations",
  "title",
  "studio_folder",
  "changes",
  "environment",
  "branch",
  "git_actions",
  "local_servers",
  "usage",
  "repository",
  "pull_request",
  "output",
  "editor",
  "recap",
  "pinned_messages",
  "text_markers",
  "project_instructions",
  "notepad",
  "codevalanche_attention",
  "codevalanche_now",
  "codevalanche_outputs",
  "codevalanche_computer_use",
  "codevalanche_browser",
  "codevalanche_sources",
  "codevalanche_background",
  "codevalanche_restore_points",
  "codevalanche_provider_health",
  "codevalanche_aggregate_usage",
  "codevalanche_environment_file",
] as const

function readStoredPreferences(): CodevalancheActivityInboxPreferences {
  if (typeof window === "undefined") return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  try {
    return readCodevalancheActivityInboxPreferences(window.localStorage)
  } catch {
    return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  }
}

function publishPreferences(next: CodevalancheActivityInboxPreferences) {
  const serialized = serializeCodevalancheActivityInboxPreferences(next)
  try {
    window.localStorage.setItem(CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY, serialized)
  } catch {
    // Storage can be denied outright. The choice still applies to this session,
    // and the event below still reaches the other surface in this window.
  }
  // Audit UI-04: kept for the next boot, whose localStorage starts empty.
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY, serialized)
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_ACTIVITY_INBOX_PREFERENCES_CHANGED_EVENT, {
    detail: serialized,
  }))
}

export type CodevalancheStudioActivitySettingsBinding = {
  readonly preferences: CodevalancheActivityInboxPreferences
  /** False on the first render, while `preferences` still holds the defaults. */
  readonly preferencesRead: boolean
  readonly setModuleVisible: (moduleId: CodevalancheActivityInboxModuleId, visible: boolean) => void
  readonly setPanelDefaultOpen: (open: boolean) => void
}

export function useCodevalancheStudioActivitySettings(): CodevalancheStudioActivitySettingsBinding {
  // Null until the stored document was read.
  const [read, setPreferences] = useState<CodevalancheActivityInboxPreferences | null>(null)
  const preferences = read ?? CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES, preferencesRead = read !== null
  // The write path reads the current document from here rather than from a
  // state updater: an updater that also wrote storage and dispatched an event
  // would do both twice under React's double-invocation in development.
  const preferencesRef = useRef(preferences)
  const adopt = useCallback((next: CodevalancheActivityInboxPreferences) => {
    preferencesRef.current = next
    setPreferences(next)
  }, [])

  useEffect(() => {
    adopt(readStoredPreferences())

    const onSameDocumentChange = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail
      if (typeof detail !== "string") {
        adopt(readStoredPreferences())
        return
      }
      try {
        adopt(parseCodevalancheActivityInboxPreferences(JSON.parse(detail)))
      } catch {
        adopt(readStoredPreferences())
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (
        event.key !== CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY
        && event.key !== CODEVALANCHE_ACTIVITY_INBOX_LEGACY_STORAGE_KEY
      ) return
      adopt(readStoredPreferences())
    }

    window.addEventListener(CODEVALANCHE_ACTIVITY_INBOX_PREFERENCES_CHANGED_EVENT, onSameDocumentChange)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener(CODEVALANCHE_ACTIVITY_INBOX_PREFERENCES_CHANGED_EVENT, onSameDocumentChange)
      window.removeEventListener("storage", onStorage)
    }
  }, [adopt])

  const setModuleVisible = useCallback((moduleId: CodevalancheActivityInboxModuleId, visible: boolean) => {
    const next = setCodevalancheActivityInboxModuleVisible(preferencesRef.current, moduleId, visible)
    adopt(next)
    publishPreferences(next)
  }, [adopt])

  const setPanelDefaultOpen = useCallback((open: boolean) => {
    CODEVALANCHE_ACTIVITY_OVERLAY_SESSION_AUTO_OPEN.spend()
    const next = setCodevalancheActivityInboxPanelDefaultOpen(preferencesRef.current, open)
    adopt(next)
    publishPreferences(next)
  }, [adopt])

  return { preferences, preferencesRead, setModuleVisible, setPanelDefaultOpen }
}
