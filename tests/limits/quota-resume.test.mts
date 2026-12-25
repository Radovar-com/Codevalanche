import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { QUOTA_PAUSE_STATUS, QUOTA_RESUME_MESSAGES } from "../../lib/localization/codevalancheQuotaResumeMessages.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const choice = { driverId: "codex", harnessId: "codex", connectionId: "original", modelId: "gpt" }
const details = { provider: "codex", modelId: "codex:gpt", authRoute: "codex_chatgpt_subscription",
  observedAt: "2025-11-30T12:00:00Z", resetAt: "2030-01-02T03:04:05Z" }
function journal(patch = {}) {
  const quotaCheckpoint = { ...details, status: "paused_quota", checkpointId: "cp", physicalAttemptCount: 1,
    resumePolicy: "redispatch_same_request", ...patch }
  const input = { modelChoice: choice, selectedModelId: details.modelId, prompt: "private task" }
  const output = { codevalancheSubscriptionQuota: { format: "codevalanche-agent-subscription-quota/v1", details: { ...details, resetAt: quotaCheckpoint.resetAt } } }
  const state = { ...createEmptyCodevalancheAgentRunState(), runId: "paused", status: "running",
    workspace: { id: "project", conversationId: "chat", rootRef: "local:fixture" }, engine: input,
    toolCalls: [{ toolCallId: "tool", capabilityId: "external_agent.run", providerId: "external-agent",
      status: "resolved", stdout: [], stderr: [], input, output }] }
  const event = { v: 1, payloadV: 1, runId: "paused", ts: "2026-12-01T10:00:00Z" }
  return { ok: true, runId: state.runId, state, events: [
    { ...event, seq: 1, kind: "tool.resolved", payload: { toolCallId: "tool", output } },
    { ...event, seq: 2, kind: "run.checkpointed", payload: { pauseKind: "subscription_quota", quotaCheckpoint } },
  ] }
}

function restored(source: ReturnType<typeof journal>) {
  return buildCodevalancheAgentStudioProjection(source as never).quotaPause
}

test("only the current journal pause is actionable, without carrying the prompt", () => {
  const pause = restored(journal())
  assert.equal(pause?.connectionId, "original")
  assert.equal(pause?.resetAt, details.resetAt)
  assert.equal(pause?.observedAt, details.observedAt)
  assert.ok(!JSON.stringify(pause).includes("private task"))
  for (const patch of [{status:"cancelled"}, {status:"ambiguous"}, {resumePolicy:"user_review_required"}, {provider:"other"}]) {
    assert.equal(restored(journal(patch)), undefined)
  }
  for (const patch of [{status:"cancelled"}, {cancelRequested:true}, {pendingApprovalIds:["held"]}]) {
    const source = journal()
    Object.assign(source.state, patch)
    assert.equal(restored(source), undefined)
  }
  const old = journal()
  old.events.pop()
  assert.equal(restored(old), undefined)
  const retry = journal()
  retry.state.toolCalls.push({...retry.state.toolCalls[0], toolCallId:"new", status:"requested"})
  assert.equal(restored(retry), undefined)
})

