// REV-R08 (revizie): regresii ale pre-pasului Markdown introduse de fix/R08 (23ce68126 + f9b8d1da6).
// Set REV_MD_MODULE to a local module URL for baseline comparison.
import assert from "node:assert/strict"
import test from "node:test"

const MODULE = new URL("../../app/studio/_components/chatMessageMarkdown.ts", import.meta.url).href
const { formatAssistantMessageMarkdown } = await import(MODULE)
const fmt = (body: string) => formatAssistantMessageMarkdown(body, "cws_1", { conversationId: "cwc_1" }) as string

test("control: a fence at 3 spaces under `1.` with a blank line inside keeps its code", () => {
  const body = "1. Create the file:\n   ```ts\n   // src/lib/db.ts\n\n   export const db = 1\n   ```"
  assert.ok(fmt(body).includes("   // src/lib/db.ts\n"), fmt(body))
})

test("H-L2-09 regression: a fence nested in a sub-list (4 spaces) with a blank line inside keeps its code", () => {
  const body = "- Step one\n  - Create the file:\n    ```ts\n    // src/lib/db.ts\n    import cfg from \"./config/app.json\"\n\n    export const db = cfg\n    ```\n- Step two"
  const out = fmt(body)
  assert.ok(out.includes("    // src/lib/db.ts\n"), `code inside the fenced block was rewritten:\n${out}`)
})

test("H-L2-09 regression: a fence under a two-digit item (`10.`, 4 spaces) with a blank line inside keeps its code", () => {
  const body = "9. Prepare\n10. Run:\n    ```bash\n    cat src/app/page.tsx\n\n    curl https://example.com/api\n    ```\n11. Done"
  const out = fmt(body)
  assert.ok(out.includes("    cat src/app/page.tsx\n"), `code inside the fenced block was rewritten:\n${out}`)
})

test("linkification regression: a list-item fence closed at the item's indentation does not swallow the rest of the answer", () => {
  const body = "  - ```bash\n    npm test\n    ```\n\nAfter that, open src/app/page.tsx."
  const out = fmt(body)
  assert.ok(out.includes("[src/app/page.tsx](/studio?"), `the prose after the block lost its file link:\n${out}`)
})

test("H-L8-04 criterion on the new H-L2-08 code: a URL followed by a long punctuation run stays linear (32 KB < 250 ms, x4 text < x8 time)", (t) => {
  const make = (n: number) => "see https://x.co/" + ".".repeat(n) + "a"
  const time = (body: string) => {
    fmt(body)
    const samples: number[] = []
    for (let i = 0; i < 5; i += 1) { const t0 = performance.now(); fmt(body); samples.push(performance.now() - t0) }
    return samples.sort((a, b) => a - b)[2]!
  }
  const small = time(make(8_000))
  const large = time(make(32_000))
  t.diagnostic(`8 KB ${small.toFixed(2)} ms; 32 KB ${large.toFixed(2)} ms; ratio ${(large / Math.max(small, 0.05)).toFixed(1)}`)
  assert.ok(large < 250 && large / Math.max(small, 0.05) < 8, `quadratic: 8 KB ${small.toFixed(1)} ms -> 32 KB ${large.toFixed(1)} ms`)
})
