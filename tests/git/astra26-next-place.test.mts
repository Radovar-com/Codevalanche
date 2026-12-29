import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { changesAnswer } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Changes keeps a reading position across projects only for an identical file, copy and patch", async t => {
  const script=await bundleGitPanel(`
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitChangesPanel as Panel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
    function App() {
      const [id,choose] = useState("Atlas")
      return <main className="flex h-screen flex-col overflow-hidden">
        <nav className="flex gap-4 p-3">{["Atlas","Beacon","Cedar"].map(name=>
          <button key={name} aria-pressed={name===id} className="aria-pressed:underline" onClick={()=>choose(name)}>{name}</button>)}</nav>
        <Panel workspaceId={id} conversationId="chat" showPullRequests={false}/>
      </main>
    }
    createRoot(document.getElementById("root")).render(<App/>)
  `)
  const browser=await launchGitPanelBrowser(t)
  let accent="navy", root="/work"
  const {page,calls,errors}=await mountGitPanel(browser,script,request=>{
    const reply=changesAnswer(request)
    if(request.query.view==="changes")return JSON.parse(JSON.stringify(reply).replace("/demo",root))
    if(request.query.view!=="diff")return reply
    const patch=["--- a/one.txt","+++ b/one.txt","@@ -8,3 +8,3 @@"," header","-grey","+red"," end",
      "@@ -512,3 +512,83 @@"," palette","-grey","+"+accent,...Array.from({length:80},(_,i)=>"+shade "+i)," end"].join("\n")
    const hunks=[{index:0,header:"@@ -8,3 +8,3 @@",added:1,deleted:1},{index:1,header:"@@ -512,3 +512,83 @@",added:81,deleted:1}]
    return JSON.parse(JSON.stringify(reply,(key,value)=>key==="patch"?patch:key==="hunks"?hunks:value))
  })
  await page.setViewportSize({width:960,height:680})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  const view=page.getByTestId("git-changes-diff")
  const enter=async (name:string)=>{
    if(name)await page.getByRole("button",{name,exact:true}).click()
    await page.getByTestId("git-change-open-unstaged:one.txt").click()
    await view.waitFor()
    await view.evaluate(el=>el.scrollIntoView({block:"center"}))
    await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
    return view.evaluate(el=>el.scrollTop)
  }
  const shot=async (i:number)=>{if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-place-"+i+".png"})}
  const move=async (top:number)=>{
    await view.evaluate((el,y)=>{el.scrollTop=y},top)
    await page.waitForFunction(y=>document.querySelector('[data-testid="git-changes-diff"]')?.scrollTop===y,top)
    await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
  }
  assert.equal(await enter(""),0)
  await move(140)
  await shot(1)
  const beacon=await enter("Beacon")
  await move(540)
  await shot(2)
  const cedar=await enter("Cedar")
  await shot(3)
  const atlas=await enter("Atlas")
  await shot(4)
  const back=await enter("Beacon")
  await shot(5)
  accent="green"
  const revision=await enter("Atlas")
  await shot(6)
  await move(280)
  await enter("Beacon")
  root="/copy"
  const copy=await enter("Atlas")
  await shot(7)
  assert.deepEqual(errors,[])
  assert.ok(calls.every(c=>c.method==="GET"))
  assert.deepEqual({beacon,cedar,atlas,back,revision,copy},{beacon:0,cedar:0,atlas:140,back:540,revision:0,copy:0})
})
