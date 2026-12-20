import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import {
  buildStudioComposerQuoteReference,
  STUDIO_COMPOSER_QUOTE_MAX_CHARS,
} from "../../app/studio/_components/codevalancheStudioComposerQuoteModel.ts"
import {
  formatStudioComposerReference,
  parseStudioComposerReference,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"

/**
 * H-L2-13 — „Quote” pe un raspuns al modelului nu produce chip (exceptie URIError necapturata in handlerul de clic) cand selectia depaseste 2000 de caractere si taietura cade in mijlocul unui emoji.
 *
 * `buildStudioComposerQuoteReference` (codevalancheStudioComposerQuoteModel.ts:110-112) taie la `normalized.start + maxChars` in UNITATI UTF-16 (`source.slice(start, end)`): daca pozitia 2000 cade intre
 * cele doua jumatati ale unei perechi surogat (un emoji precum 🚀, frecvent in raspunsuri), `text` se termina cu un surogat singuratic. Apoi `addComposerReference`
 * (codevalancheStudioComposerReferenceActions.ts:275-278) apeleaza `formatStudioComposerReference`, care face `encodeURIComponent(reference.text)` (codevalancheStudioComposerReferenceModel.ts:123): pe un surogat
 * singuratic arunca `URIError: URI malformed`. Apelul nu e invelit in try/catch (nici in `handleQuoteSelection`, :290-295), deci clicul pe „Quote” nu face nimic vizibil (exceptie in handlerul React).
 * Familia de cauze: H-L14-02 (trunchiere UTF-16 care taie perechi surogat); banda L14 acopera eticheta chipului (`formatStudioComposerQuoteChipLabel`, :141), nu constructia referintei, unde consecinta e o EXCEPTIE.
 *
 * Comportament corect: referinta se construieste (taietura la o granita de caracter, sau sub plafon) si se formateaza fara exceptie; `parse(format(ref))` revine la acelasi text.
 * Controale: aceeasi selectie cu text ASCII; selectie sub plafon cu emoji.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L2/H-L2-13.test.mts
 */

const MAX = STUDIO_COMPOSER_QUOTE_MAX_CHARS

function quoteOf(body: string) {
  const built = buildStudioComposerQuoteReference({ messageId: "message:1", role: "assistant", text: body }, { start: 0, end: body.length })
  assert.equal(built.ok, true)
  return built.ok ? built.reference : (undefined as never)
}

test("control: selectie ASCII peste plafon — referinta se formateaza si se citeste inapoi identic", () => {
  const reference = quoteOf("a".repeat(MAX + 500))
  assert.equal(reference.truncated, true)
  const parsed = parseStudioComposerReference(formatStudioComposerReference(reference))
  assert.equal(parsed.ok && parsed.reference.kind === "quote" ? parsed.reference.text : null, reference.text)
})

test("control: selectie sub plafon cu emoji — se formateaza fara exceptie", () => {
  const reference = quoteOf(`Gata ${"🚀".repeat(10)} acum`)
  assert.doesNotThrow(() => formatStudioComposerReference(reference))
})

test("selectie peste plafon cu un emoji peste granita de 2000 de unitati UTF-16: referinta se formateaza fara exceptie", () => {
  const body = `${"a".repeat(MAX - 1)}🚀${"b".repeat(100)}`
  const reference = quoteOf(body)
  assert.equal(reference.truncated, true)
  const lastUnit = reference.text.charCodeAt(reference.text.length - 1)
  assert.doesNotThrow(
    () => formatStudioComposerReference(reference),
    `textul citatului se termina cu unitatea ${lastUnit.toString(16)} (surogat singuratic: ${lastUnit >= 0xd800 && lastUnit <= 0xdbff}); encodeURIComponent arunca URIError`,
  )
})
