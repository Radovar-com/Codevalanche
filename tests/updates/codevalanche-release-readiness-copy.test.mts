import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { listSources, parseSource, relativeKey, ROOT, ts, walkAst } from "../_helpers/repair-r13/guards/_scan.mts"

/**
 * N2 (13 Oct 2026) — first public release: copy on the main Settings pages that
 * was right in English and wrong in the other sixteen languages.
 *
 *   1. `count === 1 ? t("…update") : t("…updates")` beside a bare number. The
 *      existing plural gate (`codevalanche-visible-plural-copy.test.mts`) reads
 *      hand-written ENGLISH suffixes only, so a ternary between two translated
 *      words passed it — and rendered "5 обновления" (Russian needs
 *      "обновлений"), "3 güncellemeler" (Turkish keeps the singular after a
 *      number), "1 actualizar" (Spanish: the verb), "3 日々" for three days.
 *   2. Settings › About gave a warning release note `role={settingsT("…note")}`:
 *      an ARIA role is a fixed token, and the translated one ("notă",
 *      "заметка", "注記") is no role at all to a screen reader.
 *   3. The whole-app recovery screen glued English into its translated
 *      sentence: "…include this diagnostic marker: No digest available."
 */

const TRANSLATOR_CALL = /^(?:[A-Za-z]+T|t|translator\.t|[A-Za-z]+\.t)$/u

function isTranslatorCall(node: import("typescript").Node, source: import("typescript").SourceFile): node is import("typescript").CallExpression {
  return ts.isCallExpression(node) && TRANSLATOR_CALL.test(node.expression.getText(source))
}

function passesCount(call: import("typescript").CallExpression, source: import("typescript").SourceFile): boolean {
  const values = call.arguments[1]
  return Boolean(values && /\bcount\b/u.test(values.getText(source)))
}

/** Glued into surrounding text: a `${…}` span or a JSX `{…}`, beside the number it counts. */
function isGluedIntoText(node: import("typescript").Node): boolean {
  let parent = node.parent
  while (parent && ts.isParenthesizedExpression(parent)) parent = parent.parent
  return Boolean(parent && (ts.isTemplateSpan(parent) || ts.isJsxExpression(parent)))
}

/**
 * `{n} {n === 1 ? t("singular") : t("plural")}` where neither form is a plural
 * resource. Choosing between two whole sentences ("this file…" / "some
 * files…") shows no number and is not a plural.
 */
