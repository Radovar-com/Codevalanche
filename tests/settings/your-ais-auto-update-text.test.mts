import { localizedFiles, localizedTexts } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import test from "node:test"
import { CODEVALANCHE_DESKTOP_AUTOMATIC_CLI_IDS } from "../../lib/desktop/codevalancheDesktopCliAutoUpdateLifecycle.ts"

// Your AIs round 2 (owner, 9 Nov 2026): the "Update CLIs automatically" switch said "Codex, Gemini CLI and Kimi
// update in the background", but the app only updates Codex. The text must name exactly the CLIs the app really
// updates, in every locale, so it cannot lie again when that list changes.
const NAMES: Record<string, string> = { codex: "Codex", gemini: "Gemini", kimi: "Kimi", claude: "Claude", zcode: "ZCode" }
const KEY = "settings.cli.autoUpdate.description"

async function bundles(): Promise<[string, string][]> {
  const files = localizedFiles("Settings")
  assert.ok(files.length >= 18)
  return files.map(file => [file, String(localizedTexts(file)[KEY])])
}

test("the app's automatic CLI list is Codex and Claude Code today, and every id in it has a name the text can carry", () => {
  assert.deepEqual([...CODEVALANCHE_DESKTOP_AUTOMATIC_CLI_IDS], ["codex", "claude"])
  for (const id of CODEVALANCHE_DESKTOP_AUTOMATIC_CLI_IDS) assert.ok(NAMES[id], `${id} needs a display name in this test`)
})

test("in all 18 locales the switch text names every CLI the app updates and no CLI it does not", async () => {
  const automatic = new Set<string>(CODEVALANCHE_DESKTOP_AUTOMATIC_CLI_IDS)
  for (const [file, text] of await bundles()) {
    for (const [id, name] of Object.entries(NAMES)) {
      if (automatic.has(id)) assert.match(text, new RegExp(name, "u"), `${file} must name ${name}: the app updates it`)
      else assert.doesNotMatch(text, new RegExp(name, "iu"), `${file} must not name ${name}: the app does not update it`)
    }
  }
})
