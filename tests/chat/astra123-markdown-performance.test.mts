import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test, { mock } from "node:test"
import { fromMarkdown as parseActualMarkdown } from "mdast-util-from-markdown"

let parsedCharacters = 0
mock.module("mdast-util-from-markdown", { namedExports: {
  fromMarkdown: (...args: Parameters<typeof parseActualMarkdown>) => {
    parsedCharacters += String(args[0]).length
    return parseActualMarkdown(...args)
  },
} })
const { formatAssistantMessageMarkdown } = await import("../../app/studio/_components/chatMessageMarkdown.ts")
const baseline = JSON.parse(readFileSync(new URL("../fixtures/astra123-markdown-baseline.json", import.meta.url), "utf8")) as {
  cases: { id: string; body: string; settled: string; streaming: string }[]
}
const format = (body: string, streaming: boolean) => formatAssistantMessageMarkdown(body, "fixture-workspace", { conversationId: "fixture-conversation", streaming })

test("Astra 123 preserves all frozen Markdown bytes for containers, code, links and stream prefixes", () => {
  assert.equal(baseline.cases.length, 147)
  for (const fixture of baseline.cases) {
    assert.equal(format(fixture.body, false), fixture.settled, `${fixture.id}:settled`)
    assert.equal(format(fixture.body, true), fixture.streaming, `${fixture.id}:streaming`)
  }
})

test("Astra 123 parses code-bearing blocks once in a repeated top-level document", t => {
  const fixture = baseline.cases.find(item => item.id === "realistic-32000")!
  parsedCharacters = 0
  assert.equal(format(fixture.body, true), fixture.streaming)
  assert.ok(parsedCharacters < 1600, `code-range parser received ${parsedCharacters} characters for a 32 KB document`)
  t.diagnostic(`GFM code-range input: ${parsedCharacters} characters for ${fixture.body.length} source characters`)
})
