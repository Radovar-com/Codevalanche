import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildOnboardingCardProps } from "../components/codevalancheOnboardingCardFixture.mts"
import { onboardingBrowserBundle, onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { createEmptyCodevalancheOnboardingEvidence } from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the final card claims readiness only when the task can start", async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const css = await onboardingBrowserCss()
  const states = ["folder","checking","missing","failed","ready"] as const
  const headers: string[] = []
  const labels: string[] = []
  for (const phase of states) {
    const evidence = createEmptyCodevalancheOnboardingEvidence()
    const folder = phase !== "folder"
    const props = buildOnboardingCardProps({
      slideId:"task", selectedWorkspaceId:folder ? "w" : null,
      evidence:{...evidence, project:{...evidence.project, state:"read", workspaceCount:folder ? 1 : 0,
        selectedName:folder ? "Atlas" : null, selectedPath:folder ? "E:/fixture/Atlas" : null},
        firstTask:{...evidence.firstTask, state:"read", runConversationCount:0}},
      firstTaskModelState:phase === "checking" ? "checking" : phase === "missing" ? "missing" : "ready",
    })
    const page = await browser.newPage({viewport:{width:960,height:680}})
    page.setDefaultTimeout(5000)
    await page.setContent('<main id="root" style="height:600px;width:880px;margin:40px auto"></main>')
    await page.addStyleTag({content:css})
    await page.addScriptTag({content:await onboardingBrowserBundle(`
      import { createRoot } from "react-dom/client"
      import { CodevalancheOnboardingSlideCard } from "@/app/studio/_components/onboarding/CodevalancheOnboardingCards"
      const handlers = Object.fromEntries(${JSON.stringify(Object.keys(props).filter(key=>typeof props[key]==="function"))}.map(k=>[k,()=>{}]))
      window.calls = []
      const extra = ${phase === "failed"} ? {firstTaskChoices:[],firstTaskChoicesError:true} : {}
      createRoot(document.getElementById("root")).render(
        <CodevalancheOnboardingSlideCard {...${JSON.stringify(props)}} {...handlers} {...extra}
          onContinue={()=>window.calls.push("finish")} onJump={id=>window.calls.push(id)} onStartFirstTask={()=>window.calls.push("start")} />)
    `)})
    headers.push(await page.locator("h2").innerText())
    const start = page.getByTestId("codevalanche-onboarding-task-start")
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/guide-"+phase+".png",animations:"disabled"})
    if (phase==="folder") await page.getByTestId("codevalanche-onboarding-task-back").press("Enter")
    if (phase==="ready") await start.press("Enter")
    if (phase==="checking") assert.ok(await start.isDisabled())
    if (phase==="failed" || phase==="missing") assert.equal(await start.count(),0)
    assert.deepEqual(await page.evaluate(()=>(window as any).calls),phase==="folder"?["project"]:phase==="ready"?["start"]:[])
    const finish = page.getByRole("button",{name:/Start working|Finish guide/})
    labels.push(await finish.innerText())
    await finish.press("Enter")
    assert.equal(await page.evaluate(()=>(window as any).calls.at(-1)), "finish")
    await page.close()
  }
  assert.deepEqual(headers,states.map(phase=>phase==="ready"?"You're all set":"Set up your first task"))
  assert.ok(labels.every(text=>text.trim().startsWith("Finish guide")))
})
