// "Open Local Workspace" titled the folder dialog in every language: the desktop shell held its own English
// words. It now reads the Studio's, from a copy this test keeps equal to all eighteen bundles.
import { LANGUAGE_NAMES, localizedTexts } from "../helpers/localizedTexts.mts"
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
const LOCALES = Object.keys(COPY)

test("the desktop dialogs say what the Studio says, in all eighteen languages", async () => {
  assert.deepEqual(LOCALES.map(locale => locale.replace("-", "")).sort(), [...LANGUAGE_NAMES].sort())
  for (const locale of LOCALES) {
    const name = locale.replace("-", "")
    const messages = localizedTexts(`${name}Studio`) as unknown as Record<string, string>
    assert.deepEqual(COPY[locale], Object.fromEntries(Object.entries(KEYS).map(([field, key]) => [field, messages[key]])), locale)
  }
})
