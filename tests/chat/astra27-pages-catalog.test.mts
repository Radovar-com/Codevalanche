import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import { chromium } from "@playwright/test"
import { readTexts } from "../../scripts/texts/store.mjs"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("Pages filters recorded media by name and type, with hover and keyboard access to the verified source", async t => {
  const language = getEnvironment().ASTRA_PAGES_LANG === "ar" ? "ar" : "en"
  const folder = getEnvironment().ASTRA_PAGES_SHOTS
  const en = readTexts("en")
  const texts = {
    "studio.boards.fileType":"File type","studio.boards.pdfs":"PDFs","studio.boards.pdf":"PDF",
    "studio.boards.fromChat":"From {conversation}","studio.boards.fromProject":"Project {project}",
    "studio.boards.byAgent":"Made by {agent}","studio.boards.deletedChat":"This conversation was deleted.",
    ...en,
    ...(!en["studio.boards.fileType"] ? {"studio.boards.pagesSubtitle":"Pages, boards, images and PDFs your agents made across projects."} : {}),
    ...(language === "ar" ? readTexts(language) : {}),
  }
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const preview = await browser.newPage({viewport:{width:1180,height:760}})
  const images:string[] = []
  await preview.route("**/artifact-versions?*",route=>{
    images.push(route.request().url())
    return route.fulfill({contentType:"image/svg+xml",body:`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
      <path fill="#d2e7fb" d="M0 0h640v360H0z"/><circle cx="428" cy="114" r="52" fill="#eaa95b"/>
      <path fill="#679696" d="M0 285L210 79L475 360H0z"/><path fill="#39756a" d="M150 360L481 133L640 212V360z"/>
      <path d="M0 360L210 231L341 264L490 206" stroke="#fff9ee" fill="none" stroke-width="8" stroke-dasharray="14 6"/>
    </svg>`})
  })
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(texts,language),
      "app/studio/_components/CodevalancheStudioProjectTabBar":"exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker":"exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon":"exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioPublishedBoardCard":"exports.BoardThumbnail=()=>null",
      "app/studio/_components/usePageCommentImages":`
        exports.capturePageBitmap = async () => {
          const canvas = document.createElement('canvas')
          canvas.width = 640; canvas.height = 360
          const ctx = canvas.getContext("2d")
          ctx.fillStyle="#113b37";ctx.fillRect(0,0,640,360)
          ctx.fillStyle="#effbdc";ctx.font="bold 60px sans-serif";ctx.fillText("Trail report",36,90)
          ctx.fillStyle="#a5dabb";ctx.font="26px sans-serif";ctx.fillText("NORTH RIDGE     /     12.6 KM",36,139)
          const profile=[6,10,9,13,16,19,17,14,12,10,11,8,7,9,12,14,13,12,10,7,5,4]
          profile.forEach((value,i)=>ctx.fillRect(38+i*26,320-value*7,20,value*7))
          return createImageBitmap(canvas)
        }
      `,
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioPagesBoard} from "@/app/studio/_components/CodevalancheStudioPagesBoard"
      const projects=[{id:"north",name:"North Ridge"},{id:"south",name:"South Valley"}]
      const doc=(path,conversationId)=>({path,conversationId,createdAt:"2026-12-20T14:12:00Z",size:21,missing:false,modifiedAt:null,agent:"Atlas"})
      const north={workspaceId:"north",ok:true,boards:[],pages:[{pageId:"trail",title:"Trail report",latestVersion:1,
        createdBy:{agent:"Atlas",conversationId:"plan"},createdAt:"2026-12-21T11:25:00Z"}],
        documents:[{...doc("Trail map.png","photo"),fromAgentCopy:true},doc("notes.txt","other")]}
      const south={workspaceId:"south",ok:true,boards:[],pages:[],documents:[doc("Trail guide.pdf","gone"),doc("Permit.pdf","archive")]}
      window.opened=[];window.urls=[]
      window.fetch=async (url,options)=>{
        const href=String(url?.url??url)
        window.urls.push(href)
        if(href.includes("/conversations?")) return Response.json({ok:true,conversations:[{id:"archive",workspaceId:"south",title:"Park access",archived:true}]})
        const ws=href.split("/workspaces/")[1]?.split("/")[0]
        if(ws==="north"||ws==="south") return Response.json(ws==="north"?north:south)
        throw Error("Unexpected request")
      }
      const known=id=>id==="north"?[{id:"plan",title:"Winter trail overview"},{id:"photo",title:"Route markers"}]:null
      const slot=document.createElement("div");slot.id="codevalanche-studio-board-slot";document.body.appendChild(slot)
      createRoot(document.getElementById("root")).render(
        <CodevalancheStudioPagesBoard projects={projects} conversationsForWorkspace={known}
          onOpenConversation={(ws,id)=>window.opened.push([ws,id])}
          onOpen={item=>window.opened.push([item.workspaceId,item.file?.path])}/>)
      window.__ready=true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{page:preview,language,theme:"light",direction:language==="ar"?"rtl":"ltr", initialCss:await motionRegressionCss()})
  page.setDefaultTimeout(2800)
  const source = page.getByTestId("page-source")
  const cards = page.getByTestId("board-page")
  const search = page.getByTestId("board-search")
  const shot = async (label:string) => {
    if (!folder) return
    for (const width of [1180,390]) for (const theme of ["light","dark"]) {
      await page.setViewportSize({width,height:760})
      await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),theme==="dark")
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true)
      if (label === "source") {
        const rect=await source.boundingBox()
        assert.ok(rect && rect.x>=0 && rect.x+rect.width<=width+1 && rect.y>=0 && rect.y+rect.height<=760)
      }
      await page.screenshot({path:path.join(folder,[language,label,width,theme].join("-")+".png"),animations:"disabled"})
    }
    await page.setViewportSize({width:1180,height:760})
  }
  await search.waitFor()
  await search.fill("trail")
  await cards.first().waitFor()
  await shot("search")
  assert.equal(await cards.count(),3)
  await page.getByTestId("board-filter-page").click()
  assert.equal(await cards.count(),1)
  await cards.focus()
  await source.getByText(/Winter trail overview/).waitFor()
  await page.getByTestId("board-filter-pdf").click()
  assert.equal(await cards.count(),1)
  assert.match(await cards.getAttribute("aria-label") ?? "",/Trail guide\.pdf/)
  await cards.focus()
  await source.getByText(texts["studio.boards.deletedChat"]).waitFor().catch(async error=>{
    t.diagnostic(JSON.stringify({errors,urls:await page.evaluate(()=>Reflect.get(window,"urls")),body:await page.locator("body").innerText()}))
    throw error
  })
  assert.equal(await source.getByRole("button").count(),0)
  await search.fill("")
  await cards.filter({hasText:"Permit.pdf"}).focus()
  await source.getByText(/Park access/).waitFor()
  assert.equal(await source.getByRole("button").count(),1,"an archived conversation is readable")
  await source.getByRole("button").click()
  await search.fill("Trail")
  await page.getByTestId("board-filter-image").click()
  assert.equal(await cards.count(),1)
  await cards.hover()
  await source.getByText(/Route markers/).waitFor()
  assert.equal(await source.count(),1)
  const open = source.getByRole("button")
  await open.hover()
  assert.match(await source.innerText(),/Atlas/)
  await open.click()
  await page.getByTestId("board-filter-all").click()
  const first = cards.filter({hasText:"Trail report"})
  await first.focus()
  await source.getByText(/Winter trail overview/).waitFor()
  if (language === "ar") {
    assert.equal(await source.evaluate(node=>getComputedStyle(node).direction),"rtl")
    assert.equal(await source.locator("bdi").first().evaluate(node=>getComputedStyle(node).direction),"ltr")
  }
  await shot("source")
  await first.press("Tab")
  assert.equal(await open.evaluate(el=>document.activeElement===el),true)
  await open.press("Escape")
  assert.equal(await first.evaluate(el=>document.activeElement===el),true)
  await source.waitFor({state:"detached"})
  await cards.filter({hasText:"Trail map.png"}).press("Enter")
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opened")),[["south","archive"],["north","photo"],["north","Trail map.png"]])
  assert.ok(images.some(url=>url.includes("artifactFromCopy=1") && url.includes("artifactConversationId=photo")))
  assert.deepEqual(errors,[])
})
