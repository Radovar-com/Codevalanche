import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS } from "../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { CODEVALANCHE_SETTINGS_SEARCH_KEYS } from "../../app/studio/settings/_components/codevalancheSettingsSearchSchema.ts"

const settings = new URL("../../app/studio/settings/_components/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, settings), "utf8")

test("Help & Diagnostics keeps log export and feedback without loading the process list", () => {
  const panel = [
    "CodevalancheDesktopSettingsPanel.tsx", "DesktopDeferredSettingsSection.tsx",
    "desktopSettingsSections.tsx", "desktopSettingsSectionState.ts",
  ].map(read).join("\n")
  const help = panel.match(/section="feedback"[\s\S]*?<\/CodevalancheDesktopDeferredSettingsSection>/u)?.[0]
  assert.ok(help)
  assert.match(help, /<CodevalancheExportLogsSection\b/u)
  assert.match(help, /<CodevalancheProvideFeedbackPanel\b/u)
  assert.doesNotMatch(panel, /CodevalancheProcesses(?:Section|View)|readCodevalancheProcesses|settings\.processes\./u)
})

test("Settings navigation and localized Help search do not advertise the process list", () => {
  const navigation = read("codevalancheDesktopSettingsNavigation.ts")
  assert.doesNotMatch(navigation, /settings\.processes\./u)
  const keys = CODEVALANCHE_SETTINGS_SEARCH_KEYS.feedback
  assert.ok(keys && keys.includes("settings.feedback.title"))
  assert.equal(keys.some(key => key.startsWith("settings.processes.")), false)
})

test("the retired process list has no Settings translations or native route", () => {
  const keys: readonly string[] = CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS.map(({ key }) => key)
  assert.ok(keys.includes("settings.exportLogs.title"))
  assert.equal(keys.some(key => key.startsWith("settings.processes.")), false)

  const root = new URL("../../", import.meta.url)
  const routes = readFileSync(new URL("contracts/workspace_routes.json", root), "utf8")
  const extensions = readFileSync(new URL("desktop/src-tauri/src/native_route_extensions.rs", root), "utf8")
  assert.doesNotMatch(routes, /diagnostics\/processes/u)
  assert.doesNotMatch(extensions, /native_route_processes\.rs/u)
})
