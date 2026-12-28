import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type Scenario = "normal" | "late-403" | "late-files" | "gone" | "scoped" | "slow" | "folders"
const fixture = (scenario: Scenario = "normal") => buildCodevalancheChromiumBundle({
  sourceRevision: getEnvironment().ASTRA_MEDIA_REFRESH_BEFORE === "1" ? "476d0c2200d5ab2c3d20c2f050193f6c699b01dd"
    : getEnvironment().ASTRA_MEDIA_BEFORE === "1" ? "3f8999cd7b84d19119b83f369a19c6906eca8fe1" : undefined,
  stubsByModule: {
    "lib/desktop/notifications/stateNotificationClient": "exports.getStateNotificationClient=()=>({subscribe:(name,fn)=>{if(name==='running') window.running=fn; return ()=>{}}})",
  },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {useCodevalancheStudioPagesBoard} from "@/app/studio/_components/useCodevalancheStudioPagesBoard"
    import {dispatchCodevalancheStudioWorkspaceFilesChanged} from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
    const root=createRoot(document.getElementById("root"))
    const scenario=${JSON.stringify(scenario)}
    const gate=new Promise(resolve=>window.releaseFiles=resolve)
    window.phase=1
    window.log=[]
    window.profile="A"
    window.filesChanged=dispatchCodevalancheStudioWorkspaceFilesChanged
    window.publications=0
    const idOf=i=>"site-"+i
    window.fetch=async (url,options)=>{
      const parsed=new URL(url,location.href), params=parsed.searchParams
      const id=params.get("expectedWorkspaceId"), phase=window.phase, profile=window.profile
      const kind=params.get("includePages") ?? "media"
      const previous=params.get("ifMediaRevision")
      if(options.method!=="GET" || parsed.pathname!=="/api/codevalanche/workspaces/"+id+"/artifacts" ||
          (kind==="media" && params.get("recordedMedia")!=="1")) throw Error("Unexpected request")
      window.log.push({id,phase,profile,kind,previous})
      const version=scenario==="slow" || scenario==="scoped" ? 1 : phase
      const pages=[{pageId:"id",title:profile+" "+id+" page "+version,latestVersion:version,
        kind:"html",supported:true,createdAt:"2026-12-20T10:00:00Z"}]
      const base={ok:true,workspaceId:id}
      if(scenario==="folders") {
        const code=kind==="only" ? ({2:"page_data_invalid",4:"folder_replaced",8:"folder_unavailable"})[phase]
          : phase===6 ? "folder_access_denied" : null
        if(code) return Response.json({ok:false,code},{status:code==="folder_access_denied"?423:409})
      }
      if(scenario==="late-files" && kind==="only" && phase===2) return Response.json({ok:false},{status:403})
      if(kind==="only") return Response.json({...base,pages,boards:[],documents:[]})
      if(phase===1) await gate
      if(scenario==="late-403" && phase===1) return Response.json({ok:false},{status:403})
      if(scenario==="gone" && phase===2) return Response.json({ok:false},{status:404})
      if(id==="site-1" && phase===1 && scenario==="scoped") return Response.json({ok:false,code:"folder_open_failed"},{status:500})
      if(id==="site-1" && phase===1) return Response.json({ok:false,code:"artifact_path_refused"},{status:400})
      const mediaRevision=profile+"-"+id+(id==="site-1" ? "-"+phase : "")
      if(previous===mediaRevision) return Response.json({...base,mediaRevision,unchanged:true})
      const documents=[{path:profile+"-"+id+"-"+phase+".pdf",conversationId:"chat",createdAt:"2026-12-20T09:00:00Z",
        missing:false,modifiedAt:null,size:44,agent:"codex"}]
      return Response.json({...base,documents,mediaRevision,...(kind==="1"?{pages,boards:[]}:{})})
    }
    function Board({projects}){
      const {items,loading,unreadProjects,retry}=useCodevalancheStudioPagesBoard(projects)
      React.useLayoutEffect(()=>{window.publications++},[items])
      return <><button onClick={retry}>Retry</button><output data-loading={String(loading)} data-incomplete={String(unreadProjects.length>0)} data-unread={unreadProjects.join()}>
        {items.map(item=><div key={item.key} data-kind={item.kind}>{item.title}</div>)}
      </output></>
    }
    window.show=(profile,n)=>{
      window.profile=profile
      const projects=Array.from({length:n},(_,i)=>({id:idOf(i),name:idOf(i),tenantId:profile,ownerId:"operator",rootDir:"/fixed/"+i}))
      root.render(<Board projects={projects}/>)
    }
    window.leave=()=>root.render(null)
    window.show("A",scenario==="normal" || scenario==="scoped" ? 170 : 1)
    window.__ready=true
  `,
})

test("Pages: 170 page lists precede media, a corrupt history cannot hide pages and only changed results are replaced", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => Reflect.get(window, "log").some((request: {kind: string}) => request.kind !== "only"))
  const log = () => page.evaluate(() => Reflect.get(window, "log") as {id: string, kind: string, phase: number, previous: string | null}[])
  const first = await log()
  assert.equal(first.findIndex(row => row.kind !== "only"), 170)
  const pages = page.locator('[data-kind="page"]')
  const files = page.locator('[data-kind="pdf"]')
  await pages.nth(169).waitFor()
  assert.equal(await files.count(), 0)
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  // Nothing the person can do repairs a damaged history, so nothing is said about it.
  await page.locator('output[data-loading="false"][data-incomplete="false"]').waitFor()
  assert.equal(await pages.count(), 170)
  assert.equal(await files.count(), 169)
  await page.getByText("A site-1 page 1", {exact:true}).waitFor()
  await page.evaluate(() => Reflect.set(window, "phase", 2))
  await page.getByRole("button", {name:"Retry"}).click()
  await page.getByText("A-site-1-2.pdf", {exact:true}).waitFor()
  await page.waitForFunction(() => Reflect.get(window, "log").filter((r: {phase:number,kind:string}) => r.phase === 2 && r.kind === "media").length === 170)
  const second = (await log()).filter(row => row.phase === 2 && row.kind === "media")
  assert.equal(second.length, 170)
  assert.deepEqual(second.filter(row => row.previous === null).map(row => row.id), ["site-1"])
  assert.equal(await files.count(), 170)
  await page.getByText("A-site-1-2.pdf", {exact:true}).waitFor()
  await page.getByText("A-site-0-1.pdf", {exact:true}).waitFor()
  assert.deepEqual(errors, [])
})

test("Pages: removed projects and a profile switch cannot inherit a pending file list or a revision", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => Reflect.get(window, "log").some((request: {kind: string}) => request.kind === "media"))
  await page.evaluate(() => {
    Reflect.set(window, "phase", 2)
    Reflect.get(window, "show")("B", 1)
  })
  await page.getByText("B-site-0-2.pdf", {exact:true}).waitFor()
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  await page.evaluate(() => Reflect.get(window, "show")("B", 0))
  await page.locator("output").filter({hasNot:page.locator("div")}).waitFor({state:"attached"})
  await page.evaluate(() => {
    Reflect.set(window,"phase",3)
    Reflect.get(window, "show")("B", 1)
  })
  await page.getByText("B-site-0-3.pdf", {exact:true}).waitFor()
  const profile = await page.evaluate(() => (Reflect.get(window, "log") as {profile:string,kind:string,previous:string|null}[])
    .filter(row => row.profile === "B" && row.kind === "media").map(row => row.previous))
  assert.deepEqual(profile, [null,null])
  assert.deepEqual(await page.locator("output div").allTextContents(), ["B site-0 page 3", "B-site-0-3.pdf"])
  assert.deepEqual(errors, [])
})

for (const scenario of ["late-403", "late-files"] as const) {
  test("Pages: a newer workspace decision supersedes old media " + scenario, async t => {
    const {page, errors} = await openCodevalancheChromiumBundle(t, await fixture(scenario))
    await page.waitForFunction(() => Reflect.get(window, "log").some((request: {kind:string}) => request.kind === "media"))
    const retry = async (phase: number) => {
      await page.evaluate(n => Reflect.set(window, "phase", n), phase)
      await page.getByRole("button", {name:"Retry"}).click()
    }
    await page.getByText("A site-0 page 1", {exact:true}).waitFor()
    await retry(2)
    const current = scenario === "late-files" ? 3 : 2
    if (scenario === "late-files") {
      await page.locator("output div").waitFor({state:"detached"})
      await retry(3)
    }
    await page.getByText("A site-0 page " + current, {exact:true}).waitFor()
    await page.evaluate(() => Reflect.get(window, "releaseFiles")())
    await page.locator('output[data-loading="false"]').waitFor({state:"attached"})
    const media = await page.evaluate(() => (Reflect.get(window, "log") as {kind:string, phase:number, previous:string|null}[])
      .filter(row => row.kind === "media").map(row => [row.phase, row.previous]))
    assert.deepEqual(media, [[1,null],[current,null]])
    assert.deepEqual(await page.locator("output div").allTextContents(),
      ["A site-0 page " + current, "A-site-0-" + current + ".pdf"])
    assert.equal(await page.locator("output").getAttribute("data-incomplete"), "false")
    assert.deepEqual(errors, [])
  })
}

test("Pages: a media 404 drops previously admitted pages, files and revision", async t => {
  const {page, errors} = await openCodevalancheChromiumBundle(t, await fixture("gone"))
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  await page.getByText("A-site-0-1.pdf", {exact:true}).waitFor()
  await page.evaluate(() => Reflect.set(window, "phase", 2))
  await page.getByRole("button", {name:"Retry"}).click()
  await page.locator("output div").first().waitFor({state:"detached"})
  assert.deepEqual(await page.locator("output div").allTextContents(), [])
  assert.equal(await page.locator("output").getAttribute("data-incomplete"), "false")
  await page.evaluate(() => Reflect.set(window, "phase", 3))
  await page.getByRole("button", {name:"Retry"}).click()
  await page.getByText("A-site-0-3.pdf", {exact:true}).waitFor()
  const media = await page.evaluate(() => (Reflect.get(window, "log") as {kind:string, previous:string|null}[])
    .filter(row => row.kind === "media").map(row => row.previous))
  assert.deepEqual(media, [null, "A-site-0", null])
  assert.deepEqual(await page.locator("output div").allTextContents(), ["A site-0 page 3", "A-site-0-3.pdf"])
  assert.deepEqual(errors, [])
})

test("Pages refresh: named events coalesce, preserve unrelated failures and do not republish identical pages", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture("scoped"), {fakeClock:true})
  const notify = async (phase: number, ids: (string | null)[], running = false) => {
    await page.evaluate(({phase, ids, running}) => {
      Reflect.set(window, "phase", phase)
      for (const id of ids) Reflect.get(window, "filesChanged")(id)
      if (running) Reflect.get(window, "running")()
    }, {phase, ids, running})
    await page.clock.fastForward(10_001)
  }
  const requests = (phase: number) => page.evaluate(phase =>
    (Reflect.get(window, "log") as {id:string,kind:string,phase:number}[])
      .filter(row => row.phase === phase).map(row => row.kind + "/" + row.id), phase)
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  await page.locator('output[data-incomplete="true"]').waitFor()
  const published = await page.evaluate(() => Reflect.get(window, "publications"))
  await notify(2, ["site-22", "site-22", "site-42", "other"])
  await page.waitForFunction(() => Reflect.get(window, "log").some((r: {phase:number,kind:string,id:string}) =>
    r.phase === 2 && r.kind === "media" && r.id === "site-42"))
  assert.deepEqual((await requests(2)).sort(), ["media/site-22", "media/site-42", "only/site-22", "only/site-42"])
  assert.equal(await page.locator("output").getAttribute("data-unread"), "site-1")
  assert.equal(await page.evaluate(() => Reflect.get(window, "publications")), published)
  // Either an unattributed file event or a running notification widens the pending batch.
  await notify(3, ["site-22", null])
  await page.locator('output[data-incomplete="false"]').waitFor()
  const global = await requests(3)
  assert.equal(global.length, 340)
  assert.equal(new Set(global).size, 340)
  await notify(4, ["site-42"], true)
  await page.waitForFunction(() => Reflect.get(window, "log").filter((r: {phase:number}) => r.phase === 4).length === 340)
  assert.deepEqual((await requests(4)).sort(), global.sort())
  assert.deepEqual(errors, [])
})

test("Pages refresh: repeated identical pages allow a slow file list to finish and revalidate", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture("slow"))
  await page.waitForFunction(() => Reflect.get(window,"log").some((r: {kind:string}) => r.kind === "media"))
  for (const phase of [2,3]) {
    await page.evaluate(n => Reflect.set(window,"phase",n),phase)
    await page.getByRole("button",{name:"Retry"}).click()
    await page.waitForFunction(n => Reflect.get(window,"log").some((r: {phase:number}) => r.phase === n),phase)
  }
  await page.evaluate(() => Reflect.get(window,"releaseFiles")())
  await page.locator('output[data-loading="false"]').waitFor()
  const media = await page.evaluate(() => (Reflect.get(window,"log") as {phase:number,kind:string,previous:string|null}[])
    .filter(row => row.kind === "media").map(row => [row.phase,row.previous]))
  assert.deepEqual(media, [[1,null],[3,"A-site-0"]])
  assert.deepEqual(await page.locator("output div").allTextContents(), ["A site-0 page 1", "A-site-0-1.pdf"])
  assert.deepEqual(errors, [])
})

test("Pages refresh: only explicit 409 and 423 folder refusals discard pages, files and revision", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture("folders"))
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  await page.getByText("A-site-0-1.pdf", {exact:true}).waitFor()
  const retry = async (phase: number, incomplete: boolean) => {
    await page.evaluate(n => Reflect.set(window, "phase", n), phase)
    await page.getByRole("button", {name:"Retry"}).click()
    await page.locator('output[data-incomplete="' + incomplete + '"]').waitFor({state:"attached"})
  }
  // Damaged pages: the last good ones stay and nothing is said.
  await retry(2,false)
  await page.waitForFunction(() => Reflect.get(window,"log").some((r: {phase:number,kind:string}) => r.phase === 2 && r.kind === "media"))
  assert.deepEqual(await page.locator("output div").allTextContents(), ["A site-0 page 1", "A-site-0-1.pdf"])
  await retry(3,false)
  await page.getByText("A site-0 page 3", {exact:true}).waitFor()
  await page.waitForFunction(() => Reflect.get(window,"log").some((r: {phase:number,kind:string}) => r.phase === 3 && r.kind === "media"))
  for (const phase of [4,6,8]) {
    // Only a folder something keeps closed (6) is worth a word: a moved or replaced one is not Pages' to repair.
    await retry(phase,phase === 6)
    await page.locator("output div").first().waitFor({state:"detached"})
    assert.deepEqual(await page.locator("output div").allTextContents(), [])
    await retry(phase+1,false)
    await page.getByText("A-site-0-" + (phase+1) + ".pdf", {exact:true}).waitFor()
  }
  const media = await page.evaluate(() => (Reflect.get(window,"log") as {phase:number,kind:string,previous:string|null}[])
    .filter(row => row.kind === "media").map(row => [row.phase,row.previous]))
  assert.deepEqual(media, [[1,null],[2,"A-site-0"],[3,"A-site-0"],[5,null],[6,"A-site-0"],[7,null],[9,null]])
  assert.deepEqual(errors, [])
})

test("Pages: coming back shows the last lists at once, then reads them again", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture("scoped"))
  await page.evaluate(() => Reflect.get(window, "releaseFiles")())
  await page.locator('output[data-loading="false"]').waitFor({ state: "attached" })
  const before = await page.locator("output div").allTextContents()
  assert.ok(before.length > 170)
  const back = await page.evaluate(async () => {
    Reflect.get(window, "leave")()
    while (document.querySelector("output")) await new Promise(requestAnimationFrame)
    const requests = Reflect.get(window, "log").length
    // Hold every answer, so only what the window kept can be on screen.
    const fetch = window.fetch
    let open = () => {}
    const held = new Promise<void>(resolve => { open = resolve })
    window.fetch = async (...args) => { await held; return fetch(...args) }
    Reflect.get(window, "show")("A", 170)
    while (!document.querySelector("output")) await new Promise(requestAnimationFrame)
    const shown = [...document.querySelectorAll("output div")].map(row => row.textContent)
    open()
    return { shown, requests }
  })
  assert.deepEqual(back.shown, before)
  await page.waitForFunction(n => Reflect.get(window, "log").length >= n + 170, back.requests)
  await page.locator('output[data-loading="false"]').waitFor({ state: "attached" })
  assert.deepEqual(errors, [])
})
