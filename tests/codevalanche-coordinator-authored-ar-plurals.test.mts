import { textKeys } from "./helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_COORDINATOR_MESSAGES_AR as messages } from "./helpers/localizedTexts.mts"
const keys = textKeys("studio.coordinator.").filter(key => typeof messages[key] === "object")

test("Arabic coordinator plurals are authored for all six categories before registry fallback", () => {
  const categories = new Intl.PluralRules("ar").resolvedOptions().pluralCategories
  for (const key of keys) {
    const forms = messages[key]
    assert.equal(typeof forms, "object", key)
    for (const category of categories) assert.equal(typeof forms[category], "string", `${key}/${category}`)
  }
})
