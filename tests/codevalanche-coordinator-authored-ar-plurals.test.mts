import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_COORDINATOR_MESSAGES_AR as messages } from "../lib/localization/bundles/arCoordinator.ts"
import { CODEVALANCHE_STUDIO_COORDINATOR_PLURAL_KEYS as keys } from "../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts"

test("Arabic coordinator plurals are authored for all six categories before registry fallback", () => {
  const categories = new Intl.PluralRules("ar").resolvedOptions().pluralCategories
  for (const key of keys) {
    const forms = messages[key]
    assert.equal(typeof forms, "object", key)
    for (const category of categories) assert.equal(typeof forms[category], "string", `${key}/${category}`)
  }
})
