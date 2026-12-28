import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("two long automation names stay distinct before running one in a narrow list", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "@/app/studio/_components/codevalancheStudioAutomationList"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const item = (id, name) => ({
        automation: { id, name, modelId: "auto", trigger: { type:"manual" }, enabled:true, retryPolicy:{ strategy:"none", maxAttempts:1 }, revision:1 },
        running:false, lastRun:id === "east" ? { runId:"review", automationId:id, startedAt:"2026-12-01T10:00:00Z", outcome:"waiting_review", triggerFired:"manual" } : null,
      })
      const items = ["west", "east"].map(id => item(id, "Review_Staged_Changes_International_Release_" + id.toUpperCase()))
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.invoked = []
      function Fixture(){
        const [expanded, setExpanded] = React.useState(null)
        return <TooltipProvider><main style={{maxWidth:420, margin:"20px auto"}}>
          <CodevalancheStudioAutomationList items={items} models={[]} nowMs={Date.now()} expandedRunsFor={expanded}
            expandedRuns={[]} onToggleRuns={id => setExpanded(id === expanded ? null : id)}
            pendingRunId={null} pendingCancelId={null} pendingRetryRunId={null} onRunNow={item => window.invoked.push(item.automation.id)} />
        </main></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:960,height:680}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const names = page.locator("p").filter({hasText:/Review_Staged_Changes_/})
  await names.last().waitFor()
  const visible = await names.evaluateAll(nodes => nodes.map(node => {
    const text = node.firstChild!
    const range = document.createRange()
    range.setStart(text, text.textContent!.length - 4)
    range.setEnd(text, text.textContent!.length)
    const suffix = range.getBoundingClientRect()
    const box = node.getBoundingClientRect()
    return suffix.width > 0 && suffix.left >= box.left - 1 && suffix.right <= box.right + 1 &&
      suffix.bottom <= box.bottom + 1 && node.scrollWidth <= node.clientWidth + 1
  }))
  const review = page.getByTestId("automation-status-east")
  assert.equal(await review.innerText(), "Waiting for review")
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-names-1.png"})
  const toggle = page.getByTestId("automation-toggle-runs").first()
  await toggle.press("Enter")
  assert.equal(await toggle.getAttribute("aria-expanded"), "true")
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-names-2.png"})
  await page.getByTestId("automation-run-now-east").press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as unknown as {invoked:string[]}).invoked), ["east"])
  assert.deepEqual(errors, [])
  assert.deepEqual(visible, [true,true], "WEST and EAST must both be visible without hover")
})
