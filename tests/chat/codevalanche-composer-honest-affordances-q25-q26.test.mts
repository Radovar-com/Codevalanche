/**
 * Q25 / Q26 (QA night, 25 Sep 2026) — composer promises the build could not
 * keep.
 *
 * Q25: the New task placeholder said "type / for commands" while the "+" menu
 * on the same screen said "GPT-5.6 Luna declares no slash commands", and "/"
 * opened nothing.
 * Q26: "+ ▸ Create" offered Presentation / Document / Spreadsheet, all three
 * disabled, with no reason and nothing in this build behind them.
 */
import { localizedSource } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import {
  normalizeCodevalancheStudioHarnessSlashCommands,
  resolveCodevalancheStudioNewTaskPlaceholderKey,
} from "../../app/studio/_components/codevalancheStudioSlashCommands.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

test("the placeholder mentions / only when the selected harness declared commands", () => {
  assert.equal(resolveCodevalancheStudioNewTaskPlaceholderKey({ commands: [] }), "studio.core.askCodevalancheAnything")
  assert.equal(resolveCodevalancheStudioNewTaskPlaceholderKey({ commands: null }), "studio.core.askCodevalancheAnything")
  assert.equal(resolveCodevalancheStudioNewTaskPlaceholderKey({ commands: undefined }), "studio.core.askCodevalancheAnything")
  const declared = normalizeCodevalancheStudioHarnessSlashCommands([{ name: "review" }])
  assert.equal(resolveCodevalancheStudioNewTaskPlaceholderKey({ commands: declared }), "studio.core.askCodevalancheAnythingTypeForCommands")

  // The placeholder reads the SAME list the slash menu opens from.
  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /studioT\(resolveCodevalancheStudioNewTaskPlaceholderKey\(\{ commands: slashMenuCommands \}\)\)/)
  assert.doesNotMatch(panel, /\? studioT\("studio\.core\.askCodevalancheAnythingTypeForCommands"\)/)
  const english = localizedSource("enStudio")
  assert.match(english, /"studio\.core\.askCodevalancheAnything": "Ask Codevalanche anything"/)
})

test("the + menu offers no Create submenu of disabled entries", () => {
  const menu = read("app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx")
  assert.doesNotMatch(menu, /studio\.core\.presentation|studio\.core\.spreadsheet|studio\.core\.document"/)
  assert.doesNotMatch(menu, /DropdownMenuSub\b/)
  assert.doesNotMatch(menu, /isCreateMenuOpen|onCreateMenuOpenChange/)
  // No entry is disabled without a reason a person can read: the only bare
  // `disabled` left follows the whole menu (no project / a run in flight).
  for (const match of menu.matchAll(/<DropdownMenuItem([^>]*)>/g)) {
    assert.doesNotMatch(match[1], /(?:^|\s)disabled(?!=\{input\.disabled\})(?=[\s=]|$)/, match[0])
  }
  const panel = readCodevalancheStudioChatPanelSource()
  assert.doesNotMatch(panel, /isCreateMenuOpen/)
})
