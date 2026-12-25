import { textsByLanguage } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
const WORK_PROOF_MESSAGES = textsByLanguage("studio.workProof.", "studio.turnRecheck.", "studio.observation.")

// 1.1.89.3: the sentence under an answer whose own test was repeated by the app.
test("a finished turn that changed tests ends with one plain sentence, or with nothing", async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAgentTurnJournalRow as Row} from "./app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx"
      const root=createRoot(document.getElementById("root"))
      window.posts=[]
      window.reads=0
      window.fetch=async(url,init={})=>{
        if(init.method==="POST"){ window.posts.push(JSON.parse(init.body)); return new Response(JSON.stringify({ok:true,recheck:window.answer})) }
        window.reads++
        return new Response(JSON.stringify({ok:true,summary:window.summary}))
      }
      window.show=(runId,answer,summary)=>{
        window.answer=answer
        window.summary={status:"complete",counts:{created:1,deleted:0,modified:1,renamed:0},...summary}
        root.render(<Row key={runId} workspaceId="w" runId={runId}/>)
      }
    ` },
    bundle: true, charset: "utf8", write: false, format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "fixture-localization", setup(builder) {
      builder.onResolve({ filter: /codevalancheStudioLocalization/ }, () => ({ path: "strings", namespace: "fixture" }))
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        const words=${JSON.stringify(WORK_PROOF_MESSAGES.en)}
        export const translateCodevalancheStudio=(key,values={})=>(words[key]??key).replace(/\\{(\\w+)\\}/g,(_,name)=>values[name])
        export const useCodevalancheStudioLocalization=()=>({translator:{formattingLocale:'en'},t:translateCodevalancheStudio})
      ` }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
  await page.goto("http://127.0.0.1/fixture")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const show = async (run: string, answer: unknown, summary: object) => {
    const reads = await page.evaluate(args => { (window as any).show(...args); return (window as any).reads }, [run, answer, summary] as const)
    await page.waitForFunction(before => (window as any).reads > before, reads)
    await page.getByTestId("agent-turn-journal").waitFor()
    // Both answers come from the stub above, so two painted frames show what they led to.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  }
  const line = page.getByTestId("turn-recheck")

  await show("fixed", { fixed: true, name: "sends once" }, { tests: true })
  assert.equal(await line.textContent(), "I repeated the test “sends once”: it failed on the old code and passes on the new code.")
  assert.equal(await line.locator("button, svg, [role]").count(), 0, "a sentence, not a card")
  assert.equal(await line.evaluate(node => getComputedStyle(node).borderTopWidth), "0px")

  await show("both", { fixed: false, name: "sends once" }, { tests: true })
  assert.equal(await line.textContent(), "The test “sends once” also passes on the old code, so it does not prove a fix.")

  await show("unknown", null, { tests: true })
  assert.equal(await line.count(), 0)

  const asked = await page.evaluate(() => (window as any).posts)
  assert.deepEqual(asked, ["fixed", "both", "unknown"].map(runId => ({ runId, action: "recheck" })))
  await show("no-tests", { fixed: true, name: "sends once" }, {})
  await show("undone", { fixed: true, name: "sends once" }, { tests: true, status: "undone" })
  assert.equal(await line.count(), 0)
  assert.equal(await page.evaluate(() => (window as any).posts.length), 3, "nothing else is asked about")
})

test("both sentences name the test in every language", () => {
  for (const [locale, words] of Object.entries(WORK_PROOF_MESSAGES)) {
    for (const key of ["studio.turnRecheck.fixed", "studio.turnRecheck.both"] as const) {
      assert.equal(words[key].split("{name}").length, 2, `${locale} ${key}`)
    }
  }
})
