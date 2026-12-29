import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Pages: a newly recovered project must not replace the chosen project or open a namesake page", async t => {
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
      const projects = ["Atlas","Brook","Cedar","Dune","East","Fjord","Gulf"].map(name=>({id:name.toLowerCase(),name}))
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
            const newer=id==="gulf"
            const seen=window.reads.includes(id)
            window.reads.push(id)
            if(newer && !seen) return Response.json({ok:false,code:"unavailable"},{status:503})
            const page=(pageId,title)=>({pageId,title,kind:"html",supported:true,latestVersion:1,
              createdAt:newer?"2026-12-22T10:00:00Z":"2026-12-20T10:00:00Z",createdBy:{agent:"codex",conversationId:null}})
            const pages=[page("p1","Release plan")]
            if(newer) pages.push(page("p2","Notes"))
            return Response.json({ok:true,workspaceId:id,pages,boards:[],documents:[]})
          }
        }
        window.unexpected.push(path)
        throw Error("Unexpected request")
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      const root=createRoot(document.getElementById("root"))
      function show(){root.render(<CodevalancheStudioPagesBoard projects={projects} onOpen={item=>{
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
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-pages-"+n+".png",animations:"disabled"})
  }
  const warning=page.getByTestId("board-pages-incomplete")
  const search=page.getByTestId("board-search")
  const cards=page.getByTestId("board-page")
  const project=page.getByTestId("board-project")
  const pick=async(name:RegExp)=>{ await project.click(); await page.getByRole("option",{name}).click(); await page.getByRole("listbox").waitFor({state:"detached"}) }
  const selected=async()=>({
    fjord:/^Fjord/.test(await project.innerText()),
    visible:await cards.count(), query:await search.inputValue(),
  })
  await warning.waitFor()
  await pick(/^Fjord/)
  await search.fill("Release")
  const expected={fjord:true,visible:1,query:"Release"}
  assert.deepEqual(await selected(),expected)
  await shot(1)
  await warning.getByRole("button",{name:"Retry"}).press("Enter")
  await warning.waitFor({state:"detached"})
  await shot(2)
  const recovered=await selected()
  await project.click()
  const chips=await page.getByRole("option").count()
  await page.keyboard.press("Escape"); await page.getByRole("listbox").waitFor({state:"detached"})
  await cards.first().press("Enter")
  await page.getByTestId("back").press("Enter")
  await search.waitFor()
  await page.waitForFunction(()=>Reflect.get(window,"reads").length>=21)
  await shot(3)
  const returned=await selected()
  const opened=await page.evaluate(()=>Reflect.get(window,"opened"))
  await pick(/^All projects/)
  assert.equal(await cards.count(),7)
  await shot(4)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual(errors,[])
  assert.deepEqual({recovered,returned,opened,chips},{recovered:expected,returned:expected,opened:["fjord:page:p1"],chips:7})
})
