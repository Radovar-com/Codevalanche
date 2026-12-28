import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type RestoreFixture = { requests: { id: string; resolve: (ok: boolean) => void }[] }

test("Archived keeps a failed Bring back attached to its project when another one succeeds", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioProjectsBoardView } from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import { TooltipProvider } from "@/components/ui/tooltip"
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.requests = []
      const project = (id, name, archived) => ({ id, name, favorite: false, conversationCount: 3, lastActivityAt: null, archived })
      function Fixture() {
        const [projects, setProjects] = React.useState([project("a","Atlas North",true), project("b","Atlas South",true), project("c","Lighthouse",false)])
        const restore = id => new Promise(resolve => window.requests.push({ id, resolve: ok => {
          if (ok) setProjects(items => items.map(item => item.id === id ? {...item, archived:false} : item))
          resolve(ok)
        }}))
        return <TooltipProvider><CodevalancheStudioProjectsBoardView embedded projects={projects} view="list" setView={() => {}}
          onOpen={() => { throw Error("restoring must not open the project") }} onToggleFavorite={() => {}}
          onUnarchive={restore} statusOf={() => ({errors:0,waiting:0,working:false})}
          renderCover={() => null} renderIcon={() => <span aria-hidden="true" />} /></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture />)
      window.__ready = true
    `,
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 960, height: 680 }, language: "en", theme: "light",
  })
  page.setDefaultTimeout(6000)
  const archived = page.getByRole("radio", { name: /^Archived/ })
  await archived.click()
  const a = page.getByRole("button", { name: /Bring back.*Atlas North/ })
  const b = page.getByRole("button", { name: /Bring back.*Atlas South/ })
  const alert = page.getByTestId("board-project-unarchive-failed")
  const settle = (id: string, ok: boolean) => page.evaluate(({ id, ok }) => {
    const requests = (window as unknown as RestoreFixture).requests
    requests.findLast(request => request.id === id)!.resolve(ok)
  }, { id, ok })
  await a.press("Enter")
  await b.click()
  const pending = [await a.getAttribute("aria-busy"), await b.getAttribute("aria-busy")]
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/projects-1.png"})
  await settle("a", false)
  await alert.waitFor()
  const firstFailure = await alert.innerText()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/projects-2.png"})
  await settle("b", true)
  await b.waitFor({ state:"detached" })
  const remaining = await alert.allTextContents()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/projects-3.png"})
  assert.deepEqual(errors, [])
  assert.equal(remaining.length, 1, "success for South must not clear the failure for North")
  assert.match(firstFailure, /Atlas North/)
  assert.equal(remaining[0], firstFailure)
  assert.deepEqual(pending, ["true", "true"])
  await page.getByRole("radio", { name: /^All/ }).click()
  assert.equal(await alert.count(), 0)
  await archived.click()
  assert.match(await alert.innerText(), /Atlas North/)
  await a.press("Enter")
  await page.keyboard.press("Enter")
  assert.equal(await alert.count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as unknown as RestoreFixture).requests.map(r => r.id)), ["a","b","a"])
  await settle("a", true)
  await page.getByTestId("board-empty").waitFor()
  assert.equal(await alert.count(), 0)
  assert.deepEqual(errors, [])
})
