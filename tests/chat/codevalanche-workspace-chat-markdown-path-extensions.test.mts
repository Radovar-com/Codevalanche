import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"

// N2-L2, added by the R08 handoff: prefix matches must not open a different file.
const format = (body: string) => formatAssistantMessageMarkdown(body, "cws_1", { conversationId: "cwc_1" })

for (const [filePath, encoded] of [
  ["src/app/page.tsx", "src%2Fapp%2Fpage.tsx"],
  ["config/app.yaml", "config%2Fapp.yaml"],
  ["apps/web/package.json", "apps%2Fweb%2Fpackage.json"],
  ["content/blog/post.mdx", "content%2Fblog%2Fpost.mdx"],
] as const) {
  test(`a bare ${filePath} retains the full label and route`, () => {
    assert.equal(format(`See ${filePath}.`), `See [${filePath}](/studio?workspaceId=cws_1&conversationId=cwc_1&path=${encoded}&tab=code).`)
  })
  test(`an explicit link to ${filePath} retains the full route`, () => {
    assert.equal(format(`[source](${filePath})`), `[source](/studio?workspaceId=cws_1&conversationId=cwc_1&path=${encoded}&tab=code)`)
  })
}

for (const filePath of ["data/app.sqlite", "build/app.tsbuildinfo", "cfg/settings.jsonc", "logs/run.jsonl", "cache/mod.pyc"]) {
  test(`an unrecognized extension in ${filePath} never becomes a shorter file link`, () => {
    assert.equal(format(`See ${filePath}.`), `See ${filePath}.`)
    assert.equal(format(`[source](${filePath})`), `[source](${filePath})`)
  })
}

test("line anchors remain in the displayed file label", () => {
  assert.equal(format("See src/lib/util.ts:12."), "See [src/lib/util.ts:12](/studio?workspaceId=cws_1&conversationId=cwc_1&path=src%2Flib%2Futil.ts&tab=code).")
})
