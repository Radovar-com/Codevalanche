import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type RunFixture = { calls: string[]; complete(id: string): void }

test("Run now keeps each automation busy until its own response and blocks repeat Enter", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const completed = new Set(), responses = []
      const item = (id, name) => row(saved({ id, name, modelId: "auto", trigger: { type:"manual" }, enabled:true, revision:1 }),{ running:false, runningRunId:null, nextRunAt:null,
        lastRun: completed.has(id) ? ran({ automationId:id, runId:"run-"+id, startedAt:"2026-12-01T10:00:00Z",
          outcome:"success", triggerFired:"manual" }) : null })
      const json = body => new Response(JSON.stringify(body), {status:200, headers:{"content-type":"application/json"}})
      window.calls = []
      window.fetch = async (url, init) => {
        if (String(url).endsWith("/run") && init.method === "POST") {
          const id = String(url).split("/").at(-2)
          window.calls.push(id)
          return new Promise(resolve => responses.push({id, resolve}))
        }
        return json({ok:true, items:[item("a","Review staged changes"), item("b","Check release notes")], models:[], runs:[], occurrences:[]})
      }
      window.complete = id => {
        completed.add(id)
        for (const request of responses.filter(row => row.id === id)) request.resolve(json({ok:true, runId:"run-"+id}))
      }
      document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
      const workspace = {id:"w", name:"Atlas", rootDir:"/w", slug:"atlas", createdAt:"2026-01-01T00:00:00Z", updatedAt:"2026-01-01T00:00:00Z"}
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="w" onClose={() => {}} />
      </TooltipProvider>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:960,height:680}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const a = page.getByTestId("automation-run-now-a")
  const b = page.getByTestId("automation-run-now-b")
  const names = { a:"Review staged changes", b:"Check release notes" }
  const back = page.getByTestId("board-back")
  const open = async (id: "a"|"b") => {
    if (await page.getByTestId("automation-run-now-"+id).isVisible()) return
    if (await back.isVisible()) await back.click()
    await page.getByRole("button",{name:names[id],exact:true}).click()
    await page.getByTestId("automation-run-now-"+id).waitFor()
  }
  const pending = async () => {
    await open("a")
    const first = await a.getAttribute("aria-busy")
    await open("b")
    return [first, await b.getAttribute("aria-busy")]
  }
  const calls = () => page.evaluate(() => (window as unknown as RunFixture).calls)
  const complete = async (id: "a"|"b") => {
    await open(id)
    await page.evaluate(id => (window as unknown as RunFixture).complete(id), id)
    await page.getByTestId("automation-status-"+id).getByText("Success").waitFor()
  }
  await open("a")
  await a.click()
  await open("b")
  await b.click()
  await page.waitForFunction(() => (window as unknown as RunFixture).calls.length === 2)
  const both = await pending()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-starts-1.png"})
  await open("a")
  await a.press("Enter")
  await complete("a")
  const secondOnly = await pending()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-starts-2.png"})
  await open("b")
  await b.press("Enter")
  await complete("b")
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-starts-3.png"})
  assert.deepEqual(errors, [])
  assert.deepEqual(await calls(), ["a","b"], "repeat Enter must not send another run while awaiting its first response")
  assert.deepEqual(both, ["true","true"])
  assert.deepEqual(secondOnly, [null,"true"])
  assert.deepEqual(await pending(), [null,null])
})