test("missing, conflicting and undated evidence cannot supply an account or time", () => {
  const undated = journal()
  undated.state.toolCalls[0].output.codevalancheSubscriptionQuota.details.observedAt = "2024"
  assert.equal(restored(undated)?.observedAt, null)
  assert.equal(restored(undated)?.resetAt, null)
  for (const resetAt of [details.observedAt, "2025-11-30T14:59:59+03:00", "2030-02-30T10:00:00Z"]) {
    const pause = restored(journal({ resetAt }))
    assert.equal(pause?.resetAt, null)
    assert.equal(pause?.toolCallId, "tool", "the uncertain pause stays cancellable")
  }
  const later = "2025-11-30T15:00:01+03:00"
  assert.equal(restored(journal({ resetAt: later }))?.resetAt, later)
  for (const resetAt of [null, "2030", "2030-01-02T03:04:05", "invalid"]) {
    assert.equal(restored(journal({resetAt}))?.resetAt, null)
  }
  const conflict = journal()
  Object.assign(conflict.state, {turnModel:null})
  conflict.state.toolCalls[0].output.codevalancheSubscriptionQuota.details.resetAt = "2030-02-02T10:00:00Z"
  assert.equal(restored(conflict)?.connectionId, null)
  assert.equal(restored(conflict)?.resetAt, null)
  const changed = journal()
  Object.assign(changed.state.toolCalls[0].input, {pickedChoice:{...choice,connectionId:"new"}})
  assert.equal(restored(changed)?.connectionId, null)
  assert.equal(Object.keys(QUOTA_RESUME_MESSAGES).length, 18)
  assert.deepEqual(Object.keys(QUOTA_PAUSE_STATUS), Object.keys(QUOTA_RESUME_MESSAGES))
  for (const [observed, waiting, unknown] of Object.values(QUOTA_PAUSE_STATUS)) {
    assert.ok(observed.includes("{time}") && waiting.includes("{time}") && !unknown.includes("{time}"))
  }
  for (const copy of Object.values(QUOTA_RESUME_MESSAGES)) assert.equal(copy.split("{time}").length, 2)
})

