/**
 * Where the terminal's ⋮ menu choices are kept: the settings file's
 * `terminal` block, beside the integrated shell (no store of their own).
 *
 * Relative imports with extensions, like the voice preferences, so the save
 * is exercised under `node --test` with fakes.
 */
import { normalizeCodevalancheDesktopTerminalSettings } from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsClientResult,
} from "../../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "../../../lib/desktop/settings/index.ts"
import type { CodevalancheDesktopTerminalDisplaySettings } from "../../../lib/desktop/settings/index.ts"

/**
 * Saves a terminal display change in the settings file: the document read
 * now, with only these fields changed, written as a compare-and-set on it.
 * The saved document is published on the settings event, so every other
 * terminal (and an open Settings dialog) takes it without asking again.
 * Resolves false when the file could not be read or written; nothing is
 * published then.
 */
export async function saveCodevalancheDesktopTerminalDisplay(
  change: Partial<CodevalancheDesktopTerminalDisplaySettings>,
  dependencies: {
    readonly read?: () => Promise<CodevalancheDesktopSettingsClientResult>
    readonly save?: typeof saveCodevalancheDesktopSettings
    readonly publish?: (result: CodevalancheDesktopSettingsClientResult) => void
  } = {},
): Promise<boolean> {
  const read = dependencies.read ?? (() => fetchCodevalancheDesktopSettings())
  const current = await read().catch(() => null)
  if (!current?.ok) return false
  const save = dependencies.save ?? saveCodevalancheDesktopSettings
  const saved = await save(
    {
      ...current.settings,
      terminal: normalizeCodevalancheDesktopTerminalSettings({
        ...normalizeCodevalancheDesktopTerminalSettings(current.settings.terminal),
        ...change,
      }),
    },
    undefined,
    { expectedRevision: current.revision },
  ).catch(() => null)
  if (!saved?.ok) return false
  // A write answers with the preferences only; the accounts and CLIs it did
  // not touch are carried over, as the Settings dialog does after its saves.
  const published = saved.runtimeInventory || !current.runtimeInventory
    ? saved
    : { ...saved, runtimeInventory: current.runtimeInventory }
  const publish = dependencies.publish ?? ((settingsResult: CodevalancheDesktopSettingsClientResult) => {
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, {
      // How a terminal draws is not part of which models exist: nobody reloads models.
      detail: { settingsResult, modelAuthorityChanged: false },
    }))
  })
  publish(published)
  return true
}
