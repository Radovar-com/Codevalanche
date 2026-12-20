import assert from "node:assert/strict"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  isCodevalanchePluralMessage,
  listCodevalancheMessageForms,
  listCodevalancheMessagePlaceholders,
} from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import {
  getCodevalancheLocaleBundle,
  hasCodevalancheLocaleBundle,
  listCodevalancheLocaleBundles,
} from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import {
  CODEVALANCHE_UI_LOCALE_TAGS,
  resolveCodevalancheFormattingLocale,
} from "../../lib/localization/codevalancheLocaleCatalog.ts"
import {
  CODEVALANCHE_LOCALE_KEYS,
  CODEVALANCHE_LOCALE_KEY_DEFINITIONS,
  getCodevalancheLocaleKeyDefinition,
} from "../../lib/localization/codevalancheLocaleKeys.ts"
import {
  createCodevalancheTranslator,
  listCodevalancheMissingLocaleKeys,
} from "../../lib/localization/codevalancheLocaleMessages.ts"
import {
  CODEVALANCHE_PSEUDO_EXPANSION_RATIO,
  measureCodevalanchePseudoExpansion,
  pseudolocalizeCodevalancheMessage,
} from "../../lib/localization/codevalanchePseudolocale.ts"

/**
 * The resource bundles: complete, consistent, plural-correct, and sized for
 * languages that are longer than English.
 */

test("keys are stable identifiers and bundles are versioned", async () => {
  assert.ok(CODEVALANCHE_LOCALE_KEYS.length > 0)
  assert.equal(new Set(CODEVALANCHE_LOCALE_KEYS).size, CODEVALANCHE_LOCALE_KEYS.length, "keys must be unique")
  for (const key of CODEVALANCHE_LOCALE_KEYS) {
    // Dotted, lowercase-ish identifiers. Never an English sentence: keying off
    // the copy means rewording the copy silently orphans every translation.
    assert.match(key, /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_-]+)+$/, `"${key}" is not a stable key`)
    assert.ok(!key.includes(" "), `"${key}" must not contain spaces`)
  }
  for (const bundle of await listCodevalancheLocaleBundles()) {
    assert.match(bundle.version, /^\d+\.\d+\.\d+$/, `${bundle.locale} must carry a semantic bundle version`)
    assert.ok(bundle.provenance.trim().length > 0, `${bundle.locale} must say who wrote it`)
  }
})

test("every shipped bundle carries the whole inventory and nothing extra", async () => {
  for (const bundle of await listCodevalancheLocaleBundles()) {
    const { missing, extra } = listCodevalancheMissingLocaleKeys(bundle.locale as never, CODEVALANCHE_LOCALE_KEYS)
    assert.deepEqual(missing, [], `${bundle.locale} is missing: ${missing.join(", ")}`)
    assert.deepEqual(extra, [], `${bundle.locale} carries dead keys: ${extra.join(", ")}`)
  }
})

test("every offered locale ships a complete translated bundle", () => {
  const translated = CODEVALANCHE_UI_LOCALE_TAGS.filter((tag) => hasCodevalancheLocaleBundle(tag))
  assert.deepEqual([...translated].sort(), [...CODEVALANCHE_UI_LOCALE_TAGS].sort())

  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const { missing } = listCodevalancheMissingLocaleKeys(tag, CODEVALANCHE_LOCALE_KEYS)
    assert.deepEqual(missing, [], `${tag} must not silently fall back for any declared key`)
  }
})

test("placeholders survive translation", async () => {
  for (const definition of CODEVALANCHE_LOCALE_KEY_DEFINITIONS) {
    const expected = [...(definition.placeholders ?? [])].sort()
    for (const bundle of await listCodevalancheLocaleBundles()) {
      const message = bundle.messages[definition.key]!
      assert.deepEqual(
        listCodevalancheMessagePlaceholders(message),
        expected,
        `${bundle.locale}/${definition.key} must carry exactly ${JSON.stringify(expected)}`,
      )
    }
  }
})

test("plural messages are authored with the categories their own language has", async () => {
  for (const definition of CODEVALANCHE_LOCALE_KEY_DEFINITIONS) {
    for (const bundle of await listCodevalancheLocaleBundles()) {
      const message = bundle.messages[definition.key]!
      if (!definition.plural) {
        assert.ok(
          !isCodevalanchePluralMessage(message),
          `${bundle.locale}/${definition.key} is not a plural key but was authored as one`,
        )
        continue
      }
      assert.ok(
        isCodevalanchePluralMessage(message),
        `${bundle.locale}/${definition.key} must be authored with plural categories`,
      )
      const rules = new Intl.PluralRules(resolveCodevalancheFormattingLocale(bundle.locale as never))
      const categories = new Set(rules.resolvedOptions().pluralCategories)
      for (const category of Object.keys(message as Record<string, unknown>)) {
        assert.ok(
          categories.has(category as Intl.LDMLPluralRule),
          `${bundle.locale}/${definition.key} declares "${category}", which ${bundle.locale} does not have`,
        )
      }
      for (const category of categories) {
        assert.ok(
          (message as Record<string, unknown>)[category] !== undefined,
          `${bundle.locale}/${definition.key} is missing the "${category}" form`,
        )
      }
    }
  }
})

