/** Under the language selector, a reader is told that the text came from a machine. */
import assert from "node:assert/strict"
import test from "node:test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { resolveCodevalancheUiLocale } from "../../lib/localization/codevalancheLocaleResolution.ts"
import { describeCodevalancheUiLocaleResolution } from "../../lib/localization/codevalancheLocaleSelector.ts"

const described = (selection: string, systemLocales: string[], tag: (typeof CODEVALANCHE_UI_LOCALE_TAGS)[number]) =>
  describeCodevalancheUiLocaleResolution(resolveCodevalancheUiLocale({ selection: selection as never, systemLocales }), createCodevalancheTranslator(tag))

test("every language but English says that it was translated automatically", () => {
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const note = createCodevalancheTranslator(tag).t("settings.language.machineTranslated")
    assert.match(note, /GitHub/u, tag)
    for (const text of [described(tag, [], tag), described("system", [tag], tag)]) assert.equal(text.endsWith(note), tag !== "en", `${tag}: ${text}`)
  }
})

test("a system language that is not offered reads English, which is nobody's translation", () => {
  assert.doesNotMatch(described("system", ["tlh"], "en"), /automatically/u)
})
