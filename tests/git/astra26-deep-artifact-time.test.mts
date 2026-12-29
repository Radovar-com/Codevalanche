import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("The artifact time belongs to the same keyboard and pointer target as its file", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsPane} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      import {CodevalancheStudioArtifactsProvider} from "@/app/studio/_components/CodevalancheStudioArtifactsContext"
      const createdAt="2026-12-22T10:00:00Z"
      const documents=["team/report.txt","other/report.txt"].map(path=>({path,conversationId:"main",agent:"codex",
        createdAt,missing:false,modifiedAt:createdAt,size:24}))
      window.writes=[]
      window.fetch=async (url,init)=>{
        if((init?.method??"GET")!=="GET"){window.writes.push(String(url));return new Response("",{status:405})}
        const path=new URL(String(url?.url??url),"http://studio.local").searchParams.get("path")
        if(!path)return Response.json({ok:true,workspaceId:"shop",documents,pages:[],boards:[],canOpenExternally:false})
        return Response.json({ok:true,workspaceId:"shop",document:{path,kind:"text",title:path,missing:false,
          modifiedAt:null,content:"Contents of "+path}})
      }
      createRoot(document.getElementById("root")).render(
        <CodevalancheStudioArtifactsProvider workspaceId="shop" workspaceRoot="/shop" conversationId="main" visible paneOpen onOpen={()=>{}} onShowInFiles={()=>{}}>
          <div className="flex h-screen flex-col"><CodevalancheStudioArtifactsPane controls={<button>Close panel</button>}/></div>
        </CodevalancheStudioArtifactsProvider>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 320, height: 480 },
  })
  async function shot(n: number) {
    await settled(page)
    if (shotsFolder) await page.screenshot({
      path: shotsFolder + "/deep-artifact-time-" + n + ".png", animations: "disabled",
    })
  }
  const back = page.getByTestId("artifacts-breadcrumb").getByRole("button").first()
  const keyboard = page.locator('[data-testid="artifact-row"][data-path="other/report.txt"]').getByRole("button").first()
  await keyboard.press("Enter")
  await page.getByText("Contents of other/report.txt").waitFor()
  await back.press("Enter")
  await keyboard.waitFor()
  await settled(page)
  assert.ok(await keyboard.evaluate(el => document.activeElement === el))
  const row = page.locator('[data-testid="artifact-row"][data-path="team/report.txt"]')
  const main = row.getByRole("button").first()
  const time = row.locator("time")
  const observations = []
  for (const [i, width] of [320, 620].entries()) {
    await page.setViewportSize({ width, height: 480 })
    await main.focus()
    await page.keyboard.press("Tab")
    assert.ok(await row.getByRole("button").nth(1).evaluate(el => el === document.activeElement))
    await page.keyboard.press("Shift+Tab")
    await shot(i + 1)
    assert.equal(await time.getAttribute("datetime"), "2026-12-22T10:00:00Z")
    assert.ok(await time.getAttribute("title"))
    observations.push(await main.evaluate(el => {
      const row = el.closest('[data-testid="artifact-row"]')!
      const clock = row.querySelector("time")!.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      const adjacent = row.querySelectorAll("button")[1]!.getBoundingClientRect()
      return { focus: el === document.activeElement, whole: clock.width > 0 && clock.left >= box.left && clock.right <= box.right
          && clock.top >= box.top && clock.bottom <= box.bottom,
        hit: el.contains(document.elementFromPoint(clock.x + clock.width / 2, clock.y + clock.height / 2)),
        separate: adjacent.left >= box.right }
    }))
  }
  await time.click()
  await shot(3)
  const opened = await page.getByText("Contents of team/report.txt").isVisible()
  t.diagnostic(JSON.stringify({ observations, opened }))
  assert.deepEqual(errors, [])
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "writes")), [])
  assert.ok(observations.every(o => o.focus && o.separate))
  assert.ok(observations.every(o => o.whole && o.hit) && opened)
})
