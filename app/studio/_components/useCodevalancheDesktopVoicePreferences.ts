"use client"

import { useEffect, useState } from "react"

// Relative imports with extensions, like the dictation hook, so the one-time
// move below can be exercised under `node --test` with fakes.
import {
  fetchCodevalancheDesktopSettings,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsClientResult,
} from "../../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import {
  CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT,
  createCodevalancheDesktopSettingsReader,
} from "../../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import {
  clearCodevalancheVoiceLegacyBrowserPreferences,
  createDefaultCodevalancheDesktopVoiceSettings,
  hasCodevalancheVoiceLegacyBrowserPreferences,
  migrateCodevalancheVoiceLegacyBrowserPreferences,
  normalizeCodevalancheDesktopVoiceSettings,
  planCodevalancheVoiceSettingsMigration,
  readCodevalancheVoiceLegacyBrowserPreferences,
  type CodevalancheDesktopVoiceSettings,
} from "../../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"

type CodevalancheVoiceLegacyStorage = Pick<Storage, "getItem" | "removeItem">

function readWindowStorage(): CodevalancheVoiceLegacyStorage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * The legacy window's choices, when it still holds any: what this window used
 * until the settings file answers. Without it, a composer mounted before the
 * move ran would route one clip by the shipped defaults instead of the user's.
 */
function readLegacyFallback(storage: CodevalancheVoiceLegacyStorage | null): CodevalancheDesktopVoiceSettings | null {
  const legacy = readCodevalancheVoiceLegacyBrowserPreferences(storage)
  return hasCodevalancheVoiceLegacyBrowserPreferences(legacy)
    ? migrateCodevalancheVoiceLegacyBrowserPreferences(legacy)
    : null
}

let voiceMigration: Promise<void> | null = null

/** Test-only: allow the one-time move to run again in a fresh case. */
export function resetCodevalancheVoiceSettingsMigrationForTesting(): void {
  voiceMigration = null
}

/**
 * The one-time move of a legacy window's voice keys into the account's
 * settings file. Once per window: two composers mounting together share it.
 *
 * The write is a compare-and-set on the document just read, and the keys are
 * dropped only after the file holds the answer, so a conflict or a refused
 * write costs nothing but a retry on the next launch. The saved document is
 * published on the settings event, which is how an open Settings dialog and
 * every other reader see the moved values without asking again.
 */
export function runCodevalancheVoiceSettingsMigrationOnce(dependencies: {
  readonly storage?: CodevalancheVoiceLegacyStorage | null
  readonly read?: () => Promise<CodevalancheDesktopSettingsClientResult>
  readonly save?: typeof saveCodevalancheDesktopSettings
  readonly publish?: (result: CodevalancheDesktopSettingsClientResult) => void
} = {}): Promise<void> {
  if (voiceMigration) return voiceMigration
  const storage = dependencies.storage === undefined ? readWindowStorage() : dependencies.storage
  const legacy = readCodevalancheVoiceLegacyBrowserPreferences(storage)
  if (!hasCodevalancheVoiceLegacyBrowserPreferences(legacy)) {
    voiceMigration = Promise.resolve()
    return voiceMigration
  }
  voiceMigration = (async () => {
    const read = dependencies.read ?? (() => fetchCodevalancheDesktopSettings())
    const result = await read().catch(() => null)
    if (!result?.ok || !result.writable) return
    const plan = planCodevalancheVoiceSettingsMigration({ storedVoice: result.settings.voice, legacy })
    if (plan.kind === "clear-legacy") {
      clearCodevalancheVoiceLegacyBrowserPreferences(storage)
      return
    }
    if (plan.kind !== "migrate") return
    const save = dependencies.save ?? saveCodevalancheDesktopSettings
    const saved = await save(
      { ...result.settings, voice: plan.voice },
      undefined,
      { expectedRevision: result.revision },
    ).catch(() => null)
    if (!saved?.ok) return
    clearCodevalancheVoiceLegacyBrowserPreferences(storage)
    const publish = dependencies.publish ?? ((settingsResult: CodevalancheDesktopSettingsClientResult) => {
      window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, {
        // Voice is not part of which models exist, so nobody reloads models.
        detail: { settingsResult, modelAuthorityChanged: false },
      }))
    })
    publish(saved)
  })()
  return voiceMigration
}

/**
 * One change to Settings > Voice from outside the Settings dialog (hands-free's
 * first start remembers "Continue with the Windows voice"). A compare-and-set on
 * the document just read, published like the dialog's own saves. False when the
 * file could not take it; the caller carries on either way.
 */
export async function saveCodevalancheDesktopVoicePatch(patch: Partial<CodevalancheDesktopVoiceSettings>): Promise<boolean> {
  const result = await fetchCodevalancheDesktopSettings().catch(() => null)
  if (!result?.ok || !result.writable) return false
  const voice = normalizeCodevalancheDesktopVoiceSettings({ ...normalizeCodevalancheDesktopVoiceSettings(result.settings.voice), ...patch })
  const saved = await saveCodevalancheDesktopSettings({ ...result.settings, voice }, undefined, { expectedRevision: result.revision }).catch(() => null)
  if (!saved?.ok) return false
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, { detail: { settingsResult: saved, modelAuthorityChanged: false } }))
  return true
}

/**
 * Settings > Voice, live, for the composer.
 *
 * Read from the settings file and re-read on the settings event, like the
 * terminal preferences: a choice saved in the Settings dialog reaches an open
 * composer without a reload. Failure keeps the last good value (or the legacy
 * window's choices, or the shipped defaults), never nothing.
 */
export function useCodevalancheDesktopVoicePreferences(enabled = true): CodevalancheDesktopVoiceSettings {
  const [voice, setVoice] = useState<CodevalancheDesktopVoiceSettings>(createDefaultCodevalancheDesktopVoiceSettings)

  useEffect(() => {
    if (!enabled) return
    const legacyFallback = readLegacyFallback(readWindowStorage())
    if (legacyFallback) setVoice(legacyFallback)
    const reader = createCodevalancheDesktopSettingsReader({
      read: () => fetchCodevalancheDesktopSettings(),
      select: (result) => result.settings.voice !== undefined
        ? normalizeCodevalancheDesktopVoiceSettings(result.settings.voice)
        : readLegacyFallback(readWindowStorage()) ?? createDefaultCodevalancheDesktopVoiceSettings(),
      publish: setVoice,
    })
    void reader.load()
    void runCodevalancheVoiceSettingsMigrationOnce()
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, reader.handleChanged)
    return () => {
      reader.cancel()
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, reader.handleChanged)
    }
  }, [enabled])

  return voice
}
