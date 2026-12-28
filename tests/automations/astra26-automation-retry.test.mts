import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a retry stays visible while pending and each previous delivery decision is readable", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "@/app/studio/_components/codevalancheStudioAutomationList"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const automation = { id:"qa", name:"Review staged changes", enabled:true, modelId:"auto", trigger:{type:"manual"},
        revision:1, retryPolicy:{strategy:"none", maxAttempts:1} }
      const run = (runId, day, deliveryResolution) => ({
        runId, automationId:"qa", startedAt:"2026-12-0"+day+"T10:00:00Z", triggerFired:"retry",
        outcome: deliveryResolution ? "skipped" : "failed", deliveryResolution, definition:automation,
      })
      const runs = [run("last",3), run("review",2,"source_waiting_review"), run("done",1,"source_succeeded")]
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.retries = []
      function Fixture(){
        const [pending, setPending] = React.useState(null)
        const retry = (item, run, options) => {
          window.retries.push([item.automation.id, run.runId, options.useLatestDefinition])
          setPending(run.runId)
          window.endRequest = () => setPending(null)
        }
        return <TooltipProvider><main style={{maxWidth:420, margin:"20px auto"}}>
          <CodevalancheStudioAutomationList items={[{automation,running:false,lastRun:runs[0]}]} models={[]}
            nowMs={Date.now()} expandedRunsFor="qa" expandedRuns={runs} pendingRunId={null} pendingCancelId={null}
            pendingRetryRunId={pending} onRetryRun={retry} />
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
  const retry = page.getByTestId("automation-retry-last")
  const latest = page.getByTestId("automation-retry-latest-last")
  await retry.waitFor()
  const reasons = page.getByText(/^Retry did not run/)
  const readable = await reasons.evaluateAll(nodes => nodes.map(n => n.clientWidth > 0 &&
    n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1))
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-retry-1.png"})
  await retry.press("Enter")
  await retry.waitFor({state:"detached"})
  assert.equal(await latest.count(), 0, "a second retry cannot be triggered while awaiting a result")
  const loading = await page.getByTestId("automation-run-group-last").getByRole("status").allTextContents()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-retry-2.png"})
  await page.evaluate(() => (window as unknown as {endRequest():void}).endRequest())
  await latest.waitFor()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-retry-3.png"})
  await latest.press("Enter")
  await latest.waitFor({state:"detached"})
  assert.deepEqual(await page.evaluate(() => (window as unknown as {retries:unknown[]}).retries),
    [["qa","last",false], ["qa","last",true]])
  assert.deepEqual(errors, [])
  assert.deepEqual({readable, loading:loading.some(text => text.includes("Loading"))},
    {readable:[true,true], loading:true}, "both reasons and the pending action must remain visible")
})
