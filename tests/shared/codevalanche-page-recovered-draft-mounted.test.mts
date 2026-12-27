import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function openRecovered(t: TestContext) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useCodevalanchePageEdits } from "@/app/studio/_components/useCodevalanchePageEdits"
      const source = "<!doctype html><html><body><p>Recovered</p><p>Tail</p></body></html>"
      // What reopening after an interruption would read back.
      const store = window.store = { draft: source, sends: 0, mode: "ok" }
      window.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        store.sends++
        if (store.mode === "cut") throw new TypeError("cut")
        if (store.mode === "hold") await new Promise(done => { store.release = done })
        store.draft = body.source
        return new Response('{"ok":true,"workspaceId":"ws1","pageId":"p1","version":1}', { headers: { "content-type": "application/json" } })
      }
      const doc = { pageId: "p1", title: "Report", source, version: 1, latestVersion: 1, versions: [{ version: 1 }], recovered: { requestId: "draft-001" } }
      window.shown = []
      const onDraft = draft => { window.source = draft?.source() ?? doc.source }
      function App() {
        const control = React.useRef(null)
        const edits = window.edits = useCodevalanchePageEdits({ workspaceId: "ws1", doc, active: true, control, onDraft })
        window.find = text => [...edits.model.index.targets.values()].find(target => target.text === text).selector
        // Every "Draft saved" a person could have seen, with what it was said about.
        React.useLayoutEffect(() => { window.shown.push([edits.synced, edits.model && edits.changes.length + (edits.undo ? 1 : 0) > 0]) })
        return <output>{JSON.stringify([!!edits.model, edits.synced, edits.error])}</output>
      }
      createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }))
  await page.waitForFunction(() => !!(window as any).edits?.model)
  await page.clock.install()
  const run = async (code: string) => { await page.evaluate(code + ";0"); await settled(page) }
  const state = () => page.evaluate(() => {
    const { edits, store, source } = window as any
    return { synced: edits.synced, error: edits.error, kept: store.draft === source, sends: store.sends }
  })
  const pause = async () => { await page.clock.runFor(290); await settled(page) }
  return { errors, run, state, pause }
}
const actions = {
  "moving a paragraph down": `edits.restructure(find("Recovered"),"later")`,
  "moving a paragraph up": `edits.restructure(find("Tail"),"earlier")`,
  "removing a paragraph": `edits.restructure(find("Recovered"),"remove")`,
}

for (const [name, act] of Object.entries(actions)) {
  test(`${name} right after a recovered draft is sent, and "saved" waits for the answer`, async t => {
    const { errors, run, state, pause } = await openRecovered(t)
    assert.deepEqual(await state(), { synced: true, error: null, kept: true, sends: 0 })
    await run(`store.mode="hold";window.shown.length=0;${act}`)
    // Interrupted before it is sent, then while the project is still writing.
    assert.deepEqual(await state(), { synced: false, error: null, kept: false, sends: 0 })
    await pause()
    assert.deepEqual(await state(), { synced: false, error: null, kept: false, sends: 1 })
    await run("window.early=shown.filter(([synced,edited])=>synced&&edited).length")
    await run("store.release()")
    assert.deepEqual(await state(), { synced: true, error: null, kept: true, sends: 1 })
    await run("if(window.early)throw Error('Draft saved was shown for an edit that was not stored')")
    assert.deepEqual(errors, [])
  })
}

test("a draft that could not be sent is not called saved, and the next edit sends everything", async t => {
  const { run, state, pause } = await openRecovered(t)
  await run(`store.mode="cut";${actions["moving a paragraph down"]}`)
  await pause()
  assert.deepEqual(await state(), { synced: false, error: "studio.artifacts.saveFailure", kept: false, sends: 1 })
  await run(`store.mode="ok";edits.change(find("Tail"),"text","Ending")`)
  await pause()
  assert.deepEqual(await state(), { synced: true, error: null, kept: true, sends: 2 })
})
