import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../helpers/localizedTexts.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The editor and the quit barrier are real. Only the two server stores outlive a page.
// Nothing from the page, its session or its web storage is copied into the next origin.
for (const end of ["save_edit", "cancel_edit"] as const) {
  test("RA2control-b keeps EDITAT-4 across navigation and a new origin before " + end, async t => {
    const script = await buildCodevalancheChromiumBundle({
      stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
      entry: `
        import React from "react"
        import {createRoot} from "react-dom/client"
        import {WaitingMessageActions} from "@/app/studio/_components/WaitingMessageActions"
        import * as storage from "@/app/studio/_components/containers/studioDurableUiStateClient"
        window.quit = storage.confirmStudioComposerDraftsBeforeQuit
        function App() {
          const [view, setView] = React.useState(window.initial)
          const [row, setRow] = React.useState(window.row)
          const [warning, warn] = React.useState(false)
          const [composer, setComposer] = React.useState("")
          window.visit = next => setView({ ...window.initial, ...next })
          React.useEffect(() => {
            storage.fetchStudioWorkspaceComposerDraft({ workspaceId:"w", conversationId:"a" })
              .then(d => { setComposer(d.body); window.__ready = true })
          }, [])
          const change = async cmd => {
            if (view.name !== "home") {
              if (cmd.kind !== "begin_edit") throw Error("unexpected command outside the original reservation")
              setView({...view, revision:cmd.expectedRowRevision + 1})
              return true
            }
            const next = await window.command(cmd)
            if (!next) return false
            setRow(next)
            return true
          }
          return <>
            <input id="composer" value={composer} onChange={e => setComposer(e.target.value)}/>
            {warning && <span role="alert">unconfirmed</span>}
            <section data-view={view.name}>
              {view.name !== "away" && <WaitingMessageActions key={view.name}
                owner={{ ...view, storage }} change={change} warn={() => warn(true)}
                row={{...row, queueRowRevision:view.revision ?? row.queueRowRevision, queueRowId:view.rowId ?? row.queueRowId}}/>}
            </section>
          </>
        }
        createRoot(document.getElementById("root")).render(<App/>)
      `,
    })
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    let row = { id:"b", body:"ASTEPT-2", queueRowId:"pqr_b", queueRowRevision:1, queueEditing:false,
      queueDelivery:{ state:"paused", pauseReason:"stopped" } }
    const original = { body:"C", updatedAt:"2026-12-24T10:00:00.000Z" }
    const saved: Record<string, any> = { a: original }
    const versions = new Map<string, string>()
    let writes = 0
    const commands: any[] = []
    let loseResponse = false
    let reads = 0
    const start = async (port: number) => {
      const page = await browser.newPage()
      page.setDefaultTimeout(5000)
      await page.addInitScript(row => {
        Object.assign(window, { row, initial:{ name:"home", tenantId:"t", userId:"u",
          workspaceId:"w", conversationId:"a", generation:"pqg_1" } })
      }, row)
      await page.exposeFunction("command", (command: any) => {
        commands.push(command)
        if (command.expectedRowRevision !== row.queueRowRevision) return false
        assert.equal(command.rowId, row.queueRowId)
        if (loseResponse) return false
        row = { ...row, queueRowRevision:row.queueRowRevision + 1,
          queueEditing:command.kind === "begin_edit", body:command.payload ?? row.body }
        return row
      })
      await page.route("**/studio-ui-state**", route => {
        const req = route.request()
        const { pathname, searchParams } = new URL(req.url())
        const workspaceId = pathname.split("/").at(-2)
        let key = searchParams.get("conversationId")
        if (req.method() === "PATCH") {
          const { conversationId, composerDraft, expectedDraftRevision } = req.postDataJSON()
          assert.equal(expectedDraftRevision, versions.get(conversationId) ?? null)
          versions.set(conversationId, (composerDraft?.body ? "draft:" : "clear:") + ++writes)
          key = conversationId
          assert.match(conversationId, /^a#queue-edit:[0-9a-f]{64}$/u)
          if (composerDraft?.body) saved[conversationId] = composerDraft
          else delete saved[conversationId]
        } else assert.equal(req.method(), "GET")
        if (req.method() === "GET" && key?.includes("#queue-edit:")) reads++
        const visible = key && saved[key] ? { [key]: saved[key] } : {}
        return route.fulfill({ json:{ ok:true, workspaceId, composerDrafts:visible, draftRevision:key ? versions.get(key) ?? null : null } })
      })
      const { errors } = await openCodevalancheChromiumBundle(t, script, { page, origin:"http://127.0.0.1:" + port })
      const editor = page.getByRole("textbox", { name:EN["studio.midRun.edit"] })
      const button = (key: keyof typeof EN) => page.getByRole("button", { name:EN[key], exact:true })
      const visit = async (name:string, other:Record<string, unknown> = {}) => {
        await page.evaluate(view => (window as any).visit(view), { name, ...other })
        await page.locator('section[data-view="' + name + '"]').waitFor({ state:"attached" })
      }
      const quit = async () => {
        assert.equal(await page.evaluate(() => (window as any).quit()), true)
        assert.equal(await page.locator("#composer").inputValue(), "C")
        assert.deepEqual(errors, [])
        await page.close()
      }
      // Baseline calls it Edit again. Exercise that path before comparing the actual words.
      const resume = async () => {
        await button("studio.controls.goal.resume").or(button("studio.midRun.edit")).click()
        await editor.waitFor()
      }
      return { page, editor, button, visit, quit, resume }
    }
    const first = await start(45010)
    await first.button("studio.midRun.edit").click()
    await first.editor.fill("EDITAT-4")
    if (end === "cancel_edit") {
      await first.visit("away")
      await first.visit("home")
      assert.equal(await first.editor.count(), 0)
      await first.resume()
      assert.equal(await first.editor.inputValue(), "EDITAT-4")
    }
    await first.quit()
    assert.deepEqual(saved.a, original)
    assert.equal(row.body, "ASTEPT-2")
    assert.equal(row.queueEditing, true)

    const old = row.queueRowRevision
    const count = reads
    const second = await start(45012)
    assert.equal(await second.editor.count(), 0)
    assert.equal(reads, count, "no automatic retrieval")
    assert.equal(commands.length, old - 1)
    await second.resume()
    assert.equal(row.queueRowRevision, old + 1)
    assert.equal(await second.editor.inputValue(), "EDITAT-4")
    await second.page.getByText(EN["studio.artifacts.pendingEdits"], { exact:true }).waitFor()
    assert.equal(row.body, "ASTEPT-2")
    const action = end === "save_edit" ? "studio.core.save" : "studio.core.cancel"
    loseResponse = true
    await second.button(action).click()
    await second.page.getByRole("alert").waitFor()
    assert.equal(await second.editor.inputValue(), "EDITAT-4")
    loseResponse = false
    const third = await start(45013)
    for (const [field, value] of Object.entries({ tenantId:"t2", userId:"u2", workspaceId:"w2",
      conversationId:"b", generation:"pqg_2", revision:44, rowId:"pqr_other" })) {
      await third.visit(field, { [field]:value })
      assert.equal(await third.editor.count(), 0)
      await third.resume()
      assert.equal(await third.editor.inputValue(), "ASTEPT-2", field)
    }
    await third.visit("home")
    assert.equal(await third.editor.count(), 0)
    await third.resume()
    assert.equal(await third.editor.inputValue(), "EDITAT-4")
    assert.equal(row.queueRowRevision, old + 2)
    // The superseded window still shows its old reservation. Even its Save cannot release ours.
    await second.button("studio.core.save").click()
    await second.button("studio.core.save").waitFor()
    assert.equal(row.body, "ASTEPT-2")
    assert.equal(row.queueEditing, true)
    assert.equal(row.queueRowRevision, old + 2)
    await second.quit()
    await third.button(action).click()
    await third.editor.waitFor({ state:"detached" })
    await third.quit()
    assert.equal(row.body, end === "save_edit" ? "EDITAT-4" : "ASTEPT-2")
    assert.equal(row.queueEditing, false)
    assert.equal(row.queueDelivery.state, "paused")
    assert.deepEqual(commands.map(c => [c.kind, c.expectedRowRevision]), [
      ...Array.from({ length:old }, (_, i) => ["begin_edit", i + 1]),
      [end, old + 1], ["begin_edit", old + 1], ["save_edit", old + 1], [end, old + 2],
    ])
    assert.deepEqual(saved, { a:original })
  })
}
