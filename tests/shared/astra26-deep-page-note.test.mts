import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type PagesFixture = { reads:string[], unexpected:string[], opened:string[], recover():void }

test("Pages: keep the partial-read notice close to Retry and the keyboard on the board after recovery", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "app/studio/_components/CodevalancheStudioProjectTabBar":"exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker":"exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioPublishedBoardCard":"exports.BoardThumbnail=()=>null",
      "app/studio/_components/usePageCommentImages":"exports.capturePageBitmap=async()=>null",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioPagesBoard} from "@/app/studio/_components/CodevalancheStudioPagesBoard"
      const projects=[{id:"north",name:"Atlas North"},{id:"south",name:"Atlas South"}]
      const sheet={pageId:"release",title:"Release plan",kind:"html",supported:true,latestVersion:1,
        createdAt:"2026-12-26T10:00:00Z",createdBy:{agent:"codex",conversationId:null}}
      window.reads=[]
      window.opened=[]
      window.unexpected=[]
      const gate=new Promise(resolve=>{window.recover=resolve})
      window.fetch=async (url,options)=>{
        const path=String(url?.url ?? url)
        const id=path.split("/workspaces/")[1]?.split("/")[0]
        if ((options?.method ?? "GET")==="GET") {
          if(path.endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
          if(projects.some(project=>project.id===id) && path.endsWith("recordedMedia=1")) return Response.json({ok:true,workspaceId:id,documents:[]})
          if(projects.some(project=>project.id===id) && path.endsWith("includePages=only")) {
            const seen=window.reads.includes(id)
            window.reads.push(id)
            if(id==="south" && !seen) return Response.json({ok:false,code:"unavailable"},{status:503})
            if(id==="south") await gate
            return Response.json({ok:true,workspaceId:id,pages:[id==="north"?sheet:{...sheet,title:"Release notes"}],boards:[],documents:[]})
          }
        }
        window.unexpected.push(path)
        throw Error("Unexpected request")
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<CodevalancheStudioPagesBoard projects={projects} onOpen={item=>window.opened.push(item.key)}/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:1848,height:920},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-page-note-"+n+".png",animations:"disabled"})
  }
  const note=page.getByTestId("board-pages-incomplete")
  const retry=note.getByRole("button",{name:"Retry",exact:true})
  const search=page.getByTestId("board-search")
  const cards=page.getByTestId("board-page")
  const measure=()=>note.evaluate(node=>{
    const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT)
    let text=walker.nextNode()
    while(text && !text.textContent?.includes("Couldn't read")) text=walker.nextNode()
    if(!text) throw Error("Missing partial-read explanation")
    const range=document.createRange()
    range.selectNodeContents(text)
    const message=range.getBoundingClientRect()
    const button=node.querySelector("button")!.getBoundingClientRect()
    return {width:node.clientWidth,gap:Math.round(button.left-message.right),
      fits:node.scrollWidth<=node.clientWidth && button.right<=innerWidth && message.left>=0 && message.right<=innerWidth}
  })
  await retry.waitFor()
  await cards.waitFor()
  await shot(1)
  const wide=await measure()
  await page.setViewportSize({width:390,height:780})
  await page.emulateMedia({colorScheme:"dark"})
  await page.waitForFunction(()=>document.documentElement.dataset.themeVariant==="dark")
  await search.fill("Release")
  await page.keyboard.press("Tab")
  assert.equal(await page.getByTestId("board-filter-all").evaluate(node=>node===document.activeElement),true)
  await page.keyboard.press("Tab")
  assert.equal(await retry.evaluate(node=>node===document.activeElement),true)
  await shot(2)
  const narrow=await measure()
  await page.keyboard.press("Enter")
  await page.waitForFunction(()=>(window as unknown as PagesFixture).reads.filter(id=>id==="south").length===2)
  assert.equal(await cards.count(),1)
  await shot(3)
  await page.evaluate(()=>(window as unknown as PagesFixture).recover())
  await note.waitFor({state:"detached"})
  await cards.nth(1).waitFor()
  await shot(4)
  const focus=await page.evaluate(()=>document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName)
  assert.equal(await search.inputValue(),"Release")
  await cards.filter({hasText:"Release notes"}).press("Enter")
  const result=await page.evaluate(()=>{
    const {opened,unexpected,reads}=window as unknown as PagesFixture
    return {opened,unexpected,reads:reads.slice().sort()}
  })
  t.diagnostic(JSON.stringify({wide,narrow,focus}))
  assert.deepEqual(result,{opened:["south:page:release"],unexpected:[],reads:["north","north","south","south"]})
  assert.deepEqual(errors,[])
  assert.deepEqual({near:wide.gap>=0 && wide.gap<=48,wideFits:wide.fits,narrowFits:narrow.fits,focus},
    {near:true,wideFits:true,narrowFits:true,focus:"board-search"})
})
