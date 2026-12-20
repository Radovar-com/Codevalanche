import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import {
  decideStudioComposerPaste,
  STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS,
} from "../../app/studio/_components/codevalancheStudioComposerPasteModel.ts"

/**
 * H-L2-01 — INFIDELITATE a input-ului: o lipire mare (>= 5000 de caractere) devine atasament, iar CONTINUTUL atasat nu e ce a lipit utilizatorul.
 *
 * `decideStudioComposerPaste` (codevalancheStudioComposerPasteModel.ts:56-82) intoarce `fullText: trimmed`, unde
 * `trimmed = input.text.replace(/\r\n/g, "\n").trim()`. Lantul pana la model:
 *   handlePasteAttachment / ingestComposerLargeText (useCodevalancheStudioComposerSubmitActions.ts:248-321)
 *     -> `new File([pasteDecision.fullText], card.fileName, { type })` (linia 301-304)
 *     -> input.onAddAttachmentFiles(...) -> prepareStudioChatAttachment (octetii fisierului) -> upload -> harness.
 * Deci modelul primeste: (1) fara indentarea primei linii (si fara liniile goale de la inceput), (2) fara spatiile/newline-urile de la sfarsit,
 * (3) cu CRLF convertit in LF. Pentru cod (prima linie lipita e deseori indentata: un corp de functie Python, un bloc YAML, un diff) sau pentru
 * un script/fisier Windows cu CRLF, asta schimba ce citeste modelul fata de ce a lipit omul.
 *
 * Comportament corect (Legea produsului: ce scrie utilizatorul ajunge IDENTIC la harness): fullText === textul lipit, octet cu octet.
 * Controlul (text deja "curat": fara spatii marginale, LF) trece, deci aparatul de masura functioneaza.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L2/H-L2-01.test.mts
 */

const BODY_LINE = "    result = compute(value)  # the indented body of a pasted function\n"
const REPEATS = Math.ceil((STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS * 1.2) / BODY_LINE.length)
const BIG_BODY = BODY_LINE.repeat(REPEATS)

function paste(text: string) {
  return decideStudioComposerPaste({ text, handle: "spa_hunt", fileName: "pasted-context.txt" })
}

function describeDifference(pasted: string, kept: string): string {
  return `lipit: ${pasted.length} caractere, incepe cu ${JSON.stringify(pasted.slice(0, 12))} si se termina cu ${JSON.stringify(pasted.slice(-8))}; `
    + `in atasament: ${kept.length} caractere, incepe cu ${JSON.stringify(kept.slice(0, 12))} si se termina cu ${JSON.stringify(kept.slice(-8))}`
}

test("control: un text mare, deja fara spatii marginale si cu LF, e pastrat identic in atasament", () => {
  const clean = BIG_BODY.trim()
  const decision = paste(clean)
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.ok(decision.fullText === clean, describeDifference(clean, decision.fullText))
})

test("lipire de cod: indentarea primei linii se pierde in atasament", () => {
  const decision = paste(BIG_BODY)
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.ok(decision.fullText.startsWith(BODY_LINE), `prima linie lipita avea 4 spatii de indentare. ${describeDifference(BIG_BODY, decision.fullText)}`)
})

test("lipire de text cu CRLF (log / script Windows): CRLF e convertit in LF in atasament", () => {
  const crlf = BIG_BODY.replace(/\n/g, "\r\n")
  const decision = paste(crlf)
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.ok(
    decision.fullText.includes("\r\n"),
    `textul lipit avea ${crlf.split("\r\n").length - 1} separatori CRLF; in atasament au ramas ${decision.fullText.split("\r\n").length - 1}`,
  )
})

test("lipire care se termina cu linie goala / spatii: finalul se taie in atasament", () => {
  const withTail = `${BIG_BODY}\n\n   `
  const decision = paste(withTail)
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.ok(decision.fullText === withTail, `atasamentul trebuie sa contina exact ce a lipit utilizatorul. ${describeDifference(withTail, decision.fullText)}`)
})
