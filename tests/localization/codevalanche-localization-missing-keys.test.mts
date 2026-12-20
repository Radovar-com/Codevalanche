import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER, CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_EXAMPLE } from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"

import type { CodevalancheLocaleBundle, CodevalancheLocaleMessage } from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { CODEVALANCHE_LOCALE_KEYS } from "../../lib/localization/codevalancheLocaleKeys.ts"

const bundleFiles: Readonly<Record<string, string>> = {
  "pt-BR": "ptBR", "zh-Hans": "zhHans", "zh-Hant": "zhHant",
}

function resourceGaps(messages: Readonly<Record<string, CodevalancheLocaleMessage>>): string[] {
  return CODEVALANCHE_LOCALE_KEYS.filter((key) => {
    if (!Object.hasOwn(messages, key)) return true
    const message = messages[key]
    if (typeof message === "string") return message.trim().length === 0
    if (!message || typeof message.other !== "string" || !message.other.trim()) return true
    return Object.values(message).some((form) => typeof form !== "string" || !form.trim())
  })
}

// Read authored resources directly: English fallback and registry plural
// completion must not turn a missing or empty translation into a passing test.
for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
  const module = await import(`../../lib/localization/bundles/${bundleFiles[locale] ?? locale}.ts`)
  const bundle = Object.values(module).find((value) =>
    typeof value === "object" && value !== null && "locale" in value && value.locale === locale,
  ) as CodevalancheLocaleBundle | undefined

  test(`${locale}: authored resources contain every nonempty inventory key`, () => {
    assert.ok(bundle, `No authored bundle for ${locale}`)
    assert.deepEqual(resourceGaps(bundle.messages), [], `${locale}: missing or empty translations`)
    assert.deepEqual(Object.keys(bundle.messages).sort(), [...CODEVALANCHE_LOCALE_KEYS].sort())
  })

  test(`${locale}: diagnostic examples preserve the literal redaction markers`, () => {
    assert.ok(bundle)
    // The 1.1.0 line shows the diagnostic markers as literal constants, never as
    // translated copy: no bundle may carry them, and the constants keep their syntax.
    for (const key of ["settings.diagnostics.home", "settings.diagnostics.redacted"]) assert.ok(!Object.hasOwn(bundle.messages, key), `${locale}: ${key}`)
    assert.equal(CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER, "<home>")
    assert.equal(CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_EXAMPLE, "[redacted:…]")
  })

  test(`${locale}: the coverage guard rejects removed keys even with English fallback available`, () => {
    assert.ok(bundle)
    for (const key of ["common.close", "settings.language.label", "time.relative.minutesAgo"]) {
      const incomplete = { ...bundle.messages }
      delete incomplete[key]
      assert.ok(resourceGaps(incomplete).includes(key), `${locale}: deletion of ${key} was hidden`)
    }
  })

  test(`${locale}: the coverage guard rejects empty strings and empty plural forms`, () => {
    assert.ok(bundle)
    assert.ok(resourceGaps({ ...bundle.messages, "common.close": "  " }).includes("common.close"))
    assert.ok(resourceGaps({
      ...bundle.messages, "time.relative.minutesAgo": { one: "{count}", other: "" },
    }).includes("time.relative.minutesAgo"))
  })
}
