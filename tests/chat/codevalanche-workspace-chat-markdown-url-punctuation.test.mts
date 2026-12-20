import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"

/**
 * H-L2-08 — INFIDELITATE: o adresa URL scrisa de model la sfarsitul unei propozitii devine un link cu PUNCTUATIA inclusa in tinta si in text.
 *
 * `linkifyAssistantMarkdown` pasul 5 (chatMessageMarkdown.ts:225-229): `/(^|[\s(])(https?:\/\/[^\s)]+)/g` -> `[url](url)`. Clasa `[^\s)]+` opreste doar la spatiu sau `)`;
 * un `.`, `,`, `;`, `!`, `?`, `:`, `'`, `"` de la finalul propozitiei ramane in URL. „Citeste https://nodejs.org/api/fs.html.” devine
 * `[https://nodejs.org/api/fs.html.](https://nodejs.org/api/fs.html.)`: textul afisat si destinatia clicului au un `.` in plus (de obicei 404). Specificatia GFM (autolink literal)
 * taie punctuatia de final; pasul acesta o inlocuieste (linkul e deja `[..](..)` cand ajunge la remark-gfm), deci GFM nu mai poate repara. Se intampla la fiecare raspuns care
 * pune o adresa la capatul unei propozitii sau al unei enumerari — foarte frecvent in proza modelelor.
 *
 * Cod real: `formatAssistantMessageMarkdown` (aceeasi functie pe care o apeleaza `AssistantMessageBody`, CodevalancheStudioChatMessageBody.tsx:372-402).
 * Control: o adresa urmata de spatiu ramane neschimbata.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L2/H-L2-08.test.mts
 */

function linkDestinations(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!)
}

test("control: o adresa urmata de spatiu devine un link cu tinta exacta", () => {
  const out = formatAssistantMessageMarkdown("Open https://nodejs.org/api/fs.html now", "cws_1", { conversationId: "cwc_1" })
  assert.deepEqual(linkDestinations(out), ["https://nodejs.org/api/fs.html"])
})

for (const [label, text, expected] of [
  ["punct final", "Read https://nodejs.org/api/fs.html. Then continue.", "https://nodejs.org/api/fs.html"],
  ["virgula", "See https://example.com/docs, and the rest.", "https://example.com/docs"],
  ["punct si virgula", "Both https://example.com/one; and https://example.com/two!", "https://example.com/one"],
  ["semnul intrebarii", "Did you try https://example.com/help?", "https://example.com/help"],
  ["elementul final al unei liste", "- https://example.com/g\n- https://example.com/h.", "https://example.com/g"],
] as const) {
  test(`punctuatia de final nu face parte din tinta linkului: ${label}`, () => {
    const out = formatAssistantMessageMarkdown(text, "cws_1", { conversationId: "cwc_1" })
    const destinations = linkDestinations(out)
    assert.ok(destinations.length > 0, `linkul trebuie creat: ${JSON.stringify(out)}`)
    assert.equal(destinations[0], expected, `tinta linkului: ${JSON.stringify(destinations)} din ${JSON.stringify(out)}`)
    for (const destination of destinations) {
      assert.ok(!/[.,;!?:]$/.test(destination), `tinta ${JSON.stringify(destination)} se termina cu punctuatie de propozitie`)
    }
  })
}
