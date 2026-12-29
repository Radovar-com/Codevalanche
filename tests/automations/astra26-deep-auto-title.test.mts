import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Automation rows keep the release name readable and No automatic retries together at 360, 420 and 600 pixels", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "@/app/studio/_components/codevalancheStudioAutomationList"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const item = (id, name) => ({
        automation: { id, name, modelId: "auto", trigger: { type:"manual" }, enabled:true, retryPolicy:{ strategy:"none", maxAttempts:1 }, revision:1 },
        running:false, lastRun:id === "east" ? { runId:"review", automationId:id, startedAt:"2026-12-01T10:00:00Z", outcome:"waiting_review", triggerFired:"manual" } : null,
      })
      const items = ["west", "east"].map(id => item(id, "Review_Staged_Changes_International_Release_" + id.toUpperCase()))
      items.push(item("daily", "Morning review"))
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.invoked = []
      function Fixture(){
        const [expanded, setExpanded] = React.useState(null)
        return <TooltipProvider><main style={{width:"100%", margin:"12px auto"}}>
          <CodevalancheStudioAutomationList items={items} models={[]} nowMs={Date.now()} expandedRunsFor={expanded}
            expandedRuns={[]} onToggleRuns={id => setExpanded(id === expanded ? null : id)}
            pendingRunId={null} pendingCancelId={null} pendingRetryRunId={null} onRunNow={item => window.invoked.push(item.automation.id)} />
        </main></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:420,height:800}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  await page.getByTestId("automation-status-daily").waitFor()
  const results=[]
  // 420 is the actual card width in the original capture. The other widths flank it.
  for (const [i,width] of [420,360,600].entries()) {
    await page.setViewportSize({width,height:800})
    const geometry=await page.locator("main").evaluate(async root=>{
      await document.fonts.ready
      const paragraphs=[...root.querySelectorAll("p")]
      const titles=paragraphs.filter(el=>/Review_Staged|Morning review/.test(el.textContent??""))
      const policies=paragraphs.filter(el=>/No\s+automatic\s+retries/.test(el.textContent??""))
      // A token that fits should not break in its middle. Read the actual
      // glyphs so inline wrappers and non-breaking spaces are harmless.
      function measure(el:HTMLElement, policy:boolean) {
        const text=el.textContent??""
        const box=el.getBoundingClientRect()
        const range=document.createRange()
        const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
        const glyphs:DOMRect[]=[]
        for(let node=walker.nextNode();node;node=walker.nextNode()){
          for(let offset=0;offset<(node.textContent??"").length;offset++){
            range.setStart(node,offset)
            range.setEnd(node,offset+1)
            glyphs.push(range.getBoundingClientRect())
          }
        }
        const broken:string[]=[]
        const clipped:string[]=[]
        for(const match of text.matchAll(policy?/No\s+automatic\s+retries/g:/[A-Za-z]+/g)){
          const letters=glyphs.slice(match.index,match.index+match[0].length).filter((_,j)=>!/\s/.test(match[0][j]))
          if(letters.some(r=>Math.abs(r.top-letters[0].top)>1))broken.push(match[0])
          if(letters.some(r=>r.width===0||r.left<box.left-1||r.right>box.right+1||r.top<box.top-1||r.bottom>box.bottom+1))clipped.push(match[0])
        }
        return {text,broken,clipped,width:Math.round(box.width)}
      }
      return {titles:titles.map(el=>measure(el,false)),policies:policies.map(el=>measure(el,true)),
        intact:titles.every(el=>el.firstChild?.nodeType===Node.TEXT_NODE && el.firstChild.textContent===el.textContent),
        overflow:document.documentElement.scrollWidth>innerWidth+1}
    })
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-auto-title-"+(i+1)+".png",animations:"disabled"})
    results.push({width,...geometry})
  }
  t.diagnostic(JSON.stringify(results))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"invoked")),[])
  assert.equal(await page.getByTestId("automation-status-east").innerText(),"Waiting for review")
  for(const sample of results){
    assert.deepEqual(sample.titles.map(row=>row.text),[
      "Review_Staged_Changes_International_Release_WEST",
      "Review_Staged_Changes_International_Release_EAST",
      "Morning review",
    ])
    assert.equal(sample.policies.length,3)
    assert.equal(sample.intact,true)
    assert.equal(sample.overflow,false)
  }
  assert.deepEqual(results.flatMap(({width,titles,policies})=>[...titles,...policies]
    .filter(row=>row.broken.length||row.clipped.length).map(row=>({viewportWidth:width,...row}))),[])
})
