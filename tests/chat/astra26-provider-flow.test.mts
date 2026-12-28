import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("five providers keep their identities through handoff and replace the live line with a single streaming reply", async t => {
  const cases = [
    ["codex","openai","Codex"], ["anthropic-cli","anthropic","Claude"], ["gemini","gemini","Gemini"],
    ["deepseek","deepseek","DeepSeek"], ["zai-plan","zai","Z.ai"],
  ] as const
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock": "module.exports={}",
    },
    stubsBySpec: {
      "next/navigation": "exports.useSearchParams=()=>new URLSearchParams()",
      "next/link": "exports.__esModule=true;exports.default='a'",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('Unexpected diagram')}}",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {useLatchedAgentRunProviderDriverId, readAgentRunOwnProviderDriverId} from "@/app/studio/_components/AgentWorkingMark"
      import {buildCodevalancheResponseTimelineParts} from "@/app/studio/_components/codevalancheResponseTimelineModel"
      import {LiveRow} from "@/app/studio/_components/CodevalancheResponseTimelineRunRows"
      import {CodevalancheStudioChatMessageView as Message} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      const cases = ${JSON.stringify(cases)}
      const root = createRoot(document.getElementById("root"))
      function Turn({driver, label, phase}) {
        const runId = "monthly-" + driver
        const hasReply = phase === "stream" || phase === "finished"
        const running = phase !== "finished"
        const projection = {runId, status:running ? "running_external_agent" : "finished", childActivities:[], agentPlan:null,
          handoff:hasReply ? null : phase, runProviderDriverId:phase === "handed" ? null : driver}
        const provider = useLatchedAgentRunProviderDriverId({
          runDriverId:readAgentRunOwnProviderDriverId({liveRunDriverId:projection.runProviderDriverId,pendingTurnDriverId:null}),
          selectedDriverId:null,isRunning:running,
        })
        const parts = buildCodevalancheResponseTimelineParts({projection,runHistory:[],isRunningAgent:running,
          runningMode:"write",runningStatusLabel:"",runningElapsedMs:4000,showLiveStatus:!hasReply,
          runningReviewCompare:null,workspaceRevisionNotice:null})
        return <section data-driver={driver} className="p-3">
          <h2 className="text-platform-caption">{label}</h2>
          {parts.map(p => p.kind === "live" ? <LiveRow key={p.id} part={p} providerDriverId={provider}/> : null)}
          {hasReply && <Message role="assistant" messageId={runId+"-answer"} runId={runId}
            streaming={running} runStatus={projection.status} literalText={running ? "Monthly total" : "Monthly total: 240 orders."}/>}
        </section>
      }
      window.showPhase = phase => root.render(<TooltipProvider><main data-phase={phase} className="mx-auto max-w-2xl p-4">
        {cases.map(([driver,,label]) => <Turn key={driver} driver={driver} label={label} phase={phase}/>)}
      </main></TooltipProvider>)
      window.showPhase("received")
      window.__ready = true
    `,
  }, {viewport:{width:960,height:680},theme:"light",language:"en"})
  await page.emulateMedia({reducedMotion:"reduce"})
  let step = 0
  for (const phase of ["received","handed","stream","finished"] as const) {
    if (step) await page.evaluate(next => Reflect.get(window,"showPhase")(next),phase)
    await page.locator('main[data-phase="' + phase + '"]').waitFor()
    step++
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/provider-flow-" + step + ".png"})
    for (const [driver,brand] of cases) {
      const row = page.locator('[data-driver="' + driver + '"]')
      const live = row.getByTestId("codevalanche-live-status-line")
      const reply = row.getByTestId("studio-chat-message-assistant")
      const waiting = phase === "received" || phase === "handed"
      assert.equal(await live.count(), waiting ? 1 : 0, driver + " " + phase)
      assert.equal(await reply.count(), waiting ? 0 : 1, driver + " " + phase)
      if (waiting) {
        const activity = live.getByTestId("codevalanche-live-status-activity")
        assert.equal(await activity.innerText(), CODEVALANCHE_STUDIO_MESSAGES_EN[`studio.liveStatus.handoff.${phase}`])
        assert.ok(await activity.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        assert.equal(await live.getByTestId("agent-working-mark").getAttribute("data-codevalanche-agent-mark"), brand)
      } else {
        const body = reply.locator('[aria-live="polite"]')
        assert.equal(await reply.getAttribute("data-message-run-id"), "monthly-" + driver)
        assert.equal(await body.getAttribute("aria-busy"), String(phase === "stream"))
        assert.equal(await body.innerText(), phase === "stream" ? "Monthly total" : "Monthly total: 240 orders.")
      }
    }
  }
  assert.deepEqual(errors, [])
})
