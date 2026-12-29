import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the empty automation board offers ideas, and the form explains local execution once", async t => {
  const script = await buildCodevalancheChromiumBundle({entry:`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
    import { TooltipProvider } from "@/components/ui/tooltip"
    const workspaces=[{id:"sample",name:"Atlas",slug:"atlas",rootDir:"/atlas"}]
    window.fetch=async (url,init)=>{
      if ((init?.method ?? "GET")!=="GET") throw Error("Unexpected write")
      return Response.json({ok:true,items:[],models:[]})
    }
    document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
    createRoot(document.getElementById("root")).render(<TooltipProvider>
      <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId="sample" onClose={()=>{}}/>
    </TooltipProvider>)
    window.__ready=true
  `})
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"dark",language:"en",origin:"https://local-automation.test",
  })
  const create = page.getByRole("button",{name:"New automation",exact:true})
  await create.waitFor()
  assert.equal(await page.getByTestId("automation-idea").count(),5)
  assert.ok(!/this computer/i.test(await page.locator("body").innerText()),"the list has no information box")
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/local-copy-0.png",animations:"disabled"})
  await page.getByRole("button",{name:"Daily code review",exact:true}).click()
  assert.equal(await page.getByRole("textbox",{name:"Name"}).inputValue(),"Daily code review")
  const text = await page.locator("body").innerText()
  assert.match(text,/Codevalanche is open and this computer is awake/)
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/local-copy-1.png",animations:"disabled"})
  assert.deepEqual(errors,[])
  assert.equal(text.match(/this computer/gi)?.length,1)
  assert.ok(!text.includes("Everything runs"))
})
