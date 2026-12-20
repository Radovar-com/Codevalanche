// n10_guard_no_money_texts (MANDAT-FINAL T0.8, K15.1; Maintainer 14 Nov 2026: never show
// cost in money anywhere). In every file of lib/localization/bundles/, for all 17
// locales: no text with a currency symbol or code next to a number ($, €, £, ¥,
// lei, RON, USD, EUR, GBP). A {placeholder} counts as a number. Exceptions:
// tests/localization/n10-money-allow.json, which must be empty for 1.1.70 (T0.9).
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

const BUNDLES = "lib/localization/bundles"
const ALLOW = "tests/localization/n10-money-allow.json"
const NUM = String.raw`(?:\d[\d.,\s]*|\{\w+\})`
const SYM = String.raw`(?:\$(?!\{)|€|£|¥)`
const CODE = String.raw`(?:lei|RON|USD|EUR|GBP)`
const MONEY = new RegExp(
  String.raw`${SYM}\s?${NUM}|${NUM}\s?${SYM}|(?<![\p{L}\d_])${CODE}\s?${NUM}|${NUM}\s?${CODE}(?![\p{L}\d_])`,
  "u",
)

type Allow = { texts: { file: string; text: string; motiv: string; pachet: string }[] }

export function holdsMoney(line: string): boolean {
  return MONEY.test(line)
}

test("n10_guard_no_money_texts: no money amounts in any locale bundle", () => {
  const allow = JSON.parse(fs.readFileSync(ALLOW, "utf8")) as Allow
  const misses: string[] = []
  for (const row of allow.texts) {
    if (!row.motiv?.trim() || !row.pachet?.trim()) misses.push(`${row.file}: allow row without motiv or pachet`)
  }
  const files = fs.readdirSync(BUNDLES).filter((f) => f.endsWith(".ts")).sort()
  const locales = new Set(files.map((f) => f.replace(/\.ts$/u, "").replace(/(?<=[a-z])[A-Z].*$/u, "")))
  assert.ok(locales.size >= 17, `expected the 17 locales, saw ${[...locales].join(", ")}`)
  for (const file of files) {
    const rel = path.posix.join(BUNDLES, file)
    const lines = fs.readFileSync(rel, "utf8").split(/\r?\n/u)
    lines.forEach((line, i) => {
      const code = line.trim()
      if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*") || code.startsWith("import ")) return
      if (!holdsMoney(code)) return
      if (allow.texts.some((a) => a.file === rel && code.includes(a.text))) return
      misses.push(`${rel}:${i + 1}: ${code.slice(0, 160)}`)
    })
  }
  assert.deepEqual(misses, [])
})

test("n10_guard_no_money_texts: the matcher sees money and nothing else", () => {
  for (const s of ["Cost: $1.23", "costă 12 lei", "{amount} USD", "€ 5", "5€", "RON 40", "£{price}"]) assert.ok(holdsMoney(s), s)
  for (const s of ["`${count} tokens`", "Releases", "EUROPE 3", "{count} tokens", "Usage 40%", "Guild 3"]) assert.ok(!holdsMoney(s), s)
})
