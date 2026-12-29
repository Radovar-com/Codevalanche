import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_TEXTS, isCodevalancheStudioTextKey } from "../../lib/localization/codevalancheEnglishTexts.ts"
import { readCatalog, readTexts } from "../../scripts/texts/store.mjs"
import { textKeys } from "../helpers/localizedTexts.mts"

const studio = Object.keys(CODEVALANCHE_ENGLISH_TEXTS).filter(isCodevalancheStudioTextKey)
const coordinator: readonly string[] = textKeys("studio.coordinator.")

test("Studio holds every Coordinator text once, and a plural is a plural in every language", () => {
  const keys: readonly string[] = studio
  assert.ok(coordinator.length > 0)
  assert.equal(new Set(keys).size, keys.length)
  assert.deepEqual(coordinator.filter(key => !keys.includes(key)), [])
  const english = readTexts("en")
  const plurals = coordinator.filter(key => typeof english[key] === "object")
  assert.ok(plurals.length > 0)
  for (const { tag, draft } of readCatalog().languages) {
    if (draft) continue
    const texts = readTexts(tag)
    assert.deepEqual(plurals.filter(key => typeof texts[key] !== "object"), [], tag)
  }
})

test("retired voice notifications cannot return through a domain import", () => {
  assert.equal(studio.some(key => key.includes("voiceMode.ui.stopped")), false)
})
