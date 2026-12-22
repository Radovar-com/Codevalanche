// "FOLDERS ON THIS PC" showed in English inside the Romanian UI: the engine sent
// the heading as English text. It now sends only which machine the list is on,
// and the Studio words it in the UI language.
import assert from "node:assert/strict"
import test from "node:test"
import { folderGroupHeadingKey } from "../../lib/localization/codevalancheFolderGroupHeading.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

test("each machine kind has its own heading, worded in the UI language", () => {
  assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[folderGroupHeadingKey("pc")], "Foldere de pe acest PC")
  assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[folderGroupHeadingKey("mac")], "Foldere de pe acest Mac")
  assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[folderGroupHeadingKey("system")], "Foldere din acest sistem")
  assert.equal(CODEVALANCHE_STUDIO_MESSAGES_EN[folderGroupHeadingKey("pc")], "Folders on this PC")
})

test("an engine that sends no kind (or an older one) gets the neutral heading", () => {
  assert.equal(folderGroupHeadingKey(undefined), "studio.core.foldersOnThisSystem")
})
