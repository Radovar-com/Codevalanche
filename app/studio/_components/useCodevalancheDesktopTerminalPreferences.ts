"use client"

import { useCodevalancheDesktopDetectedShells } from "./useCodevalancheDesktopDetectedShells"
import { useCallback, useEffect, useRef, useState } from "react"

import { normalizeCodevalancheDesktopTerminalSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheDesktopTerminalSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { createCodevalancheDesktopSettingsReader } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import type { CodevalancheDesktopTerminalDisplaySettings } from "@/lib/desktop/settings/index.ts"
import {
  resolveCodevalancheDesktopIntegratedShell,
  type CodevalancheDesktopDetectedShell,
  type CodevalancheDesktopIntegratedShellResolution,
} from "@/lib/desktop/codevalancheDesktopTerminalShellCatalog"

import { saveCodevalancheDesktopTerminalDisplay } from "./codevalancheStudioTerminalDisplaySave"

export type CodevalancheDesktopTerminalPreferences = {
  readonly settings: CodevalancheDesktopTerminalSettings
  readonly detectedShells: readonly CodevalancheDesktopDetectedShell[]
  /** What a NEW interactive session should launch, and why. */
  readonly shell: CodevalancheDesktopIntegratedShellResolution
  /**
   * True once the saved preference and the detected shells have both been
   * read (or failed to read). A terminal that opens by itself waits for this,
   * so it starts the chosen shell rather than the defaults of a first render.
   */
  readonly ready: boolean
  /**
   * How the terminal draws (the ⋮ menu: cursor style, blinking, copy on
   * select, scrollback). A change shows at once, before it is saved.
   */
  readonly display: CodevalancheDesktopTerminalDisplaySettings
  /** Applies a display change now and saves it in the settings file. */
  readonly updateDisplay: (change: Partial<CodevalancheDesktopTerminalDisplaySettings>) => void
  /** The last display change applies here but could not be saved. */
  readonly displaySaveFailed: boolean
  /**
   * The list of installed shells did not come back (28 Nov 2026): the engine
   * did not answer in time (`timeout`) or could not be reached. The terminal
   * still opens on Auto; the surface says so and offers Retry.
   */
  readonly shellsReadFailure: "timeout" | "unreachable" | null
  /** Reads the installed shells again. */
  readonly retryShells: () => void
}

function pickTerminalDisplay(settings: CodevalancheDesktopTerminalSettings): CodevalancheDesktopTerminalDisplaySettings {
  return {
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
    copyOnSelect: settings.copyOnSelect,
    scrollbackLines: settings.scrollbackLines,
  }
}

/**
 * The stored terminal preferences, met with the shells this machine really has.
 *
 * WHY IT RE-READS ON A WINDOW EVENT. Settings live in a different React tree
 * (the Settings dialog), so a preference saved there has to reach the Studio
 * shell without an app restart. The dialog already dispatches
 * `codevalanche-desktop-settings-changed`; subscribing removes the whole class
 * of "I changed it and nothing happened" reports.
 *
 * WHY DETECTION IS PART OF THE ANSWER. The preference is stored and the machine
 * changes underneath it. Resolving here means the terminal opens in a shell
 * that exists, and the surface can say WHICH shell — rather than echoing a
 * setting that names an executable nobody has anymore.
 *
 * Both reads fail soft to the defaults. A terminal the user asked for must open
 * even when Settings cannot be read; Auto is exactly what Codevalanche did
 * before this preference existed.
 */
export function useCodevalancheDesktopTerminalPreferences(): CodevalancheDesktopTerminalPreferences {
  const [settings, setSettings] = useState<CodevalancheDesktopTerminalSettings>(
    () => normalizeCodevalancheDesktopTerminalSettings(undefined),
  )
  const { shells: detectedShells, probed, failure: shellsReadFailure, refresh: retryShells } = useCodevalancheDesktopDetectedShells()
  const [settingsRead, setSettingsRead] = useState(false)
  const [timedOut, setTimedOut] = useState(false)

  useEffect(() => {
    let cancelled = false

    // The preference reader is ordered: the mount read and the read the save's
    // event starts overlap, and the older reply must not put the previous shell
    // back. Failure still leaves the last good value in place.
    const preferences = createCodevalancheDesktopSettingsReader({
      read: () => fetchCodevalancheDesktopSettings(),
      select: (result) => normalizeCodevalancheDesktopTerminalSettings(result.settings.terminal),
      publish: setSettings,
      // This reader deliberately follows a document the server answered even
      // when it is not `ok`: the terminal must open on today's defaults rather
      // than refuse, which is what it did before the preference existed.
      requireOk: false,
    })

    void preferences.load().catch(() => undefined).finally(() => { if (!cancelled) setSettingsRead(true) })
    // A read that never answers must not keep a terminal from opening: after
    // four seconds the terminal opens on whatever is known, as it always did.
    const readyCeiling = setTimeout(() => {
      if (cancelled) return
      setTimedOut(true)
    }, 4_000)
    // Re-detect on the same event: installing Git and changing the setting are
    // the same user action from the user's point of view, and one refresh
    // covering both is one fewer stale list.
    const handleChanged = (event: Event) => {
      preferences.handleChanged(event)
      retryShells()
    }
    window.addEventListener("codevalanche-desktop-settings-changed", handleChanged)
    return () => {
      cancelled = true
      clearTimeout(readyCeiling)
      preferences.cancel()
      window.removeEventListener("codevalanche-desktop-settings-changed", handleChanged)
    }
  }, [retryShells])

  // --- the ⋮ menu's display choices --------------------------------------------
  // A choice shows at once; it is kept here until the settings file holds it
  // (or for this window, when it could not be saved).
  const [displayChanges, setDisplayChanges] = useState<Partial<CodevalancheDesktopTerminalDisplaySettings>>({})
  const [displaySaveFailed, setDisplaySaveFailed] = useState(false)
  // One save at a time, in the order they were chosen: each reads the
  // document the previous one wrote, so no choice overwrites another.
  const displaySavesRef = useRef<Promise<void>>(Promise.resolve())
  const updateDisplay = useCallback((change: Partial<CodevalancheDesktopTerminalDisplaySettings>) => {
    setDisplayChanges((current) => ({ ...current, ...change }))
    setDisplaySaveFailed(false)
    displaySavesRef.current = displaySavesRef.current.then(async () => {
      const saved = await saveCodevalancheDesktopTerminalDisplay(change).catch(() => false)
      if (!saved) {
        setDisplaySaveFailed(true)
        return
      }
      // Saved and published: the settings now say it. A later choice of the
      // same field (still on its way) stays.
      setDisplayChanges((current) => {
        const next: Partial<Record<keyof CodevalancheDesktopTerminalDisplaySettings, unknown>> = { ...current }
        for (const key of Object.keys(change) as (keyof CodevalancheDesktopTerminalDisplaySettings)[]) {
          if (Object.is(next[key], change[key])) delete next[key]
        }
        return next as Partial<CodevalancheDesktopTerminalDisplaySettings>
      })
    })
  }, [])

  return {
    display: { ...pickTerminalDisplay(settings), ...displayChanges },
    updateDisplay,
    displaySaveFailed,
    settings,
    detectedShells,
    shell: resolveCodevalancheDesktopIntegratedShell({
      preference: settings.integratedShell,
      detected: detectedShells,
    }),
    ready: timedOut || (settingsRead && (probed || shellsReadFailure !== null)),
    shellsReadFailure: timedOut && !probed && !shellsReadFailure ? "timeout" : shellsReadFailure,
    retryShells,
  }
}
