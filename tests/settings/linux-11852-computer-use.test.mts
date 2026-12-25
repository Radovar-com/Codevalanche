import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isCodevalancheComputerUseUnsupportedOnDesktop } from "../../app/studio/settings/_components/codevalancheDesktopComputerUseSettingsModel.ts"
import { CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS } from "../../lib/localization/codevalancheSettingsLocaleKeys.ts"

// Linux 1.1.85.2 check: Computer use could be switched on in Settings although
// no Linux host exists (capture, accessibility, input all grey), and the agent
// then found no desktop tool. Owner rule: hide what cannot work, say why.
test("Computer use is unsupported only on the Linux desktop", () => {
  assert.equal(isCodevalancheComputerUseUnsupportedOnDesktop("linux"), true)
  for (const platform of ["windows", "macos", "web", null, undefined]) {
    assert.equal(isCodevalancheComputerUseUnsupportedOnDesktop(platform), false, String(platform))
  }
})

test("on Linux the switch is not rendered and the reason is; the Tools list never reads On", () => {
  const read = (file: string) => readFileSync(new URL(`../../app/studio/settings/_components/${file}`, import.meta.url), "utf8")
  const section = read("CodevalancheDesktopSettingsComputerUseSection.tsx")
  assert.match(section, /isCodevalancheComputerUseUnsupportedOnDesktop\(readCodevalancheDesktopModeFromGlobal\(\)\.platform\)/u)
  const gate = section.indexOf("{unsupportedHere ? (")
  const toggle = section.indexOf("<ToggleRow")
  assert.ok(gate > 0 && toggle > gate, "the switch sits in the non-Linux branch")
  assert.match(section.slice(gate, toggle), /settingsT\("settings\.computerUse\.unavailableOnLinux"\)/u)
  assert.match(section.slice(gate, toggle), /\) : \(/u, "Linux shows the reason INSTEAD of the switch, not beside it")
  const panel = read("CodevalancheDesktopSettingsPanel.tsx")
  assert.match(panel, /\.enabled\s*&& !isCodevalancheComputerUseUnsupportedOnDesktop\(readCodevalancheDesktopModeFromGlobal\(\)\.platform\)/u)
})

test("the Linux sentence is declared and translated in all 17 locales", () => {
  const key = "settings.computerUse.unavailableOnLinux"
  const declared = new Set((CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS as readonly { key: string }[]).map((entry) => entry.key))
  assert.ok(declared.has(key))
  for (const locale of ["en", "ro", "de", "es", "fr", "it", "ptBR", "ru", "ta", "tr", "ar", "hi", "id", "ja", "ko", "vi", "zhHans", "zhHant"]) {
    const bundle = readFileSync(new URL(`../../lib/localization/bundles/${locale}Settings.ts`, import.meta.url), "utf8")
    assert.match(bundle, new RegExp(`"${key.replaceAll(".", "\\.")}": "[^"]+"`, "u"), locale)
  }
})