test("Romanian selects its three plural forms, English its two", () => {
  const romanian = createCodevalancheTranslator("ro")
  // one / few / other, which is exactly the case a two-form English author
  // cannot see and would otherwise bake into every language.
  assert.equal(romanian.t("time.relative.minutesAgo", { count: 1 }), "acum un minut")
  assert.equal(romanian.t("time.relative.minutesAgo", { count: 5 }), "acum 5 minute")
  assert.equal(romanian.t("time.relative.minutesAgo", { count: 25 }), "acum 25 de minute")

  const english = createCodevalancheTranslator("en")
  assert.equal(english.t("time.relative.minutesAgo", { count: 1 }), "1 minute ago")
  assert.equal(english.t("time.relative.minutesAgo", { count: 5 }), "5 minutes ago")
  assert.equal(english.t("time.relative.minutesAgo", { count: 25 }), "25 minutes ago")
})

test("English is the final fallback, and a key with no string anywhere looks missing", () => {
  const romanian = createCodevalancheTranslator("ro")
  assert.equal(romanian.t("settings.language.option.system"), "Limba sistemului")

  const japanese = createCodevalancheTranslator("ja")
  assert.notEqual(japanese.t("settings.language.option.system"), "System language")

  assert.equal(
    romanian.t("settings.language.option.doesNotExist"),
    "settings.language.option.doesNotExist",
    "a missing key must LOOK missing rather than render empty or invented",
  )
  assert.equal(romanian.has("settings.language.option.doesNotExist"), false)
})

test("numbers are formatted in the interface language", () => {
  const romanian = createCodevalancheTranslator("ro")
  const english = createCodevalancheTranslator("en")
  // Romanian groups with a period; English with a comma. A raw String(count)
  // would print the same digits in both and look correct in exactly one.
  assert.equal(romanian.t("time.relative.minutesAgo", { count: 1234 }), "acum 1.234 de minute")
  assert.equal(english.t("time.relative.minutesAgo", { count: 1234 }), "1,234 minutes ago")
})

test("constrained strings fit their layout budget, with headroom for longer languages", async () => {
  for (const definition of CODEVALANCHE_LOCALE_KEY_DEFINITIONS) {
    if (definition.maxChars === undefined) continue
    for (const bundle of await listCodevalancheLocaleBundles()) {
      for (const form of listCodevalancheMessageForms(bundle.messages[definition.key]!)) {
        assert.ok(
          form.length <= definition.maxChars,
          `${bundle.locale}/${definition.key} is ${form.length} chars, over its ${definition.maxChars} budget`,
        )
      }
    }
    // English is the source language, so its budget usage is what decides
    // whether a translator has room. German and Romanian routinely run 30-40%
    // longer; a source string that already fills the control leaves none.
    for (const form of listCodevalancheMessageForms(getCodevalancheLocaleBundle("en")!.messages[definition.key]!)) {
      assert.ok(
        form.length <= definition.maxChars * 0.7,
        `en/${definition.key} uses ${form.length}/${definition.maxChars} chars and leaves no expansion headroom`,
      )
    }
  }
})

test("pseudolocalization expands, marks both edges, and never touches a placeholder", () => {
  const source = "System language"
  const pseudo = pseudolocalizeCodevalancheMessage(source)

  assert.ok(pseudo.startsWith("["), "the leading edge must be visible")
  assert.ok(pseudo.endsWith("]"), "a clipped string loses this first")
  assert.ok(
    measureCodevalanchePseudoExpansion(source) >= CODEVALANCHE_PSEUDO_EXPANSION_RATIO,
    "the expansion must be large enough to reveal a layout that only just fits",
  )
  assert.notEqual(pseudo.replace(/[[\]·]/g, ""), source, "the letters must be accented so untranslated text stands out")

  const withPlaceholder = pseudolocalizeCodevalancheMessage("{count} minutes ago")
  assert.ok(
    withPlaceholder.includes("{count}"),
    "an accented placeholder would silently drop the number at interpolation time",
  )
})

test("the pseudolocale runs through the translator without becoming a shipped language", () => {
  const pseudo = createCodevalancheTranslator("en", { pseudo: true })
  const plain = createCodevalancheTranslator("en")

  assert.equal(pseudo.pseudo, true)
  assert.equal(plain.pseudo, false)
  assert.equal(pseudo.t("time.relative.minutesAgo", { count: 5 }), pseudolocalizeCodevalancheMessage("5 minutes ago"))
  assert.ok(
    !(CODEVALANCHE_UI_LOCALE_TAGS as readonly string[]).includes("en-XA"),
    "the pseudolocale must never appear in the language selector",
  )
})

test("every inventory key is described for a translator", () => {
  for (const key of CODEVALANCHE_LOCALE_KEYS) {
    const definition = getCodevalancheLocaleKeyDefinition(key)
    assert.ok(definition, `"${key}" has no definition`)
    assert.ok(
      definition!.description.trim().length >= 20,
      `"${key}" needs a description a translator can act on, not a restatement of the key`,
    )
  }
})

test("Romanian preserves exact product and CLI glossary tokens", () => {
  const english = getCodevalancheLocaleBundle("en")!
  const romanian = getCodevalancheLocaleBundle("ro")!
  for (const token of ["Codevalanche", "Claude Code", "Codex"] as const) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const exactSegment = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "u")
    for (const key of CODEVALANCHE_LOCALE_KEYS) {
      const sourceForms = listCodevalancheMessageForms(english.messages[key]!)
      if (!sourceForms.some((form) => form.includes(token))) continue
      for (const translated of listCodevalancheMessageForms(romanian.messages[key]!)) {
        assert.ok(
          exactSegment.test(translated),
          `ro/${key} must preserve exact glossary token ${JSON.stringify(token)}: ${JSON.stringify(translated)}`,
        )
      }
    }
  }
})
