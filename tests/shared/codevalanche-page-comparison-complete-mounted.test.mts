import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real comparison over the real reader and page index. Only the engine's stored version is played here
// (`document` in desktop/native/rust/codevalanche-projects/src/pages.rs, read by GET artifacts?pageId&version).
async function compare(t: Parameters<typeof openCodevalancheChromiumBundle>[0], before: string, after: string) {
  const html = (body: string) => `<!doctype html><html><body>${body}</body></html>`
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioPageComparison} from "@/app/studio/_components/CodevalancheStudioPageComparison"
      const versions=[{version:1},{version:2}]
      const row={pageId:"p1",title:"Plan",latestVersion:2,kind:"html",supported:true,versions}
      window.fetch=async()=>new Response(JSON.stringify({ok:true,workspaceId:"shop",pageId:"p1",page:row,version:1,source:${JSON.stringify(html(before))}}),{headers:{"content-type":"application/json"}})
      createRoot(document.getElementById("root")).render(<div style={{display:"flex",height:600}}>
        <CodevalancheStudioPageComparison workspaceId="shop" document={{...row,version:2,source:${JSON.stringify(html(after))}}} versions={[{version:1}]}/></div>)
      window.__ready=true
    `,
  }))
  const list = page.getByTestId("page-comparison-differences")
  await list.waitFor()
  return list.locator("li").evaluateAll(rows => rows.map(row => [...row.childNodes].map(node => node.textContent).join(" ")))
}
const CODE = "The page code changed."

test("a change far inside a long paragraph is shown, not called a code change", async t => {
  const start = "The plan keeps the same goals as last month and the same people work on it, so nothing in this first long sentence is new to anyone. "
  const rows = await compare(t, `<p>${start}The budget is 4000 euro.</p>`, `<p>${start}The budget is 9000 euro.</p>`)
  assert.equal(rows.length, 1)
  assert.match(rows[0]!, /4000 euro.*9000 euro/u)
})

test("every changed line is listed", async t => {
  const items = (word: string) => `<ul>${Array.from({ length: 30 }, (_, index) => `<li>${word} ${index + 1}</li>`).join("")}</ul>`
  const rows = await compare(t, items("old"), items("new"))
  assert.equal(rows.length, 30)
  assert.equal(rows[29], "Text old 30 new 30")
})

test("added and removed elements are not passed over in silence", async t => {
  assert.deepEqual(await compare(t, "<h1>Plan</h1><p>Same</p>", "<h1>Plan B</h1><p>Same</p><p>Extra</p>"), ["Text Plan Plan B", CODE])
  assert.deepEqual(await compare(t, "<h1>Plan</h1><p>Same</p>", "<h1>Plan B</h1>"), ["Text Plan Plan B", CODE])
})

test("a short change alone stays one plain row", async t => {
  assert.deepEqual(await compare(t, "<h1>Plan</h1><p>Same</p>", "<h1>Plan B</h1><p>Same</p>"), ["Text Plan Plan B"])
})
