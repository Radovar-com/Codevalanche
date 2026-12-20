import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("real sidebar snippet highlights original Romanian, Arabic and Chinese without interpreting HTML", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
    import React from "react"; import {createRoot} from "react-dom/client";
    import {CodevalancheConversationSearchSnippet} from "@/app/studio/_components/CodevalancheConversationSearchSnippet";
    const words=["ȘTIINȚĂ","مرحبا","世界","<script>bad</script>"];
    function App(){return words.map(word=>{const snippet="😀 context "+word+" after";return <p key={word}><CodevalancheConversationSearchSnippet result={{snippet,snippetMatchStart:snippet.indexOf(word),snippetMatchLength:word.length}}/></p>})}
    createRoot(document.getElementById("root")).render(<App/>);window.__ready=true;
  `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  assert.deepEqual(await page.locator("mark").allTextContents(), [
    "ȘTIINȚĂ",
    "مرحبا",
    "世界",
    "<script>bad</script>",
  ])
  assert.equal(await page.locator("mark script").count(), 0)
  assert.deepEqual(errors, [])
})
