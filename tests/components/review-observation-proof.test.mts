import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("split review keeps observations and their evidence on one file, version and conversation", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/link": `const React=require("react"); module.exports={__esModule:true,default:props=>React.createElement("a",props)}` },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr"',
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesStatsSummary": "exports.CodevalancheStudioChangedFilesStatsSummary=()=>null",
      "app/studio/_components/codevalancheStudioChangedFilesDiffStats": "exports.projectCodevalancheStudioChangedFilesDiffStats=()=>null",
      "app/studio/_components/CodevalancheFileRowIcon": "exports.CodevalancheFileRowIcon=()=>null",
      "lib/ui/codevalancheAppearanceRuntime": 'exports.useCodevalancheAppearance=()=>({state:{timestampFormat:"locale"}})',
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {ChangedFilesCard} from "@/app/studio/_components/CodevalancheStudioChangedFilesCard"
      import {reviewEvidenceFor} from "@/app/studio/_components/ReviewObservationEvidence"
      import {dispatchCodevalancheStudioWorkspaceFilesChanged} from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
      window.refresh=()=>dispatchCodevalancheStudioWorkspaceFilesChanged("workspace")
      import {buildAiReviewHunkDecisionKey} from "@/app/studio/_components/containers/agentChatAiReviewDecisions"
      localStorage.setItem("codevalanche.diff.view.v1","split")
      const root=createRoot(document.getElementById("root"))
      const paths=["one/send.ts","two/send.ts"]
      const hunkId="hunk_"+"a".repeat(32)
      const calls=window.writes=[]
      const record=(...args)=>{calls.push(args)}
      const date=ms=>new Date(ms).toISOString()
      window.draw=(conversationId="thread",variant="a",before="1")=>{
        const files=paths.map((path,i)=>({path,status:"modified",beforeLineCount:1,afterLineCount:1,lineDelta:0,
          diffSha256:(i?"b":variant).repeat(64),afterSha256:(i?"2":"1").repeat(64),previewLines:[],
          hunks:[{id:hunkId,header:"@@ -1 +1 @@",oldStart:1,newStart:1,oldCount:1,newCount:1,truncated:false,
            lines:[{type:"remove",value:"old"},{type:"add",value:"new"}]}]}))
        const runId=conversationId==="thread"?"source":"other"
        const key=buildAiReviewHunkDecisionKey("source",paths[0],"a".repeat(64),hunkId)
        const comments={[key]:[{id:"n1",revision:1,comment:"private observation",createdAt:date(120)}]}
        const source={kind:"agent",relatedId:runId,createdAt:date(100),changedPaths:paths,changedFileDiffs:files}
        const edit=(relatedId,idx,time,taskId)=>({kind:"agent",relatedId,origin:{taskId},changedPaths:[paths[idx]],createdAt:date(time),
          changedFileDiffs:[{...files[idx],beforeSha256:before.repeat(64),afterSha256:"3".repeat(64),diffSha256:"d".repeat(64)}]})
        const history={workspaceId:"workspace",entries:[source,edit("wrong-file",1,150,"thread"),
          edit("fork",0,160,"other"),edit("old",0,110,"thread"),edit("follow",0,270,"thread")]}
        flushSync(()=>root.render(<ChangedFilesCard id="card" messageId="message" runId={runId}
          renderReviewEvidence={reviewEvidenceFor("workspace",conversationId,history,source)}
          workspaceId="workspace" conversationId={conversationId} changedPaths={paths} changedFiles={[]} changedFileDiffs={files}
          aiReviewComments={comments} aiReviewDecisions={{}} collapsed={false} visualDiff={{artifacts:[],status:"not_applicable"}}
          onToggle={record} onUndo={record} onReviewFileDecision={record} onReviewHunkDecision={record}
          onApplyHunkChoices={record} onReviewHunkComment={record} onReviewHunkCommentEdit={record} onReviewHunkCommentDelete={record}/>))
      }
      window.draw()
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(4500)
  const draft = page.getByTestId("studio-review-hunk-comment-input")
  const note = page.getByTestId("studio-review-hunk-comment")
  const draw = (conversation = "thread", variant = "a", before = "1") =>
    page.evaluate(([c,v,b]) => Reflect.get(window,"draw")(c,v,b),[conversation,variant,before])
  const calls: string[] = []
  let sha = "3"
  let scope = "thread"
  let available = true
  let modifiedMs = 200
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  let wait = false
  await page.route("**/api/**",async route => {
    const url = new URL(route.request().url())
    calls.push(route.request().method()+" "+url.pathname+url.search)
    if (url.pathname.endsWith("/runs/follow")) {
      return route.fulfill({json:{ok:true,runId:"follow",state:{runId:"follow",workspace:{id:"workspace",conversationId:scope}}}})
    }
    if (url.pathname.endsWith("/runs/follow/steps")) {
      const step={kind:"command",id:"test",label:"node --test --secret=private-argument",status:"done",
        exitCode:0,startedAt:new Date(230).toISOString(),output:{lines:["private output"]}}
      return route.fulfill({json:{ok:true,steps:{format:"codevalanche.agent_run_steps.v1",runId:"follow",
        steps:[step],totalStepCount:1,omittedStepCount:0,settled:true}}})
    }
    if (url.pathname.endsWith("/files/status")) {
      return route.fulfill({json:{ok:true,path:"one/send.ts",probe:{state:"present",kind:"text",sizeBytes:4,sha256:sha.repeat(64)}}})
    }
    if (url.pathname.endsWith("/agent-turns")) {
      if (wait) await delayed
      return route.fulfill({json:{ok:true,workspaceId:"workspace",runId:"follow",proof:available ?
        {current:true,modifiedMs,createdAtMs:180,updatedAtMs:260,removed:[],disabled:[]} : null}})
    }
    return route.fulfill({json:{ok:false}})
  })
  await draft.first().waitFor()
  assert.equal(await page.locator('[data-mode="split"]').count(),2)
  const toggle = page.getByTestId("studio-hunk-collapse-toggle")
  await toggle.first().click()
  assert.equal(await toggle.last().getAttribute("aria-expanded"),"true")
  await toggle.first().click()
  await draft.first().fill("draft one")
  assert.equal(await draft.last().inputValue(),"")
  await draw("thread","c")
  assert.equal(await note.count(),0)
  assert.equal(await draft.first().inputValue(),"")
  await draw("another")
  assert.equal(await note.count(),0)
  assert.equal(await draft.first().inputValue(),"")
  await draw()
  assert.equal(await draft.first().inputValue(),"draft one")
  assert.equal(await note.count(),1)
  const evidence = note.locator("[data-review-evidence]")
  const button = evidence.getByRole("button")
  const refresh = () => page.evaluate(()=>Reflect.get(window,"refresh")())
  const unavailable = evidence.getByText(/No later check/)
  const checked = evidence.getByText(/Exited successfully/)
  assert.equal(calls.length,0)
  await button.click()
  await checked.waitFor()
  assert.match(await evidence.innerText(),/one\/send.ts · 111111111111 → 333333333333/)
  assert.doesNotMatch(await evidence.innerText(),/private|approved|accepted/i)
  await button.press("k")
  assert.equal(calls.length,4)
  assert.ok(calls.every(request => request.startsWith("GET ") && !/private|wrong-file|other|fork|two|old/.test(request)))
  assert.ok(calls.some(request => request.includes("/files/status?path=one%2Fsend.ts")))
  sha="4"
  await refresh()
  await evidence.getByText(/Files changed/).waitFor()
  assert.equal(await checked.count(),0)
  sha="3"
  await refresh()
  await checked.waitFor()
  modifiedMs=240
  await refresh()
  await evidence.getByText(/Files changed/).waitFor()
  modifiedMs=200
  available=false
  await refresh()
  await unavailable.waitFor()
  assert.equal(await checked.count(),0)
  available=true
  wait=true
  await Promise.all([page.waitForRequest("**/agent-turns?*"),refresh()])
  await draw("another")
  release()
  assert.doesNotMatch(await page.locator("body").innerText(),/private observation|Exited successfully/)
  await draw("thread","a","8")
  const count = calls.length
  await button.click()
  await unavailable.waitFor()
  assert.equal(calls.length,count)
  scope="different"
  await draw()
  await unavailable.waitFor()
  assert.equal(calls.length,count+1)
  assert.doesNotMatch(await evidence.innerText(),/333333333333/)
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/private|send.ts|draft one/)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"writes")),[])
  assert.deepEqual(errors,[])
})
