import assert from "node:assert/strict"
import test from "node:test"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("leaving a text as it was is not an edit; a real edit is, once", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useCodevalanchePageEdits } from "@/app/studio/_components/useCodevalanchePageEdits"
      window.fetch = async () => new Response('{"ok":true,"workspaceId":"ws1","pageId":"p1","version":1}', { headers: { "content-type": "application/json" } })
      const doc = { pageId: "p1", title: "Report", source: "<!doctype html><html><body><h1>Monthly</h1></body></html>", version: 1, latestVersion: 1, versions: [{ version: 1 }] }
      function App() {
        const control = React.useRef(null)
        const edits = useCodevalanchePageEdits({ workspaceId: "ws1", doc, active: true, control })
        window.edits = edits
        const heading = edits.model && [...edits.model.index.targets].find(([, target]) => target.text === "Monthly")
        window.heading = heading && heading[0]
        return <output>{JSON.stringify([!!heading, edits.dirty, edits.undo, edits.changes.map(change => change.text)])}</output>
      }
      createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }))
  const shows = async (value: unknown[]) => {
    await settled(page)
    assert.equal(await page.locator("output").textContent(), JSON.stringify(value))
  }
  const type = (text: string) => page.evaluate(value => (window as any).edits.change((window as any).heading, "text", value), text)
  await page.waitForFunction(() => !!(window as any).heading)
  await page.clock.install()
  await type("Monthly")
  await shows([true, false, false, []])
  await type("Weekly")
  await shows([true, true, true, ["Weekly"]])
  await page.clock.runFor(600)
  await type("Weekly")
  await page.evaluate(() => (window as any).edits.move(true))
  await shows([true, false, false, []])
  await page.evaluate(() => (window as any).edits.move(false))
  await type("Monthly")
  await shows([true, false, true, []])
  assert.deepEqual(errors, [])
})