export function findTranslatedEnglishPlurals(file: string, text: string): string[] {
  const source = parseSource(file, text)
  const hits: string[] = []
  walkAst(source, (node) => {
    if (!ts.isConditionalExpression(node) || !isGluedIntoText(node)) return
    const condition = node.condition
    if (!ts.isBinaryExpression(condition)) return
    const operator = condition.operatorToken.kind
    if (![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(operator)) return
    if (condition.right.getText(source) !== "1" && condition.left.getText(source) !== "1") return
    const branches = [node.whenTrue, node.whenFalse].map((branch) => {
      let inner: import("typescript").Node = branch
      while (ts.isParenthesizedExpression(inner)) inner = inner.expression
      return inner
    })
    if (!branches.every((branch) => isTranslatorCall(branch, source))) return
    if (branches.some((branch) => passesCount(branch as import("typescript").CallExpression, source))) return
    hits.push(`${relativeKey(file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
  })
  return hits
}

/** A JSX `role` whose value is produced by a translator call. */
export function findTranslatedAriaRoles(file: string, text: string): string[] {
  const source = parseSource(file, text)
  const hits: string[] = []
  walkAst(source, (node) => {
    if (!ts.isJsxAttribute(node) || node.name.getText(source) !== "role" || !node.initializer) return
    let translated = false
    walkAst(node.initializer, (inner) => {
      if (isTranslatorCall(inner, source)) translated = true
    })
    if (translated) hits.push(`${relativeKey(file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
  })
  return hits
}

test("CONTROL: the scanners flag translated English plurals and translated roles, and leave plural resources alone", () => {
  assert.deepEqual(
    findTranslatedEnglishPlurals("x.tsx", 'const a = <span>{n} {n === 1 ? settingsT("a.update") : settingsT("a.updates")}</span>'),
    ["x.tsx:1"],
  )
  assert.deepEqual(
    findTranslatedEnglishPlurals("x.ts", 'const a = `${d} ${d === 1 ? (studioT("a.day")) : studioT("a.days")}`'),
    ["x.ts:1"],
  )
  assert.deepEqual(
    findTranslatedEnglishPlurals("x.tsx", 'const a = n === 1 ? settingsT("a.one") : settingsT("a.many", { count: n })'),
    [],
  )
  assert.deepEqual(findTranslatedEnglishPlurals("x.tsx", 'const a = settingsT("a.updateCount", { count: n })'), [])
  assert.deepEqual(
    findTranslatedEnglishPlurals("x.ts", 'function f(n: number) { return n === 1 ? studioT("a.thisFileRefused") : studioT("a.someFilesRefused") }'),
    [],
  )
  assert.deepEqual(findTranslatedAriaRoles("x.tsx", 'const a = <li role={warn ? settingsT("a.note") : undefined} />'), ["x.tsx:1"])
  assert.deepEqual(findTranslatedAriaRoles("x.tsx", 'const a = <li role={warn ? "note" : undefined} aria-label={settingsT("a.label")} />'), [])
})

const SHIPPED_UI = ["app", "components"]

test("no visible count picks between two translated words with the English rule", () => {
  const hits = listSources(SHIPPED_UI, /\.(ts|tsx)$/u)
    .filter((file) => !/UiStateOverride|SteerUiCases/u.test(file))
    .flatMap((file) => findTranslatedEnglishPlurals(file, fs.readFileSync(file, "utf8")))
  assert.deepEqual(hits, [], `${hits.length} place(s):\n  ${hits.join("\n  ")}`)
})

test("no ARIA role is translated", () => {
  const hits = listSources(SHIPPED_UI, /\.tsx$/u)
    .flatMap((file) => findTranslatedAriaRoles(file, fs.readFileSync(file, "utf8")))
  assert.deepEqual(hits, [], `${hits.length} place(s):\n  ${hits.join("\n  ")}`)
})

test("Settings › About counts a release's updates in each language's own plural", () => {
  const cases: Array<[string, number, string]> = [
    ["en", 1, "1 update"],
    ["en", 3, "3 updates"],
    ["ro", 1, "1 actualizare"],
    ["ro", 3, "3 actualizări"],
    ["ro", 20, "20 de actualizări"],
    ["ru", 5, "5 обновлений"],
    ["ru", 2, "2 обновления"],
    ["tr", 3, "3 güncelleme"],
    ["es", 1, "1 actualización"],
  ]
  for (const [locale, count, expected] of cases) {
    assert.equal(createCodevalancheTranslator(locale as never).t("settings.about.updateCount", { count }), expected, `${locale}/${count}`)
  }
})

test("the profile card counts days in each language's own plural", () => {
  const cases: Array<[string, number, string]> = [
    ["en", 1, "1 day"],
    ["en", 12, "12 days"],
    ["ro", 20, "20 de zile"],
    ["ru", 2, "2 дня"],
    ["ru", 5, "5 дней"],
    ["tr", 2, "2 gün"],
    ["ja", 3, "3日"],
    ["id", 3, "3 hari"],
  ]
  for (const [locale, count, expected] of cases) {
    assert.equal(createCodevalancheTranslator(locale as never).t("settings.profileShare.dayCount", { count }), expected, `${locale}/${count}`)
  }
})

test("the whole-app recovery screen puts no English words into its translated sentence", () => {
  const file = path.join(ROOT, "app", "global-error.tsx")
  const source = parseSource(file)
  const english: string[] = []
  walkAst(source, (node) => {
    if (!(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node))) return
    // Class lists and the module directive are not read by anyone.
    if (ts.isJsxAttribute(node.parent) || ts.isExpressionStatement(node.parent)) return
    if (/\b(?:digest|available|no)\b/iu.test(node.text)) english.push(node.text)
  })
  assert.deepEqual(english, [], "every word the reader sees comes from the bundle; the marker itself is a code")
  const text = fs.readFileSync(file, "utf8")
  // Only a code-shaped digest is quoted; anything else becomes the fixed code.
  assert.match(text, /const marker = typeof error\.digest === "string" && \/\^\[a-zA-Z0-9_-\]\{1,80\}\$\/\.test\(error\.digest\)\s*\? error\.digest\s*: "render_failed"/u)
  // The marker stays on the page for a report, as data; the sentence the person reads never quotes a code.
  assert.match(text, /data-diagnostic-marker=\{marker\}/u, "the recovery screen carries the marker")
  assert.equal(text.split("marker").length - 1, 3, "the marker is used nowhere else: its name, its value and its attribute")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const sentence = createCodevalancheTranslator(locale).t("studio.recovery.global.description")
    assert.ok(sentence.trim(), locale)
    assert.doesNotMatch(sentence, /[{}]|digest/iu, `${locale}: the sentence leaves no room for a code`)
  }
})
