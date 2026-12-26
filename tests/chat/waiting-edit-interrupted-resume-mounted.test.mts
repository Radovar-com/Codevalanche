import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../../lib/localization/bundles/enStudio.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Real queue hook, projection, waiting editor, per-project draft client and quit barrier.
// Only the two HTTP owners live outside the page. A new origin never inherits browser storage.
const entry = `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {WaitingMessageActions} from "@/app/studio/_components/WaitingMessageActions"
  import {useAgentChatQueueAuthority} from "@/app/studio/_components/containers/agentChatQueueAuthorityHook"
  import {projectQueueSnapshotToRunPrompts} from "@/app/studio/_components/containers/agentChatQueueClientModel"
  import * as storage from "@/app/studio/_components/containers/studioDurableUiStateClient"
  window.quit = storage.confirmStudioComposerDraftsBeforeQuit
  const scope = {workspaceId:"w",conversationId:"a"}
  function App() {
    const [snapshot, setSnapshot] = React.useState(null)
    const [warning, setWarning] = React.useState(false)
    const [composer, setComposer] = React.useState(null)
    const q = useAgentChatQueueAuthority({...scope,applySnapshot:setSnapshot})
    React.useEffect(() => { storage.fetchStudioWorkspaceComposerDraft(scope).then(d => setComposer(d.body)) }, [])
    React.useEffect(() => { if (snapshot && composer !== null) window.__ready = true }, [snapshot, composer])
    if (!snapshot) return null
    const [row] = projectQueueSnapshotToRunPrompts(snapshot)
    return <>
      <input id="composer" readOnly value={composer ?? ""}/>
      {warning && <span role="alert">unconfirmed</span>}
      <WaitingMessageActions key={row.queueRowId} row={row} change={q.changeWaitingMessage}
        owner={{ ...scope, storage, tenantId:"t", userId:"u", generation:snapshot.queueGeneration }}
        warn={() => setWarning(true)} />
    </>
  }
  createRoot(document.getElementById("root")).render(<App/>)
`

