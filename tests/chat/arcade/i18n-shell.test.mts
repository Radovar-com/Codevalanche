import assert from "node:assert/strict"
import { test } from "node:test"
import { arcadeIds } from "../../../components/arcade/api.ts"
import {
  arcadeShell, createArcadeTranslator, loadArcadeLocale,
} from "../../../components/arcade/i18n.ts"
import { atelierCopy } from "../../../components/arcade/workshop/atelierCopy.ts"
import { collectionText } from "../../../components/arcade/workshop/collectionText.ts"
import { shellLoaders } from "../../../lib/localization/arcade/loaders.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../../lib/localization/codevalancheLocaleCatalog.ts"
import { dailyText, dailyTitle } from "../../../components/arcade/daily/text.ts"

const arcadeLocales = Object.keys(shellLoaders)
type ArcadeKey = keyof ReturnType<typeof arcadeShell>["messages"]

test("Arcade shell loads a single requested language, shares aliases and isolates readers", async () => {
  // A fresh module also tests cold startup in runners that preload dictionaries elsewhere.
  const cold: typeof import("../../../components/arcade/i18n.ts") =
    await import(new URL("../../../components/arcade/i18n.ts?cold", import.meta.url).href)
  assert.throws(() => cold.createArcadeTranslator("ro"), /copy_not_loaded/)
  const first = cold.loadArcadeLocale("ro_RO")
  assert.equal(first, cold.loadArcadeLocale("ro"))
  await first
  assert.equal(first, cold.loadArcadeLocale("RO"))
  const ro = cold.createArcadeTranslator("ro")
  assert.equal(ro("arcade.game.memory"), "Licurici")
  for (const locale of arcadeLocales.filter(tag => tag !== "ro")) {
    assert.throws(() => cold.arcadeShell(locale), /copy_not_loaded/, locale)
  }
  await Promise.all(["pt", "zh-TW", "zh_CN", "invalid_tag!"].map(cold.loadArcadeLocale))
  assert.equal(cold.arcadeShell("zh-HK"), cold.arcadeShell("zh-Hant"))
  assert.equal(cold.arcadeShell("zh-Hans-TW"), cold.arcadeShell("zh-CN"))
  assert.equal(cold.arcadeShell("unknown"), cold.arcadeShell("en"))
  assert.equal(ro("arcade.game.memory"), "Licurici")
  assert.equal(cold.arcadeShell("ro-RO"), (await import("../../../lib/localization/arcade/shell/ro.ts")).default)
})

test("Every language of the app has a full Arcade bundle with the same keys, placeholders and synchronous accessors", async () => {
  assert.deepEqual([...arcadeLocales].sort(), [...CODEVALANCHE_UI_LOCALE_TAGS].sort())
  await Promise.all(arcadeLocales.map(loadArcadeLocale))
  const reference = arcadeShell("en")
  const keys = Object.keys(reference.messages) as ArcadeKey[]
  const slots = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const locale of arcadeLocales) {
    const bundle = arcadeShell(locale)
    const t = createArcadeTranslator(locale)
    assert.equal(bundle.locale, locale)
    assert.equal(bundle.atelier, atelierCopy(locale))
    assert.equal(bundle.collection, collectionText(locale))
    assert.equal(bundle.daily.title, dailyTitle(locale))
    assert.equal(dailyText(locale).rounds.length, 3)
    for (const part of ["messages", "atelier", "collection", "daily", "scores"] as const) {
      assert.deepEqual(Object.keys(bundle[part]).sort(), Object.keys(reference[part]).sort(), locale)
      for (const value of Object.values(bundle[part]).flat()) {
        assert.ok(typeof value === "string" && value.trim(), locale + " " + part)
      }
    }
    for (const key of keys) {
      assert.equal(t(key), bundle.messages[key])
      assert.deepEqual(slots(t(key)), slots(reference.messages[key]), locale + " " + key)
    }
  }
})

test("Catalog distinguishes game brands from translated titles and descriptions", async () => {
  await Promise.all(arcadeLocales.map(loadArcadeLocale))
  const en = createArcadeTranslator("en")
  for (const locale of arcadeLocales) {
    const t = createArcadeTranslator(locale)
    const names = new Set<string>()
    for (const id of arcadeIds) {
      const name = t(`arcade.game.${id}`)
      names.add(name)
      const translated = ["post", "poles", "memory"].includes(id)
      assert.equal(name !== en(`arcade.game.${id}`), translated && locale !== "en", locale + " " + id)
      if (locale !== "en") assert.notEqual(t(`arcade.blurb.${id}`), en(`arcade.blurb.${id}`), locale + " " + id)
    }
    assert.equal(names.size, arcadeIds.length, locale)
  }
  assert.equal(createArcadeTranslator("ko-KR")("arcade.game.memory"), "반딧불이")
  assert.equal(createArcadeTranslator("ru-RU")("arcade.game.memory"), "Светлячки")
  assert.equal(createArcadeTranslator("pt")("arcade.game.memory"), "Vaga-lumes")
})
