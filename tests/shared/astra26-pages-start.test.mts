import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Pages names the Tasks destination only after a successful empty read", async t => {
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
      import {CodevalancheStudioPagesBoardView} from "@/app/studio/_components/CodevalancheStudioPagesBoard"
      import {translateCodevalancheStudio as t} from "@/lib/localization/codevalancheStudioLocalization"
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      window.fetch=async (url,options)=>{
        if ((options?.method ?? "GET")!=="GET" || !String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) throw Error("Unexpected request")
        return Response.json({settings:{uiLocale:"en"},writable:false})
      }
      const root=createRoot(document.getElementById("root"))
      window.destination=t("studio.boards.conversations")
      function show(incomplete) {
        root.render(<CodevalancheStudioPagesBoardView items={[]} loading={false} unreadProjects={incomplete ? ["Atlas"] : []}
          retry={()=>show(false)} renderThumbnail={()=>null} renderIcon={()=>null} onOpen={()=>{}}/>)
      }
      show(true)
      window.__ready = true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"dark",language:"en",
  })
  const warning=page.getByTestId("board-pages-incomplete")
  await warning.waitFor()
  const empty=page.getByTestId("board-pages-first")
  assert.equal(await empty.count(),0)
  await warning.getByRole("button").press("Enter")
  await empty.waitFor()
  assert.equal(await warning.count(),0)
  for(const [index,width] of [960,360].entries()){
    await page.setViewportSize({width,height:680})
    await empty.evaluate(async el=>{
      await document.fonts.ready
      await Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished))
    })
    assert.equal(await empty.locator("p").last().evaluate(n=>n.checkVisibility({opacityProperty:true})),true)
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/pages-start-"+(index+1)+".png"})
    assert.ok(await empty.evaluate(e=>e.scrollWidth<=e.clientWidth+1))
  }
  assert.deepEqual(errors,[])
  const destination:string=await page.evaluate(()=>Reflect.get(window,"destination"))
  const text=await empty.innerText()
  assert.equal(destination,"Tasks")
  assert.match(text,/ask.*page/i)
  assert.ok(text.includes(destination),text)
  assert.doesNotMatch(text,/it appears here/i)
})