for (const fault of ["two-replies", "close-after-commit", "cancel-then-new-edit", "twice", "cas-loser", "released-then-reserved",
  "already-cleared", "malformed-read", "unavailable-read", "cleanup-conflict"] as const) {
  test("RA2control-b reservation continuity: " + fault, { timeout:45_000 }, async t => {
    const script = await buildCodevalancheChromiumBundle({ entry,
      stubsBySpec:{ "lucide-react":CODEVALANCHE_ICON_STUB },
      stubsByModule:{ "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    })
    const browser = await chromium.launch({ headless:true })
    t.after(() => browser.close())
    const original = { body:"C", updatedAt:"2026-12-24T10:00:00.000Z" }
    const saved = new Map<string, any>([["a", original]])
    const versions = new Map<string, string>()
    const row: any = { rowId:"pqr_b", revision:1, snapshotSha256:"b".repeat(64), actor:"u",
      createdAt:original.updatedAt, updatedAt:original.updatedAt, idempotencyKey:"queued-b",
      payload:{ id:"b", body:"ASTEPT-2", modelId:"model", createdAt:original.updatedAt, attachments:[] } }
    const queue = { workspaceId:"w", conversationId:"a", queueGeneration:"pqg_0", sequence:21, rows:[row],
      dispatchPaused:true, dispatchPauseReason:"stopped", claims:[], steering:[] }
    const receipts = new Map<string, string>()
    const requests: any[] = []
    const commits: number[] = []
    let recordUnanswered!: (key:string) => void
    const unanswered = new Promise<string>(resolve => { recordUnanswered = resolve })
    let writes = 0, hidden = 0, editReads = 0
    let competingKey = "", attemptedCopy = "", seenCopyBeforeBegin = false
    const keysRead: string[] = []
    const start = async (port:number, injectAt = 0) => {
      const page = await browser.newPage()
      page.setDefaultTimeout(5000)
      await page.route("**/studio-ui-state**", route => {
        const req = route.request()
        let key = new URL(req.url()).searchParams.get("conversationId") ?? ""
        if (req.method() === "PATCH") {
          const { conversationId, composerDraft, expectedDraftRevision } = req.postDataJSON()
          key = conversationId
          assert.match(key, /^a#queue-edit:[0-9a-f]{64}$/u)
          if (port === 45132 && composerDraft?.body === "EDITAT-4" && !attemptedCopy) {
            attemptedCopy = key
            if (fault === "cas-loser") {
              // A second client wins the write AFTER absence was read and BEFORE this PATCH.
              assert.equal(saved.has(key), false)
              assert.equal(expectedDraftRevision, null, "must require the absent destination")
              competingKey = key
              saved.set(key, { ...composerDraft, body:"NEWER-X", updatedAt:new Date(Date.now()+1).toISOString() })
              versions.set(key, "draft:other-writer")
            }
          }
          if (fault === "cleanup-conflict" && port === 45132 && !composerDraft?.body && !competingKey) {
            assert.ok(saved.get(key)?.body === "EDITAT-4")
            assert.equal(expectedDraftRevision, versions.get(key))
            competingKey = key
            versions.set(key, "draft:new-cleanup")
            saved.set(key, { ...saved.get(key), body:"CHANGED-AFTER-READ" })
          }
          const version = versions.get(key) ?? null
          const replay = JSON.stringify(saved.get(key)) === JSON.stringify(composerDraft)
          if (expectedDraftRevision !== undefined && expectedDraftRevision !== version && !replay) {
            return route.fulfill({ status:409, json:{ ok:false, code:"studio_composer_draft_conflict",
              currentDraft:saved.get(key), draftRevision:version } })
          }
          if (!replay) {
            if (composerDraft?.body) saved.set(key, composerDraft)
            else saved.delete(key)
            versions.set(key, (composerDraft?.body ? "draft:" : "clear:") + ++writes)
          }
        } else {
          assert.equal(req.method(), "GET")
          if (key !== "a") { editReads++; keysRead.push(key) }
          if (port === 45132 && key !== "a" && keysRead.length === 1) {
            if (fault === "already-cleared") versions.set(key, "clear:12")
            if (fault === "unavailable-read") return route.fulfill({ json:{ ok:false } })
            if (fault === "malformed-read") {
              return route.fulfill({ json:{ ok:true, composerDrafts:{ [key]:{ body:3 } }, draftRevision:"draft:bad" } })
            }
          }
        }
        const composerDrafts = saved.has(key) ? { [key]:saved.get(key) } : {}
        return route.fulfill({ json:{ ok:true, workspaceId:"w", composerDrafts, draftRevision:versions.get(key) ?? null } })
      })
      await page.route("**/prompt-queue**", route => {
        const req = route.request()
        if (req.method() === "POST") {
          const cmd = req.postDataJSON()
          requests.push(cmd)
          if (fault === "twice" && cmd.expectedRowRevision === 3 && !seenCopyBeforeBegin) {
            assert.equal(attemptedCopy, keysRead[0])
            assert.notEqual(attemptedCopy, "")
            assert.equal(saved.get(attemptedCopy)?.body, "EDITAT-4", "confirm r before asking for r+1")
            seenCopyBeforeBegin = true
          }
          assert.equal(cmd.rowId, row.rowId)
          assert.equal(cmd.conversationId, "a")
          assert.equal(cmd.expectedGeneration, queue.queueGeneration)
          assert.ok(cmd.idempotencyKey)
          const posted = req.postData()!
          if (receipts.has(cmd.idempotencyKey)) {
            assert.equal(posted, receipts.get(cmd.idempotencyKey))
          } else {
            assert.equal(cmd.expectedSequence, queue.sequence)
            assert.equal(cmd.expectedRowRevision, row.revision)
            assert.ok(cmd.kind === "begin_edit" || cmd.kind === "cancel_edit")
            if (cmd.kind === "begin_edit") {
              row.editing = true
            } else {
              assert.equal(row.editing, true)
              delete row.editing
            }
            row.revision++
            queue.sequence++
            commits.push(row.revision)
            receipts.set(cmd.idempotencyKey, posted)
          }
          if (injectAt && cmd.kind === "begin_edit" && cmd.expectedRowRevision === injectAt) {
            hidden++
            if (fault === "close-after-commit") {
              // Signal only after both mutation and receipt. Leave the HTTP request unanswered.
              recordUnanswered(cmd.idempotencyKey)
              return
            }
            return route.fulfill({ status:200, contentType:"application/json", body:"{" })
          }
        } else assert.equal(req.method(), "GET")
        return route.fulfill({ json:{ ok:true, snapshot:queue } })
      })
      const { errors } = await openCodevalancheChromiumBundle(t, script, { page, origin:"http://127.0.0.1:" + port })
      const editor = page.getByRole("textbox", { name:EN["studio.midRun.edit"] })
      const button = (key:keyof typeof EN) => page.getByRole("button", { name:EN[key], exact:true })
      const close = async (force = false) => {
        if (!force) assert.equal(await page.evaluate(() => (window as any).quit()), true)
        assert.equal(await page.locator("#composer").inputValue(), "C")
        if ((fault === "cas-loser" || fault === "cleanup-conflict") && port === 45132 && competingKey) {
          assert.deepEqual(errors.filter(e => !/^console: Failed to load resource:.*409.*studio-ui-state/u.test(e)), [])
        } else assert.deepEqual(errors, [])
        await page.close({ runBeforeUnload:false })
      }
      return { page, editor, button, close }
    }

    const first = await start(45130)
    await first.button("studio.midRun.edit").click()
    await first.editor.fill("EDITAT-4")
    await first.close()
    assert.equal(row.revision, 2)
    assert.equal(row.editing, true)
    assert.ok([...saved.values()].some(d => d.body === "EDITAT-4"), "the correction reached the project before the fault")
    if (fault === "released-then-reserved") {
      // A different window cancels 2 -> 3 then starts 3 -> 4 on the unchanged message.
      // Keep the abandoned revision-2 copy on purpose. It cannot belong to this reservation.
      const retired = [...saved.keys()].find(k => k !== "a")!
      delete row.editing
      row.revision++; queue.sequence++
      row.editing = true
      row.revision++; queue.sequence++
      assert.equal(row.revision, 4)
      keysRead.length = 0
      const fresh = await start(45134)
      await fresh.button("studio.controls.goal.resume").click()
      await fresh.editor.waitFor()
      assert.equal(await fresh.editor.inputValue(), "ASTEPT-2")
      assert.equal(row.revision, 5)
      assert.equal(row.payload.body, "ASTEPT-2")
      assert.equal(keysRead.includes(retired), false, "never request r-2 even with the same row, owner and text")
      await fresh.close()
      return
    }
    const initialReads = editReads
    const second = await start(45131, fault === "cancel-then-new-edit" ? 0 : 2)
    assert.equal(await second.editor.count(), 0)
    assert.equal(editReads, initialReads)
    const committed = second.page.waitForRequest(async request => {
      if (request.method() !== "POST" || !request.url().includes("/prompt-queue")) return false
      if (fault !== "close-after-commit") return true
      // The existing Playwright deadline also bounds the server-side signal.
      return request.postDataJSON().idempotencyKey === await unanswered
    })
    await second.button("studio.controls.goal.resume").click()
    const observed = await committed
    if (fault === "close-after-commit") {
      const key = observed.postDataJSON().idempotencyKey
      assert.ok(receipts.has(key))
      assert.equal(receipts.get(key), observed.postData())
      assert.deepEqual(commits, [2,3])
      assert.equal(row.revision, 3)
      assert.equal(row.editing, true)
      assert.equal(queue.sequence, 23)
      assert.equal(hidden, 1)
      await second.close(true)
    } else if (fault !== "cancel-then-new-edit") {
      await second.page.getByRole("alert").waitFor()
      assert.equal(hidden, 2)
      assert.deepEqual(requests[1], requests[2])
      assert.equal(await second.editor.count(), 0)
      await second.close(true)
    } else {
      await second.editor.waitFor()
      assert.equal(await second.editor.inputValue(), "EDITAT-4")
      await second.button("studio.core.cancel").click()
      await second.editor.waitFor({ state:"detached" })
      await second.close()
    }
    const reset = fault === "cancel-then-new-edit"
    assert.deepEqual(commits, reset ? [2,3,4] : [2,3])
    assert.equal(Boolean(row.editing), !reset)
    assert.equal(row.payload.body, "ASTEPT-2")
    assert.equal(queue.dispatchPaused, true)
    assert.deepEqual(saved.get("a"), original)
    const readsBeforeRestart = editReads
    keysRead.length = 0
    const third = await start(45132, fault === "twice" ? 3 : 0)
    assert.equal(await third.editor.count(), 0)
    assert.equal(editReads, readsBeforeRestart)
    await third.button(reset ? "studio.midRun.edit" : "studio.controls.goal.resume").click()
    const resolveTwo = async (window:typeof third, current:string, previous:string) => {
      await window.page.getByRole("alert").waitFor()
      assert.equal(await window.editor.inputValue(), current)
      assert.equal(await window.editor.isEditable(), false)
      assert.equal(await window.page.locator("pre").textContent(), previous)
      assert.deepEqual(commits, [2,3], "a conflict cannot advance the reservation")
      assert.equal(requests.length, 3)
      await window.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " 1", exact:true }).click()
      await window.page.getByRole("alert").waitFor({ state:"detached" })
      await window.button("studio.core.save").waitFor()
    }
    if (fault === "cleanup-conflict") await resolveTwo(third, "EDITAT-4", "CHANGED-AFTER-READ")
    if (fault === "malformed-read" || fault === "unavailable-read" || fault === "already-cleared") {
      if (fault === "already-cleared") {
        await third.editor.waitFor()
        assert.equal(await third.editor.inputValue(), "ASTEPT-2")
        assert.equal(versions.get(keysRead[0]!), "clear:12")
      } else {
        await third.page.getByRole("alert").waitFor()
        assert.equal(row.revision, 3)
        assert.equal(await third.editor.count(), 0)
      }
      assert.equal(keysRead.length, 1)
      assert.equal(attemptedCopy, "")
      assert.equal(row.payload.body, "ASTEPT-2")
      await third.close()
      return
    }
    if (fault === "twice" || fault === "cas-loser") {
      await third.page.getByRole("alert").waitFor()
      assert.equal(await third.editor.count(), 0)
      if (fault === "twice") {
        assert.equal(hidden, 4)
        assert.deepEqual(requests[3], requests[4])
        assert.notEqual(requests[1].idempotencyKey, requests[3].idempotencyKey)
        assert.deepEqual(commits, [2,3,4])
        assert.equal(seenCopyBeforeBegin, true)
        await third.close(true)
      } else {
        assert.notEqual(competingKey, "")
        assert.equal(competingKey, keysRead[0])
        assert.equal(row.revision, 3)
        assert.equal(requests.length, 3, "a refused copy cannot reserve another revision")
        await third.close()
        assert.equal(saved.get(competingKey)?.body, "NEWER-X", "Quit cannot overwrite a winner")
        assert.equal(versions.get(competingKey), "draft:other-writer")
      }
      const fourth = await start(45133)
      assert.equal(await fourth.editor.count(), 0)
      await fourth.button("studio.controls.goal.resume").click()
      if (fault === "cas-loser") await resolveTwo(fourth, "NEWER-X", "EDITAT-4")
      await fourth.editor.waitFor()
      assert.equal(await fourth.editor.inputValue(), fault === "twice" ? "EDITAT-4" : "NEWER-X")
      assert.deepEqual(commits, fault === "twice" ? [2,3,4,5] : [2,3,4])
      assert.equal(row.payload.body, "ASTEPT-2")
      assert.equal(queue.dispatchPaused, true)
      assert.ok(requests.every(cmd => cmd.kind === "begin_edit"))
      await fourth.close()
      return
    }
    await third.editor.waitFor()
    assert.deepEqual(commits, reset ? [2,3,4,5] : [2,3,4])
    assert.equal(await third.editor.inputValue(), reset ? "ASTEPT-2" : "EDITAT-4",
      "a confirmed reservation must retain the correction even when its reply never reached the old window")
    assert.equal(row.payload.body, "ASTEPT-2")
    assert.equal(queue.dispatchPaused, true)
    assert.equal(requests.filter(cmd => cmd.kind !== "begin_edit").length, reset ? 1 : 0)
    await third.close()
    if (fault === "cleanup-conflict") {
      assert.notEqual(competingKey, "")
      assert.equal(saved.get(competingKey)?.body, "CHANGED-AFTER-READ")
      assert.equal(versions.get(competingKey), "draft:new-cleanup")
    }
  })
}
