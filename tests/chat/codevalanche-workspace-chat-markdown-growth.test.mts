import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { formatAssistantMessageMarkdown, resolveAssistantSerializedDocumentLanguage } from "../../app/studio/_components/chatMessageMarkdown.ts"

/**
 * H-L8-04 — `formatAssistantMessageMarkdown` este PATRATIC pe corpuri cu multe `[` fara `]`.
 *
 * `linkifyAssistantMarkdown` (chatMessageMarkdown.ts:197-235) ruleaza pe fiecare randare a mesajului
 * (cu `streaming: true` la fiecare token, pe firul UI, `CodevalancheStudioChatMessageBody.tsx:372-402`) doua
 * regex-uri care pornesc de la fiecare `[` si scaneaza pana la sfarsitul textului cand nu exista `]`:
 *   - linia 207-208  /\[([^\]]+)\]\(<?([^)\s>]+)>?\)/g
 *   - linia 216      /\[[^\]]+\]\([^)]+\)/g
 * Masurat (mediana din 5, aceeasi masina): 8 KB de `[` = ~76 ms, 16 KB = ~258 ms, 32 KB = ~819 ms,
 * 64 KB = ~3,2 s (x3,2-3,9 la fiecare dublare). Un corp realist de 64 KB (titluri, liste, cod, tabele, linkuri)
 * ia ~2 ms. Declansator: un model (mai ales local, in bucla de repetitie) care emite mii de `[` / `[x](`
 * neinchise; fiecare token ingheata firul UI cu secunde, inclusiv butonul Stop.
 *
 * Test de crestere: la 4x mai mult text, timpul trebuie sa creasca aproximativ liniar (< 8x), nu la patrat (~16x).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L8/H-L8-04.test.mts
 */

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function measure(body: string, streaming: boolean, reps = 5): number {
  formatAssistantMessageMarkdown(body, "cws_hunt", { streaming, conversationId: "cwc_hunt" })
  const samples: number[] = []
  for (let index = 0; index < reps; index += 1) {
    const started = performance.now()
    formatAssistantMessageMarkdown(body, "cws_hunt", { streaming, conversationId: "cwc_hunt" })
    samples.push(performance.now() - started)
  }
  return median(samples)
}

function realistic(length: number): string {
  const block = "## Section\n\nSome **bold** text with `inline code`, a path src/app/page.tsx:12 and https://example.com/a/b?c=d.\n\n- item one\n- item two [label](lib/foo/bar.ts)\n\n```ts\nconst x = 1\nfunction f() { return [1, 2, 3] }\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n"
  return block.repeat(Math.ceil(length / block.length)).slice(0, length)
}

const SMALL = 8_000
const LARGE = 32_000 // 4x

test("serialized-document detection does not block the same render on unfinished brackets", (t) => {
  assert.equal(resolveAssistantSerializedDocumentLanguage('{"ok":true}'), "json")
  assert.equal(resolveAssistantSerializedDocumentLanguage("name: sample\nvalue: 1"), "yaml")
  const measureDetection = (length: number) => {
    const body = "[".repeat(length)
    resolveAssistantSerializedDocumentLanguage(body)
    const samples: number[] = []
    for (let index = 0; index < 5; index += 1) {
      const start = performance.now()
      const result = resolveAssistantSerializedDocumentLanguage(body)
      samples.push(performance.now() - start)
      assert.equal(result, null)
    }
    return median(samples)
  }
  const small = measureDetection(SMALL)
  const large = measureDetection(LARGE)
  t.diagnostic(`document detection: 8 KB ${small.toFixed(2)} ms; 32 KB ${large.toFixed(2)} ms (median of 5)`)
  // Below one millisecond, scheduling/JIT noise makes a ratio misleading.
  // The old 19→311 ms failure still exceeds both the ratio and absolute bound.
  assert.ok(large < 250 && large / Math.max(small, 1) < 8, `detection remains quadratic: ${small} ms -> ${large} ms`)
})

test("control: un corp realist creste ~liniar (aparatul de masura functioneaza) si ia sub 50 ms la 32 KB", () => {
  const small = measure(realistic(SMALL), true)
  const large = measure(realistic(LARGE), true)
  assert.ok(large < 50, `32 KB realist = ${large.toFixed(2)} ms`)
  // Pe corpuri atat de rapide raportul e zgomot; verificam doar ca nu explodeaza.
  assert.ok(large / Math.max(small, 0.05) < 40, `raport realist ${(large / Math.max(small, 0.05)).toFixed(1)}`)
})

for (const [name, make] of [
  ["`[` fara `]`", (length: number) => "[".repeat(length)],
  ["`[a ` repetat", (length: number) => "[a ".repeat(Math.floor(length / 3))],
  ["`[x](` fara `)`", (length: number) => "[x](".repeat(Math.floor(length / 4))],
  ["backtick runs without a matching closer", (length: number) => "`".repeat(length - 15) + " src/app.ts `"],
  ["an unfinished fence", (length: number) => "````ts\n" + "[src/app.ts ".repeat(Math.floor(length / 12))],
] as const) {
  test(`H-L8-04: formatarea nu trebuie sa fie patratica pe ${name} (x4 text => sub x8 timp, 32 KB sub 250 ms)`, (t) => {
    for (const streaming of [false, true]) {
      const small = measure(make(SMALL), streaming)
      const large = measure(make(LARGE), streaming)
      const ratio = large / Math.max(small, 0.05)
      t.diagnostic(`${name}, streaming=${streaming}: 8 KB ${small.toFixed(2)} ms; 32 KB ${large.toFixed(2)} ms; ratio ${ratio.toFixed(2)} (median of 5)`)
      assert.ok(
        ratio < 8 && large < 250,
        `streaming=${streaming}: 8 KB = ${small.toFixed(1)} ms, 32 KB = ${large.toFixed(1)} ms (raport ${ratio.toFixed(1)}x; liniar ~4x, patratic ~16x)`,
      )
    }
  })
}
