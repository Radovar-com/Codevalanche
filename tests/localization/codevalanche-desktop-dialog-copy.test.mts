// "Open Local Workspace" titled the folder dialog in every language: the desktop shell held its own English
// words. It now reads the Studio's, from a copy this test keeps equal to all eighteen bundles.
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

const COPY = JSON.parse(fs.readFileSync(new URL("../../lib/desktop/codevalancheDesktopDialogCopy.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>
const KEYS = {
  chooseFolder: "studio.onboarding.project.chooseFolder",
  addFolder: "studio.core.addFolder",
  addFiles: "studio.core.addPhotosFiles",
  supportedFiles: "studio.core.dialogSupportedFiles",
  allFiles: "studio.core.dialogAllFiles",
}
const LOCALES = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"]

test("the desktop dialogs say what the Studio says, in all eighteen languages", async () => {
  assert.deepEqual(Object.keys(COPY).sort(), [...LOCALES].sort())
  for (const locale of LOCALES) {
    const name = locale.replace("-", "")
    const bundle = await import(`../../lib/localization/bundles/${name}Studio.ts`)
    const messages = bundle[`CODEVALANCHE_STUDIO_MESSAGES_${locale.replace("-", "_").toUpperCase()}`] as Record<string, string>
    assert.ok(messages, `${locale}: ${Object.keys(bundle)}`)
    assert.deepEqual(COPY[locale], Object.fromEntries(Object.entries(KEYS).map(([field, key]) => [field, messages[key]])), locale)
  }
})
