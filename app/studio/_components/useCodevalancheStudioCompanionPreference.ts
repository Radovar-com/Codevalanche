"use client"

/**
 * Codevalanche Companion — reading and writing the preference from the composer.
 *
 * ONE READ, THEN EVENTS. The composer must not poll the settings route for a
 * decoration; it reads once on mount and then listens for the same
 * `codevalanche-desktop-settings-changed` event the Settings dialog already
 * broadcasts, so picking a new pet in Settings changes the pet on the composer
 * without a refresh and without a timer.
 *
 * A LOST SCORE IS NOT AN ERROR. Persisting a game result re-reads the settings
 * document and PUTs the whole thing, exactly like every other settings writer;
 * if that write loses a compare-and-set race with the Settings dialog, the
 * score is dropped and nothing is shown. A toast that says "your tic-tac-toe
 * win could not be saved" would be worse than the missing win.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  createDefaultCodevalancheDesktopCompanionSettings,
  normalizeCodevalancheDesktopCompanionSettings,
  type CodevalancheDesktopCompanionSettings,
} from "@/lib/desktop/settings/codevalancheDesktopCompanionSettings"
import {
  fetchCodevalancheDesktopSettings,
  saveCodevalancheDesktopSettings,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import type { CompanionPetPosition } from "@/lib/companion/companionPetPosition"
import type { CompanionScoreRecord } from "@/lib/companion/companionScores"

export const CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT = "codevalanche-desktop-settings-changed"

export type CodevalancheStudioCompanionPreference = {
  readonly companion: CodevalancheDesktopCompanionSettings
  /** False until the first read lands, so nothing flashes the default pet. */
  readonly ready: boolean
  readonly persistScores: (scores: readonly CompanionScoreRecord[]) => void
  /** Where the user put the pet. One write per drop, arrow press or reset. */
  readonly persistPosition: (position: CompanionPetPosition) => void
  readonly hide: () => void
}

export function useCodevalancheStudioCompanionPreference(mayPersist?: () => boolean): CodevalancheStudioCompanionPreference {
  const [companion, setCompanion] = useState<CodevalancheDesktopCompanionSettings>(
    createDefaultCodevalancheDesktopCompanionSettings,
  )
  const [ready, setReady] = useState(false)
  const writing = useRef(false)

  useEffect(() => {
    let active = true
    const load = async () => {
      const result = await fetchCodevalancheDesktopSettings()
      if (!active) return
      setCompanion(normalizeCodevalancheDesktopCompanionSettings(result.settings.companion))
      setReady(true)
    }
    void load()
    const onChanged = () => void load()
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, onChanged)
    return () => {
      active = false
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, onChanged)
    }
  }, [])

  /**
   * One writer for every field of the block, with a one-slot queue.
   *
   * WHY A QUEUE AND NOT A SECOND DROPPED WRITE. Scores are written once at the
   * end of a game, so dropping a colliding write cost at most one round. A
   * POSITION is written on every arrow press, and a keyboard user holding an
   * arrow produces a burst — dropping the collisions there would leave the
   * stored position several steps behind the pet on screen, which the next
   * restart would then "restore" to the wrong place. So a write that arrives
   * while another is in flight is remembered (last one wins, merged) and sent
   * when the current one finishes. It is still fire-and-forget and still
   * silent: a lost decoration coordinate is not worth a toast.
   */
  const pending = useRef<Partial<CodevalancheDesktopCompanionSettings> | null>(null)

  const persistPatch = useCallback((patch: Partial<CodevalancheDesktopCompanionSettings>) => {
    // Optimistic locally so the pet is where the user dropped it immediately;
    // the write catches up, or quietly does not.
    setCompanion((current) => ({ ...current, ...patch }))
    pending.current = { ...(pending.current ?? {}), ...patch }
    if (writing.current) return
    writing.current = true
    void (async () => {
      try {
        while (pending.current) {
          const next = pending.current
          pending.current = null
          const current = await fetchCodevalancheDesktopSettings()
          if (!current.ok || !current.writable || (mayPersist && !mayPersist())) { pending.current = null; return }
          await saveCodevalancheDesktopSettings({
            ...current.settings,
            companion: normalizeCodevalancheDesktopCompanionSettings({
              ...normalizeCodevalancheDesktopCompanionSettings(current.settings.companion),
              ...next,
            }),
          }, undefined, { expectedRevision: current.revision })
        }
      } catch {
        // Deliberately silent (see the file header): what was waiting is dropped, not retried.
        pending.current = null
      } finally {
        writing.current = false
      }
    })()
  }, [mayPersist])

  const persistScores = useCallback(
    (scores: readonly CompanionScoreRecord[]) => persistPatch({ scores }),
    [persistPatch],
  )

  const persistPosition = useCallback(
    (position: CompanionPetPosition) => persistPatch({ position }),
    [persistPatch],
  )

  const hide = useCallback(() => persistPatch({ enabled: false }), [persistPatch])

  return { companion, ready, persistScores, persistPosition, hide }
}
