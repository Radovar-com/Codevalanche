import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the history names a retry request without claiming that a skipped run took place", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "@/app/studio/_components/codevalancheStudioAutomationList"
      import { TooltipProvider } from "@/components/ui/tooltip"
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      const automation = { id:"qa", name:"Review staged changes", enabled:true, modelId:"auto", trigger:{type:"manual"},
        revision:1, retryPolicy:{strategy:"none", maxAttempts:1} }
      const runs = [false,true].map((manualRetry,i) => ({
        runId:"skip"+i, automationId:"qa", startedAt:"2026-12-0"+(2-i)+"T10:00:00Z", triggerFired:"retry",
        manualRetry, outcome:"skipped", deliveryResolution:"source_succeeded", definition:automation,
      }))
      createRoot(document.getElementById("root")).render(
        <TooltipProvider><main style={{maxWidth:420, margin:"20px auto"}}>
          <CodevalancheStudioAutomationList items={[{automation,running:false,lastRun:runs[0]}]} models={[]}
            nowMs={Date.parse("2026-12-02T10:30:00Z")} expandedRunsFor="qa" expandedRuns={runs} pendingRunId={null} pendingCancelId={null}
            pendingRetryRunId={null} />
        </main></TooltipProvider>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:960,height:680}, language:"en", theme:"light",
  })
  await page.getByTestId("automation-run-group-skip1").waitFor({timeout:6000})
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-language-1.png"})
  const text = await page.locator("main").innerText()
  assert.deepEqual(errors, [])
  assert.equal(await page.getByText(/^Retry did not run/).count(), 2)
  assert.match(text, /Manual · Auto · No automatic retries/)
  assert.match(text, /Automatic retry/)
  assert.match(text, /Retry requested by you/)
  assert.doesNotMatch(text, /Retried/)
})
