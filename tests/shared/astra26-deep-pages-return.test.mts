import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Pages: recover focus when the chosen project loses its last page and respect a newer search on its return", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioPageThumbnail": "exports.PageThumbnail=()=>null;exports.FrameImage=()=>null",
      "app/studio/_components/CodevalancheStudioPublishedBoardCard": "exports.BoardThumbnail=()=>null",
    },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioPagesBoard} from "@/app/studio/_components/CodevalancheStudioPagesBoard"
      const projects = ["Atlas","Brook","Cedar"].map(name=>({id:name.toLowerCase(),name}))
      let phase=0
      window.opened=[]
      window.reads=[]
      window.unexpected=[]
      window.fetch=async (url,options)=>{
        const path=String(url?.url ?? url)
        const id=path.split("/workspaces/")[1]?.split("/")[0]
        if ((options?.method ?? "GET")==="GET") {
          if(path.endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
          if(projects.some(project=>project.id===id) && path.endsWith("recordedMedia=1")) return Response.json({ok:true,workspaceId:id,documents:[]})
          if(projects.some(project=>project.id===id) && path.endsWith("includePages=only")){
            window.reads.push(phase+":"+id)
            const page=(pageId,title)=>({pageId,title,kind:"html",supported:true,latestVersion:1,
              createdAt:id==="atlas"?"2026-12-22T10:00:00Z":"2026-12-20T10:00:00Z",createdBy:{agent:"codex",conversationId:null}})
            const pages=id==="cedar" || (phase===1 && id==="atlas") ? [] : [page("p1","Release plan")]
            return Response.json({ok:true,workspaceId:id,pages,boards:[],documents:[]})
          }
        }
        window.unexpected.push(path)
        throw Error("Unexpected request")
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      const root=createRoot(document.getElementById("root"))
      // A third, empty project joins then leaves. This re-reads both original projects
      // through the real hook without remounting the board or resetting its filter.
      window.change=next=>{phase=next;show()}
      function show(){root.render(<CodevalancheStudioPagesBoard projects={phase===1?projects:projects.slice(0,2)} onOpen={item=>{
        window.opened.push(item.key)
        root.render(<button data-testid="back" onClick={show}>Back</button>)
      }}/>)}
      show()
      window.__ready = true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-pages-return-"+n+".png",animations:"disabled"})
  }
  const search=page.getByTestId("board-search")
  const cards=page.getByTestId("board-page")
  const atlas=cards.filter({hasText:"Atlas"})
  const brook=cards.filter({hasText:"Brook"})
  const project=page.getByTestId("board-project")
  const pick=async(name:RegExp)=>{ await project.press("Enter"); await page.getByRole("option",{name}).press("Enter"); await page.getByRole("listbox").waitFor({state:"detached"}) }
  const chosen=async(name:RegExp)=>String(name.test(await project.innerText()))
  const change=(n:number)=>page.evaluate(n=>Reflect.get(window,"change")(n),n)
  const opened=()=>page.evaluate(()=>Reflect.get(window,"opened"))
  await project.waitFor()
  await search.fill("Release")
  await pick(/^Atlas/)
  await brook.waitFor({state:"detached"})
  await atlas.focus()
  await shot(1)
  assert.equal(await chosen(/^Atlas/),"true")
  assert.equal(await atlas.evaluate(el=>document.activeElement===el),true)

  await change(1)
  await atlas.waitFor({state:"detached"})
  await shot(2)
  const focused=await search.evaluate(el=>document.activeElement===el)
  const wrongTarget=await brook.evaluateAll(nodes=>nodes.some(node=>node.contains(document.activeElement)))
  const original=await search.inputValue()
  await page.keyboard.press("Control+a")
  await page.keyboard.type("Release Brook")
  await shot(3)
  const typed=await search.inputValue()
  // Keep the remaining checks independent of a lost focus on the broken version.
  if(typed!=="Release Brook") await search.fill("Release Brook")
  const narrowed=await brook.count()

  await change(2)
  await project.waitFor()
  await shot(4)
  const returned={all:await chosen(/^All projects/),query:await search.inputValue(),
    brook:await brook.count(),atlas:await atlas.count(),opened:await opened()}
  // An explicit choice still survives opening a page and coming back.
  await pick(/^All projects/)
  await search.fill("Release")
  await brook.waitFor()
  await pick(/^Atlas/)
  await brook.waitFor({state:"detached"})
  await atlas.press("Enter")
  await page.getByTestId("back").press("Enter")
  await project.waitFor()
  await page.waitForFunction(()=>Reflect.get(window,"reads").length>=9)
  await shot(5)
  const back={atlas:await chosen(/^Atlas/),query:await search.inputValue(),
    cards:await cards.count(),opened:await opened()}
  const reads=await page.evaluate(()=>Reflect.get(window,"reads"))
  t.diagnostic(JSON.stringify({focused,wrongTarget,original,typed,narrowed,returned,back,reads}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual(reads,["0:atlas","0:brook","1:atlas","1:brook","1:cedar","2:atlas","2:brook","2:atlas","2:brook"])
  assert.deepEqual(back,{atlas:"true",query:"Release",cards:1,opened:["atlas:page:p1"]})
  assert.deepEqual({focused,wrongTarget,original,typed,narrowed,returned},{
    focused:true,wrongTarget:false,original:"Release",typed:"Release Brook",narrowed:1,
    returned:{all:"true",query:"Release Brook",brook:1,atlas:0,opened:[]},
  })
})
