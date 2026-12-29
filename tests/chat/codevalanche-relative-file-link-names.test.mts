import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import { remarkCodevalancheAssistantProse } from "../../app/studio/_components/chatMessageMarkdownRemark.ts"
import { unescapeMarkup } from "../_helpers/renderedMarkup.mts"

const source = await readFile(new URL("../../app/studio/_components/CodevalancheStudioChatMessageBody.tsx", import.meta.url), "utf8")
const start = source.indexOf("export function resolveAssistantWorkspaceLinkPath")
const resolverSource = stripTypeScriptTypes(source.slice(start, source.indexOf("\n}\n", start) + 3).replace("export function", "function"))
const resolve = new Function(`${resolverSource}\nreturn resolveAssistantWorkspaceLinkPath`)() as (href: string | undefined) => string | null

/** The file a link in an answer asks the engine for, through the app's own Markdown steps. */
function requestedPath(markdown: string): string | null {
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [[remarkCodevalancheAssistantProse, { workspaceId: "ws" }]], urlTransform: url => url }, markdown))
  const href = unescapeMarkup(/href="([^"]*)"/u.exec(html)?.[1] ?? "")
  assert.ok(href)
  return href.startsWith("/studio?") ? new URL(href, "http://studio.local").searchParams.get("path") : resolve(href)
}

test("a relative link to a file with a space, a diacritic or a special sign asks for the file's real name", () => {
  assert.equal(requestedPath("[a](<docs/plan de lucru.md>)"), "docs/plan de lucru.md")
  assert.equal(requestedPath("[a](docs/plan%20de%20lucru.md)"), "docs/plan de lucru.md")
  assert.equal(requestedPath("[a](docs/Ședință.md)"), "docs/Ședință.md")
  assert.equal(requestedPath("[a](src/numărare.ts:42)"), "src/numărare.ts")
  assert.equal(requestedPath("[a](<src/C%23 note.py>)"), "src/C# note.py")
  assert.equal(requestedPath("[a](<out/🎬 film.mp4>)"), "out/🎬 film.mp4")
  assert.equal(requestedPath("[a](<out/100% gata.py>)"), "out/100% gata.py")
  assert.equal(requestedPath("[a](app/[...slug]/page.tsx)"), "app/[...slug]/page.tsx")
  assert.equal(resolve("src/100%255Cname.ts"), "src/100%5Cname.ts", "decoded once only")
})

test("a relative link written with backslashes asks for the same path as one with slashes", () => {
  assert.equal(resolve("%2Fetc/hosts"), null, "a decoded absolute path is not a project file")
  assert.equal(requestedPath(String.raw`[a](src\app.ts:12)`), "src/app.ts")
  assert.equal(requestedPath(String.raw`[a](.\src\app.ts)`), "src/app.ts")
})

test("control: plain paths, percent signs, anchors and other addresses stay as they were", () => {
  assert.equal(requestedPath("[a](src/app.ts:12)"), "src/app.ts")
  assert.equal(requestedPath("[a](src/app.ts#L10)"), "src/app.ts")
  assert.equal(resolve("src/100%value.ts"), "src/100%value.ts")
  for (const other of ["https://example.com/a%20b.ts", "/studio?path=a", "#a"]) assert.equal(resolve(other), null)
})
