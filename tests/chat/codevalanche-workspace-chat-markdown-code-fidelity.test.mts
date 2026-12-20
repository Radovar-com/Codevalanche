import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"

/**
 * H-L2-09 — INFIDELITATE: continutul unui BLOC DE COD din raspunsul modelului e rescris de pasul de linkificare, deci se afiseaza si se COPIAZA modificat.
 *
 * `linkifyAssistantMarkdown` (chatMessageMarkdown.ts:197-235) „protejeaza” codul cu doua expresii: `/```[\s\S]*?```|~~~[\s\S]*?~~~/g` si `/`[^`\n]+`/g` (:203-204). Nu implementeaza
 * regulile CommonMark ale gardurilor: un gard de 4 backticks (cum scrie modelul un README care contine el insusi garduri ```bash) se „inchide” la PRIMUL triplu-backtick, deci
 * liniile din interior raman neprotejate; la fel un bloc indentat cu 4 spatii, un gard ramas NEINCHIS intr-un mesaj salvat dupa Stop (dupa `streaming` nu mai exista
 * `balanceStreamingMarkdown`), si un cod inline cu dublu-backtick. Caile relative si adresele din interior devin `[cale](/studio?workspaceId=…&path=…)` / `[url](url)` — in text de COD:
 * se vad ca markup in blocul de cod, iar butonul Copy (`AssistantCodeBlock`, CodevalancheStudioChatMessageBody.tsx:929-939, copiaza `extractTextFromReactNode(children)`) pune in clipboard
 * codul modificat (README cu URL-uri `/studio?...` inserate).
 *
 * Varianta (aceeasi functie): sentinelele de mascare `@@CMASK<n>@@`/`@@LMASK<n>@@` (:262-267) sunt text obisnuit la restaurare — un raspuns care le contine LITERAL (un model care citeaza sau explica acest fisier) le vede STERSE sau inlocuite cu continutul altui span.
 *
 * Comportament corect: orice text din interiorul unui bloc/span de cod apare IDENTIC in iesire. Control: un gard clasic de 3 backticks e pastrat.
 *
 * Cod real: `formatAssistantMessageMarkdown` (apelata de AssistantMessageBody pe fiecare mesaj; `streaming:false` pentru mesajul salvat).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L2/H-L2-09.test.mts
 */

const fmt = (body: string, options: { streaming?: boolean } = {}) => formatAssistantMessageMarkdown(body, "cws_1", { conversationId: "cwc_1", ...options })

test("control: un gard de 3 backticks (inclusiv cu cale si URL in interior) e pastrat identic", () => {
  const code = "cat src/app/page.tsx\ncurl https://example.com/api"
  const out = fmt(`Run:\n\n\`\`\`bash\n${code}\n\`\`\`\n`)
  assert.ok(out.includes(code), out)
})

test("gard de 4 backticks care contine un gard de 3 (README scris de model): continutul codului ramane identic", () => {
  const inner = "see src/app/page.tsx and https://example.com/docs"
  const body = `Here is the README:\n\n\`\`\`\`markdown\n# Title\n\n\`\`\`bash\nnpm i\n${inner}\n\`\`\`\n\n\`\`\`\`\n\nDone.`
  const out = fmt(body)
  assert.ok(out.includes(inner), `codul din README a fost rescris:\n${out.split("\n").find((line) => line.startsWith("see ")) ?? out}`)
})

test("bloc de cod indentat cu 4 spatii: continutul ramane identic", () => {
  const line = "    cat src/app/page.tsx"
  const out = fmt(`Run:\n\n${line}\n    curl https://example.com/api\n`)
  assert.ok(out.includes(line), `linia de cod a fost rescrisa:\n${out}`)
})

test("gard ramas neinchis intr-un mesaj salvat dupa Stop: continutul ramane identic", () => {
  const code = "const p = 'src/app/page.tsx'\nhttps://example.com/x"
  const out = fmt(`\`\`\`ts\n${code}`, { streaming: false })
  assert.ok(out.includes(code), `codul din gardul neinchis a fost rescris:\n${out}`)
})

test("cod inline cu dublu-backtick: continutul ramane identic", () => {
  const span = "``a ` b src/x.ts``"
  const out = fmt(`Use ${span} here`)
  assert.ok(out.includes(span), `span-ul de cod a fost rescris: ${out}`)
})

// Varianta: sentinelele de mascare ale linkificarii (`@@CMASK<n>@@` / `@@LMASK<n>@@`, chatMessageMarkdown.ts:262-267) sunt text obisnuit pentru restaurare — daca raspunsul le contine LITERAL
// (un model care explica sau citeaza chiar acest fisier), ele sunt inlocuite cu continutul altui span salvat sau STERSE (`store[Number(index)] ?? ""`).
test("textul literal @@CMASK0@@ / @@LMASK1@@ din raspuns ramane identic (nu e sentinela noastra)", () => {
  const body = "The masks look like @@CMASK0@@ and @@LMASK1@@ in the source."
  assert.equal(fmt(body), body)
})

test("sentinela literala langa un span de cod nu e inlocuita cu continutul spanului", () => {
  const body = "Use `x` and @@CMASK0@@ here."
  assert.equal(fmt(body), body)
})

test("quoted fenced code preserves paths inside the block quote", () => {
  const body = "> ```ts\n> const file = 'src/app/page.tsx'\n> ```"
  assert.equal(fmt(body), body)
})

test("a fence in a list preserves its nested code and the following prose", () => {
  const body = "- ```ts\n  const file = 'src/app/page.tsx'\n  ```\n\nSee src/app/page.tsx."
  const out = fmt(body)
  assert.ok(out.startsWith("- ```ts\n  const file = 'src/app/page.tsx'\n  ```"), out)
  assert.ok(out.endsWith("See [src/app/page.tsx](/studio?workspaceId=cws_1&conversationId=cwc_1&path=src%2Fapp%2Fpage.tsx&tab=code)."), out)
})

test("a code span can contain newlines without link rewriting", () => {
  const body = "Use ``src/app/page.tsx\nand ` another file`` here."
  assert.equal(fmt(body), body)
})

test("an unmatched backtick stays prose and does not hide later file links", () => {
  const out = fmt("A ` with no closing run, then src/app/page.tsx.")
  assert.ok(out.includes("[src/app/page.tsx](/studio?"), out)
})

test("a literal current mask prefix is preserved alongside protected code and links", () => {
  const body = "@@V0CMASK0@@ @@V0LMASK0@@ Use `src/app.ts` and [site](https://example.com)."
  assert.equal(fmt(body), body)
})

test("unmatched inline backticks around a fenced block never expose an internal mask", () => {
  const body = "Before ` here.\n\n```ts\nconst file = 'src/app.ts'\n```\n\nAfter ` here, see src/app.ts."
  const out = fmt(body)
  assert.ok(out.includes("```ts\nconst file = 'src/app.ts'\n```"), out)
  assert.doesNotMatch(out, /@@V\d+[CL]MASK\d+@@/u)
  assert.ok(out.includes("see [src/app.ts](/studio?"), out)
})

test("mixed spaces and tab indentation preserves code paths", () => {
  const body = "Run:\n\n \tcat src/app.ts\n \tcurl https://example.com/docs"
  assert.equal(fmt(body), body)
})