test("reopening a paused conversation binds cancel to the original run even after switching accounts", async t => {
  const source = journal()
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {useAlternateModelContinuation} from "@/app/studio/_components/containers/useAlternateModelContinuation"
      import {CodevalancheStudioContinueAlternateModelOffer as Offer} from "@/app/studio/_components/CodevalancheStudioContinueAlternateModelOffer"
      window.before=${JSON.stringify(source)}
      window.calls=[]
      window.fetch=async (input,init={})=>{
        const path=new URL(input,location.href).pathname
        if(path==="/api/codevalanche-desktop/settings") return Response.json({ok:true,settings:{}})
        if(path==="/api/codevalanche-desktop/agent/runs/paused/events" && init.method==="GET")
          return Response.json(window.before)
        if(path!=="/api/codevalanche-desktop/agent/runs/paused/cancel" || init.method!=="POST")
          throw Error("Unexpected request")
        const {id,...command}=JSON.parse(init.body)
        if(!id || new Headers(init.headers).get("x-codevalanche-command-id")!==id) throw Error("Missing command id")
        window.calls.push({runId:"paused",...command})
        return Response.json({requestId:id,ok:true,runId:"paused",state:{runId:"paused",status:"cancelled"},
          queuePause:{attempted:true,paused:true,error:null}})
      }
      const choice=${JSON.stringify(choice)}
      const original=${JSON.stringify(restored(source))}
      function Screen(){
        const [alias,setAlias]=React.useState("Work")
        const [profileId,setProfileId]=React.useState("work-profile")
        window.profile=setProfileId
        const [pause,setPause]=React.useState(original)
        const [runId,setRunId]=React.useState("paused")
        window.run=setRunId
        window.alias=setAlias
        window.pause=setPause
        const [inventory,setInventory]=React.useState(null)
        window.inventory=data=>new Promise(resolve=>{
          setInventory(data)
          requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))
        })
        const options=[{id:"codex:gpt",label:"GPT",modelChoice:{...choice,connectionId:"new"},
          connections:[{connectionId:"new",alias:"Personal"},{connectionId:"original",profileId,alias}]}]
        const handle=useAlternateModelContinuation({workspaceId:"project",conversationId:"chat",selectedModelId:"codex:gpt",
          authorityIdentity:"new",currentRun:{runId,quotaPause:pause},isCurrent:()=>true,options,limitFlags:{},
          selectModel:()=>window.calls.push("switch"),submit:()=>window.calls.push("send")})
        return <Offer {...handle} options={options} inventory={inventory}/>
      }
      createRoot(document.getElementById("root")).render(<Screen/>)
      window.__ready=true
    `,
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("**/api/codevalanche-desktop/settings",route=>route.fulfill({json:{ok:true,settings:{}}}))
  const {errors} = await openCodevalancheChromiumBundle(t,script,{page, fixedTime:"2026-12-01T11:00:00Z"})
  page.setDefaultTimeout(3500)
  const row = page.getByTestId("studio-continue-alternate-model")
  assert.match(await row.innerText(), /Work/)
  assert.match(await row.innerText(), /Codex/)
  assert.match(await row.innerText(), /2025/)
  assert.match(await row.innerText(), /2030/)
  assert.doesNotMatch(await row.innerText(), /Personal|original|private task/)
  await page.evaluate("window.pause(previous=>({...previous,failedModelId:'codex:agent_default'}))")
  await page.waitForFunction("!document.body.innerText.includes('GPT')")
  assert.match(await row.innerText(), /Codex/)
  assert.match(await row.innerText(), /Work/)
  const connectionId = "cvconn_01234567-89ab-4cde-8123-456789abcdef"
  const entry = { connectionId, legacyConnectionId:"a".repeat(32), driverId:"codex", harnessId:"codex",
    kind:"managed_account", method:"official_login", label:"Research", profileId:"acct_00000123" }
  await page.evaluate(`window.pause(previous=>({...previous,connectionId:${JSON.stringify(connectionId)}}))`)
  await row.locator("bdi").waitFor({state:"detached"})
  const show = (entries: object[], accounts = "current") =>
    page.evaluate(`window.inventory(${JSON.stringify({sources:{accounts},entries})})`)
  for (const [entries, freshness] of [
    [[entry],"stale"], [[entry,entry],"current"], [[{...entry,label:"private@example.invalid"}],"current"],
    [[{...entry,driverId:"anthropic-cli"}],"current"], [[{...entry,legacyConnectionId:null}],"current"],
  ] as const) {
    await show([...entries], freshness)
    assert.doesNotMatch(await row.innerText(), /Research|Work|Personal|cvconn_|acct_|@/)
  }
  await show([entry])
  await row.locator("bdi").waitFor()
  assert.match(await row.innerText(), /Research/)
  await page.evaluate("window.pause(previous=>({...previous,connectionId:'original'}))")
  await page.waitForFunction("document.body.innerText.includes('Work')")
  await page.evaluate("window.pause(previous=>({...previous,failedModelId:'codex:gpt',resetAt:'2026-01-02T03:04:05Z'}))")
  await page.waitForFunction("document.body.innerText.includes('2026')")
  assert.match(await row.innerText(), /2025/)
  await page.evaluate("window.pause(previous=>({...previous,resetAt:'2030-01-02T03:04:05Z'}))")
  await page.evaluate("window.run('next')")
  await row.waitFor({state:"detached"})
  await page.evaluate("window.run('paused')")
  await row.waitFor()
  await page.evaluate("window.pause(previous=>({...previous,conversationId:'another'}))")
  await row.waitFor({state:"detached"})
  await page.evaluate("window.pause(previous=>({...previous,conversationId:'chat'}))")
  await row.waitFor()
  await page.evaluate("window.alias('user@example.invalid')")
  await page.getByText("Work",{exact:false}).waitFor({state:"detached"})
  assert.doesNotMatch(await row.innerText(), /@|Personal/)
  await page.evaluate("window.profile('default')")
  await row.locator("bdi").waitFor()
  assert.doesNotMatch(await row.innerText(), /@|Personal|^default$|original/)
  await page.evaluate("window.pause(previous=>({...previous,connectionId:null}))")
  await row.locator("bdi").waitFor({state:"detached"})
  await page.evaluate("window.pause(previous=>({...previous,resetAt:null}))")
  await page.waitForFunction("!document.body.innerText.includes('2030')")
  await page.evaluate("window.before.state.toolCalls[0].toolCallId='other'")
  await page.getByTestId("cancel-auto-resume").click()
  await page.getByRole("alert").waitFor()
  assert.deepEqual(await page.evaluate("window.calls"), [])
  await page.evaluate("window.before.state.toolCalls[0].toolCallId='tool'")
  await page.evaluate("window.pause(previous=>({...previous,resetAt:'2030-01-02T03:04:05Z'}))")
  await page.waitForFunction("document.body.innerText.includes('2030')")
  await page.getByTestId("cancel-auto-resume").click()
  await row.waitFor({state:"detached"})
  assert.deepEqual(await page.evaluate("window.calls"), [{runId:"paused",reason:"user",autoCancelIfSafe:true}])
  assert.deepEqual(errors, [])
})
