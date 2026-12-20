import assert from "node:assert/strict"
import test from "node:test"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { defaultUrlTransform } from "react-markdown"
import { isStudioAssistantAbsoluteFileHref, resolveStudioAssistantAbsoluteFilePath } from "../../app/studio/_components/codevalancheStudioAssistantFileLinks.ts"
import { buildCodevalancheStudioFileRoute } from "../../app/studio/_components/codevalancheStudioFileRoute.ts"
import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"

const parser = unified().use(remarkParse).use(remarkRehype)
type Node = { tagName?: string; properties?: { href?: string }; children?: Node[] }
function renderedHref(markdown: string): string {
  const prepared = formatAssistantMessageMarkdown(markdown, "ws_fixture", { conversationId: "chat_fixture" })
  const tree = parser.runSync(parser.parse(prepared)) as Node
  const find = (node: Node): string | undefined => node.tagName === "a" ? node.properties?.href : node.children?.map(find).find(Boolean)
  const href = find(tree)
  assert.ok(href, "the real Markdown producer must emit an anchor")
  return href
}
function editorRoute(markdown: string, root = "C:/Work/project") {
  const raw = renderedHref(markdown)
  const href = isStudioAssistantAbsoluteFileHref(raw) ? raw : defaultUrlTransform(raw)
  const relative = resolveStudioAssistantAbsoluteFilePath(href, root)
  return relative === null ? null : buildCodevalancheStudioFileRoute({ workspaceId: "ws_fixture", conversationId: "chat_fixture", path: relative, tab: "code" })
}
const expected = "/studio?workspaceId=ws_fixture&conversationId=chat_fixture&path=src%2Fa.ts&tab=code"

test("control: existing forward slash paths stay bound to the selected editor", () => {
  assert.equal(editorRoute("[a](C:/Work/project/src/a.ts:12)"), expected)
})
for (const markdown of [String.raw`[a](C:\Work\project\src\a.ts:12)`, String.raw`<C:\Work\project\src\a.ts:12>`]) {
  test(`P24 real Markdown Windows URI reaches the existing editor: ${markdown}`, () => {
    assert.match(renderedHref(markdown), /%5C/iu)
    assert.equal(editorRoute(markdown), expected)
  })
}
test("P24 UNC backslashes normalized by Markdown retain the correct share", () => {
  const markdown = String.raw`[a](\\server\share\project\src\a.ts:12)`
  assert.equal(editorRoute(markdown, String.raw`\\server\share\project`), expected)
  assert.equal(editorRoute(markdown, String.raw`\\other\share\project`), null)
})
test("percent signs are decoded once and do not turn a literal %5C into a separator", () => {
  assert.equal(editorRoute("[a](C:/Work/project/src/100%value.ts)"), "/studio?workspaceId=ws_fixture&conversationId=chat_fixture&path=src%2F100%25value.ts&tab=code")
  assert.equal(editorRoute("[a](C:/Work/project/src/100%255Cname.ts)"), "/studio?workspaceId=ws_fixture&conversationId=chat_fixture&path=src%2F100%255Cname.ts&tab=code")
})
test("Windows traversal and other drives stay outside the selected project", () => {
  assert.equal(editorRoute(String.raw`[a](C:\Work\project\..\outside.ts:12)`), null)
  assert.equal(editorRoute(String.raw`[a](D:\Work\project\src\a.ts:12)`), null)
})

test("angle-wrapped Windows paths in fenced and inline code remain literal data", () => {
  const body = String.raw`<C:\Work\project\src\a.ts:12>`
  for (const input of [`\`\`\`text\n${body}\n\`\`\``, `\`${body}\``]) {
    assert.equal(formatAssistantMessageMarkdown(input, "ws_fixture"), input)
  }
})
