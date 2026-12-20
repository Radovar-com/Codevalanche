// Maintainer, 8 Dec 2026: the Coordinator's chat is a conversation like in Claude: no box that counts agents
// ("Verified: 4 · Reported, not verified: 1") and none that lists them with "Verified" and "Proof". A finished
// mission with verified and unverified agents draws no such box, with an engine that sends `missionResult` and
// with an older one that does not; what the Coordinator read is still one quiet "show more" line.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

async function mount(t: TestContext, engineSendsMissionResult: boolean) {
  const bundle = await buildCodevalancheChromiumBundle({ stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" }, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "app/studio/_components/CodevalancheStudioCoordinatorAttention": "exports.CodevalancheStudioCoordinatorAttention=()=>null;",
  }, entry: `import React from 'react';import{createRoot}from'react-dom/client';
    import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{CodevalancheStudioCoordinatorActivity as Activity}from'@/app/studio/_components/CodevalancheStudioCoordinatorActivity';
    const tasks=[
      {assignmentId:'a1',conversationId:'c1',title:'PDF',state:'verified',changedFiles:[{path:'a.pdf'}],check:{outcome:'passed',note:null,tests:8,round:1}},
      {assignmentId:'a2',conversationId:'c2',title:'UI',state:'done_not_verified',changedFiles:[]}];
    const missionResult={workers:[
      {agentId:'a-pdf',title:'PDF',conversationId:'c1',status:'verified',attempt:1,proof:{checkId:7,fingerprint:'f1',files:[]}},
      {agentId:'a-ui',title:'UI',conversationId:'c2',status:'reported',attempt:1}]};
    const surface={workspaceId:'w1',conversationId:'coord',openThread(){},onOpenFile(){},onViewChanges(){},
      overview:{tasks,${engineSendsMissionResult ? "missionResult," : ""}sources:[{id:'s1',label:'Notes',conversationId:'c9'}]},
      summary:{lifecycle:'active',goal:'Ship the report',working:false,waitingCount:0,oldestAttention:null,
        counts:{total:2,working:0,queued:0,verified:1,notVerified:1,accepted:0}}};
    function Committed(){React.useEffect(()=>{window.__committed=true},[]);return null}
    createRoot(document.getElementById('root')).render(<Context.Provider value={surface}><div data-testid="activity"><Activity/></div><Committed/></Context.Provider>);window.__ready=true;` })
  return openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 900, height: 400 } })
}

for (const engineSendsMissionResult of [false, true]) {
  test(`a finished mission with verified and unverified agents draws no result box (engine ${engineSendsMissionResult ? "with" : "without"} missionResult)`, async t => {
    const f = await mount(t, engineSendsMissionResult)
    await f.page.waitForFunction(() => (window as any).__committed === true)
    const activity = f.page.getByTestId("activity")
    assert.match(await activity.innerText(), /1/u, "the sources line is still there, so the component did render")
    for (const id of ["coordinator-result", "coordinator-result-row", "coordinator-mission-result", "coordinator-result-proof"]) {
      assert.equal(await f.page.getByTestId(id).count(), 0, id)
    }
    const text = await f.page.locator("body").innerText()
    assert.doesNotMatch(text, /verified|proof/iu, text)
    assert.deepEqual(f.errors, [])
  })
}

test("the transcript ends with the Coordinator's words: nothing mounts a mission result after them", () => {
  const components = path.join(ROOT, "app/studio/_components")
  for (const gone of ["CodevalancheStudioCoordinatorResult.tsx", "codevalancheStudioCoordinatorResultModel.ts"]) {
    assert.equal(existsSync(path.join(components, gone)), false, gone)
  }
  for (const file of ["CodevalancheStudioChatTranscriptView.tsx", "CodevalancheStudioCoordinatorActivity.tsx", "CodevalancheStudioCoordinatorAwayLine.tsx"]) {
    assert.doesNotMatch(readFileSync(path.join(components, file), "utf8"), /CoordinatorResult|MissionResult\b|coordinator-result/u, file)
  }
})
