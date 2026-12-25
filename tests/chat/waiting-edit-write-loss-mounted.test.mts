import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test, { type TestContext } from "node:test"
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
    const [away, setAway] = React.useState(false)
    return away ? <button id="back" onClick={() => setAway(false)}>Back to a</button>
      : <><button id="away" onClick={() => setAway(true)}>Other thread</button><Thread/></>
  }
  function Thread() {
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
      <WaitingMessageActions key={JSON.stringify(["a","epoch",row.queueRowId,snapshot.queueGeneration])} row={row} change={q.changeWaitingMessage}
        owner={{ ...scope, storage, tenantId:"t", userId:"u", generation:q.captureExpectation()?.queueGeneration }}
        warn={() => setWarning(true)} />
    </>
  }
  createRoot(document.getElementById("root")).render(<App/>)
`

// The text-only shape emitted by studio_ui::draft, in its serialization order.
function normalizedDraft(input:{ body:string; updatedAt:string; modelId?:string; reasoningEffort?:string | null;
  mode?:string; references?:string[]; workspaceRevision?:string }) {
  return { body:input.body, modelId:input.modelId ?? "", reasoningEffort:input.reasoningEffort ?? null,
    mode:input.mode ?? "chat", references:input.references ?? [], workspaceRevision:input.workspaceRevision ?? "",
    updatedAt:input.updatedAt }
}
type Draft = ReturnType<typeof normalizedDraft>
const digest = (value:object) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const revisionOf = (draft:Draft) => "draft:" + digest(draft)
const first = "EDITAT-1"
const latest = "EDITAT-2"

async function mount(t:TestContext, fault:"none" | "lost-write-reply" | "competing-resume" | `native-${string}` = "none") {
  const script = await buildCodevalancheChromiumBundle({ entry,
    stubsBySpec:{ "lucide-react":CODEVALANCHE_ICON_STUB },
    stubsByModule:{ "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const browser = await chromium.launch({ headless:true })
  const original = normalizedDraft({ body:"C", updatedAt:"2026-12-24T10:00:00.000Z" })
  const saved = new Map<string, Draft>([["a", original]])
  const versions = new Map<string, string>([["a", revisionOf(original)]])
  const payload = { id:"b", conversationId:"a", body:"ASTEPT-2", createdAt:original.updatedAt,
    workspaceRevision:"rev-w", attachments:[], modelId:"model", reasoningEffort:null, mode:"chat" }
  // queue::payload_hash for this exact synthetic message.
  const snapshotSha256 = digest({ id:payload.id, conversationId:payload.conversationId, body:payload.body,
    displayBody:null, createdAt:payload.createdAt, workspaceRevision:payload.workspaceRevision,
    attachments:payload.attachments, modelId:payload.modelId, reasoningEffort:payload.reasoningEffort,
    mode:payload.mode, attachmentBatchId:null, replaceRunId:null })
  const row = { rowId:"pqr_b", revision:1, editing:undefined as boolean | undefined, snapshotSha256, actor:"u",
    createdAt:original.updatedAt, updatedAt:original.updatedAt, idempotencyKey:"queued-b",
    delivery:{ state:"pending" }, payload }
  const queue = { workspaceId:"w", conversationId:"a", queueGeneration:"pqg_0", sequence:21, rows:[row],
    dispatchPaused:true, dispatchPauseReason:"stopped", claims:[], steering:[],
    migration:null, legacyConflict:null, capabilities:{ liveInterjection:false } }
  const receipts = new Map<string,string>()
  const commits:number[] = []
  const trace:string[] = []
  let hidden = 0
  let release!:() => void
  const paused = new Promise<void>(resolve => { release = resolve })
  t.after(async () => { release(); await browser.close() })
  const invariant = () => {
    assert.equal(row.payload.body, "ASTEPT-2")
    assert.equal(row.editing, true)
    assert.equal(queue.dispatchPaused, true)
    assert.deepEqual(saved.get("a"), original)
  }
  const start = async (name:"A" | "B" | "restart") => {
    const page = await browser.newPage()
    page.setDefaultTimeout(6000)
    const port = { A:45140, B:45141, restart:45142 }[name]
    let conflicts = 0
    const reads:{ key:string; body?:string }[] = []
    await page.route("**/*", route => route.abort())
    await page.route("**/studio-ui-state**", async route => {
      const req = route.request()
      let key = new URL(req.url()).searchParams.get("conversationId") ?? ""
      let moved = false
      if (req.method() === "PATCH") {
        const { conversationId, composerDraft, expectedDraftRevision:expected } = req.postDataJSON()
        const draft = normalizedDraft(composerDraft)
        assert.deepEqual(composerDraft, draft, "this fixture handles the complete text-only draft")
        key = conversationId
        assert.match(key, /^a#queue-edit:[0-9a-f]{64}$/u)
        assert.notEqual(expected, undefined, "a queue edit cannot bypass the revision check")
        const version = versions.get(key) ?? null
        const current = saved.get(key)
        const stamp = Date.parse(draft.updatedAt)
        assert.ok(Number.isFinite(stamp))
        assert.ok(draft.body.length <= 120_000, "a queue edit cannot bypass the durable size limit")
        const clearing = !draft.body.trim() && !draft.references.length
        const replay = clearing ? !current && version === "clear:" + stamp
          : JSON.stringify(current) === JSON.stringify(draft)
        const action = name + " " + (clearing ? "clear" : draft.body.slice(0, 14)) + " " + key.slice(-8)
        if (!replay && expected !== version) {
          conflicts++
          trace.push(action + " 409")
          return route.fulfill({ status:409, json:{ ok:false, code:"studio_composer_draft_conflict",
            error:"The conversation draft changed.", currentDraft:current ?? null, draftRevision:version } })
        }
        const transfer = req.postDataJSON().moveWaitingEditFrom
        if (transfer) {
          const from = transfer.conversationId
          trace.push("transfer " + from.slice(-8) + " to " + key.slice(-8))
          assert.ok(fault.startsWith("native-"))
          assert.equal(version, null)
          assert.notEqual(from, key)
          const old = saved.get(from)!
          assert.equal(transfer.expectedDraftRevision, revisionOf(old))
          assert.equal(old.body, draft.body)
          if (fault === "native-race" && !hidden++) {
            const winner = { ...old, body:latest }
            saved.set(from, winner)
            versions.set(from, revisionOf(winner))
            conflicts++
            return route.fulfill({ status:409, json:{ ok:false, code:"studio_composer_draft_conflict" } })
          }
          versions.set(from, "clear:" + stamp)
          saved.delete(from)
          moved = true
        }
        const previous = current ? Date.parse(current.updatedAt) : -Infinity
        const cleared = version?.startsWith("clear:") ? Number(version.slice(6)) : -Infinity
        if (!replay && (clearing ? stamp >= previous && stamp >= cleared : stamp > previous && stamp > cleared)) {
          if (clearing) saved.delete(key)
          else saved.set(key, draft)
          versions.set(key, clearing ? "clear:" + stamp : revisionOf(draft))
        }
        if (fault === "lost-write-reply" && !hidden && draft.body === first) {
          assert.equal(saved.get(key)?.body, first)
          hidden++
          trace.push(action + " committed, reply truncated")
          return route.fulfill({ status:200, contentType:"application/json", body:"{" })
        }
        if (moved && fault === "native-lost" && !hidden++) {
          return route.fulfill({ contentType:"application/json", body:"{" })
        }
        if (fault === "native-dual-lost" && name === "restart" && commits.at(-1) === 4 && !hidden) {
          assert.equal(saved.get(key)?.body, draft.body)
          hidden++
          trace.push(action + " committed at r4, reply truncated")
          return route.fulfill({ status:200, contentType:"application/json", body:"{" })
        }
        if (fault === "native-dual-uncertain" && name === "restart" && commits.at(-1) === 3 && !hidden) {
          assert.equal(saved.get(key)?.body, draft.body)
          hidden++
          trace.push(action + " choice committed at r3, reply truncated")
          return route.fulfill({ status:200, contentType:"application/json", body:"{" })
        }
        trace.push(action + " 200")
      } else {
        assert.equal(req.method(), "GET")
        if (key !== "a") {
          assert.match(key, /^a#queue-edit:[0-9a-f]{64}$/u)
          reads.push({ key, body:saved.get(key)?.body })
          trace.push(name + " GET " + key.slice(-8) + " " + (saved.get(key)?.body.slice(0, 14) ?? "absent"))
        }
      }
      // expose_edit retains ordinary conversation drafts and only the requested edit.
      const composerDrafts = Object.fromEntries([...saved].filter(([id]) => !id.includes("#queue-edit:") || id === key))
      return route.fulfill({ json:{ ok:true, workspaceId:"w", composerDrafts, draftRevision:versions.get(key) ?? null,
        ...(req.method() === "GET" && fault.startsWith("native-") && key.includes("#queue-edit:")
          && (!fault.startsWith("native-dual-") || name === "restart") ? { waitingEditMove:true } : {}),
        ...(moved ? { waitingEditMoved:true } : {}) } })
    })
    await page.route("**/prompt-queue**", async route => {
      const req = route.request()
      if (req.method() === "POST") {
        const cmd = req.postDataJSON()
        assert.equal(cmd.kind, "begin_edit", "no Save, Cancel, Remove or dispatch")
        assert.equal(cmd.rowId, row.rowId)
        assert.equal(cmd.conversationId, "a")
        assert.equal(cmd.expectedGeneration, queue.queueGeneration)
        assert.ok(cmd.idempotencyKey)
        if (fault === "competing-resume" && name === "B" && cmd.expectedRowRevision === 2) await paused
        const posted = req.postData()!
        if (receipts.has(cmd.idempotencyKey)) {
          assert.equal(posted, receipts.get(cmd.idempotencyKey))
        } else {
          assert.equal(cmd.expectedSequence, queue.sequence)
          assert.equal(cmd.expectedRowRevision, row.revision)
          row.editing = true
          row.revision++
          row.updatedAt = new Date(Date.parse(row.updatedAt) + 1).toISOString()
          queue.sequence++
          commits.push(row.revision)
          trace.push(name + " begin -> " + row.revision)
          receipts.set(cmd.idempotencyKey, posted)
        }
      } else assert.equal(req.method(), "GET")
      return route.fulfill({ json:{ ok:true, snapshot:queue } })
    })
    const { errors } = await openCodevalancheChromiumBundle(t, script, { page, origin:"http://127.0.0.1:" + port })
    const editor = page.getByRole("textbox", { name:EN["studio.midRun.edit"] })
    const button = (key:keyof typeof EN) => page.getByRole("button", { name:EN[key], exact:true })
    const resume = button("studio.controls.goal.resume")
    const alert = page.getByRole("alert")
    const quit = async ():Promise<boolean> => page.evaluate(() => (window as any).quit())
    const check = async () => {
      invariant()
      assert.equal(await page.locator("#composer").inputValue(), "C")
      const expected = /^console: Failed to load resource:.*409.*studio-ui-state/u
      assert.ok(errors.filter(e => expected.test(e)).length <= conflicts)
      assert.deepEqual(errors.filter(e => !expected.test(e)), [])
    }
    const edit = async () => {
      await button("studio.midRun.edit").click()
      await editor.waitFor()
      assert.equal(await editor.inputValue(), "ASTEPT-2")
      assert.equal(row.revision, 2)
      await check()
    }
    const switchBack = async () => {
      await page.locator("#away").click()
      await page.locator("#back").waitFor()
      assert.equal(await editor.count(), 0)
      await page.locator("#back").click()
      await resume.waitFor()
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#composer")?.value === "C")
      assert.equal(await editor.count(), 0, "return alone must not open the editor")
      await check()
    }
    const outcome = async () => {
      await editor.or(alert).first().waitFor()
      const warning = await alert.isVisible()
      const value = await editor.isVisible() ? await editor.inputValue() : null
      await check()
      return { value, warning }
    }
    const typeAndWaitForWrite = async (text:string) => {
      const response = page.waitForResponse(r => r.url().includes("/studio-ui-state")
        && r.request().method() === "PATCH" && r.request().postDataJSON().composerDraft?.body === text)
      await editor.fill(text)
      const reply = await response
      await reply.finished()
      return reply
    }
    return { page, editor, edit, resume, switchBack, outcome, typeAndWaitForWrite, quit, reads, check }
  }
  return { start, saved, versions, commits, release, hidden:() => hidden, trace }
}

test("F10 control: an ordinary correction survives unmount and a fresh window without dispatch", { timeout:45_000 }, async t => {
  const h = await mount(t)
  const a = await h.start("A")
  await a.edit()
  await a.editor.fill(first)
  await a.switchBack()
  await a.resume.click()
  assert.deepEqual(await a.outcome(), { value:first, warning:false })
  assert.equal(await a.quit(), true)
  await a.page.close()
  const fresh = await h.start("restart")
  assert.equal(fresh.reads.length, 0)
  await fresh.resume.click()
  assert.deepEqual(await fresh.outcome(), { value:first, warning:false })
  assert.deepEqual(h.commits, [2,3,4])
  assert.equal(await fresh.quit(), true)
})

test("F10: an accepted oversized correction must remain accessible for shortening after a thread switch", { timeout:45_000 }, async t => {
  const h = await mount(t)
  const a = await h.start("A")
  await a.edit()
  const oversized = "x".repeat(120_000) + "Z"
  await a.editor.fill(oversized)
  const accepted = await a.editor.inputValue()
  if (accepted !== oversized) {
    // Refusing a paste visibly and atomically is safe. Silent truncation is not.
    assert.equal(accepted === "ASTEPT-2", true, "partial paste")
    await a.page.getByRole("alert").waitFor()
    assert.equal(await a.quit(), true)
    await a.check()
    return
  }
  assert.equal(await a.quit(), false, "an unpersistable correction must block Quit")
  await a.switchBack()
  await a.resume.click()
  const result = await a.outcome()
  const canQuit = await a.quit()
  await a.check()
  t.diagnostic(JSON.stringify({ length:result.value?.length, warning:result.warning, canQuit, trace:h.trace }))
  assert.ok(result.value === oversized, "Resume must expose every accepted character for repair")
  assert.equal(canQuit, false)
  assert.equal(await a.editor.isEditable(), true)
  await a.editor.fill(latest)
  assert.equal(await a.quit(), true, "shortening must release the old Quit blocker")
  await a.check()
  await a.page.close()
  const fresh = await h.start("restart")
  await fresh.resume.click()
  assert.deepEqual(await fresh.outcome(), { value:latest, warning:false })
})

test("F10: an applied typing PATCH with a lost reply must not lock out the next correction", { timeout:45_000 }, async t => {
  const h = await mount(t, "lost-write-reply")
  const a = await h.start("A")
  await a.edit()
  const reply = await a.typeAndWaitForWrite(first)
  assert.equal(await reply.text(), "{")
  assert.equal(h.hidden(), 1)
  assert.ok([...h.saved.values()].some(d => d.body === first))
  const next = await a.typeAndWaitForWrite(latest)
  assert.equal(await a.editor.inputValue(), latest)
  await a.switchBack()
  await a.resume.click()
  const result = await a.outcome()
  const canQuit = await a.quit()
  await a.check()
  t.diagnostic(JSON.stringify({ status:next.status(), result, canQuit, trace:h.trace }))
  assert.equal(result.value, latest, "the newer local text must remain accessible after a lost write receipt")
  assert.equal(canQuit, true, "the earlier write was ours and there is no competing author")
  await a.page.close()
  const fresh = await h.start("restart")
  await fresh.resume.click()
  assert.deepEqual(await fresh.outcome(), { value:latest, warning:false })
})

for (const action of ["replace", "clear"] as const) {
  test("a lost typing receipt cannot override another editor's " + action + " on Quit", { timeout:45_000 }, async t => {
    const h = await mount(t, "lost-write-reply")
    const a = await h.start("A")
    await a.edit()
    assert.equal(await (await a.typeAndWaitForWrite(first)).text(), "{")
    const [key, ours] = [...h.saved.entries()].find(([, draft]) => draft.body === first)!
    const stamp = Date.parse(ours.updatedAt) + 1
    const theirs = { ...ours, body:"OTHER", updatedAt:new Date(stamp).toISOString() }
    if (action === "replace") h.saved.set(key, theirs)
    else h.saved.delete(key)
    const version = action === "replace" ? revisionOf(theirs) : "clear:" + stamp
    h.versions.set(key, version)
    assert.equal((await a.typeAndWaitForWrite(latest)).status(), 409)
    assert.equal(await a.quit(), false)
    assert.equal(await a.editor.inputValue(), latest)
    assert.deepEqual(h.saved.get(key), action === "replace" ? theirs : undefined)
    assert.equal(h.versions.get(key), version)
    assert.deepEqual(h.commits, [2])
    await a.check()
  })
}

test("F10: A confirms new text after B reads the previous version but before B reserves the next revision", { timeout:45_000 }, async t => {
  const h = await mount(t, "competing-resume")
  const a = await h.start("A")
  await a.edit()
  await a.editor.fill(first)
  assert.equal(await a.quit(), true) // flush and verify, without closing A
  const b = await h.start("B")
  assert.equal(b.reads.length, 0)
  const pending = b.page.waitForRequest(r => r.method() === "POST" && r.url().includes("/prompt-queue")
    && r.postDataJSON().kind === "begin_edit" && r.postDataJSON().expectedRowRevision === 2)
  try {
    await b.resume.click()
    await pending
    const observed = b.reads.find(read => read.body === first)
    assert.ok(observed, "B must have read A's first persisted correction")
    assert.equal(await a.editor.isEditable(), true)
    await a.editor.fill(latest)
    assert.equal(await a.quit(), true)
    assert.equal(h.saved.get(observed.key)?.body, latest, "A's second real PATCH won on the exact source read by B")
    assert.deepEqual(h.commits, [2], "A's second write was confirmed before the reservation changed")
    await a.check()
  } finally {
    h.release()
  }
  const inB = await b.outcome()
  const bMayQuit = await b.quit()
  await b.check()
  assert.equal(await a.quit(), true)
  await a.page.close()
  // Even a forced close of a conflicted B cannot erase A's already confirmed work.
  await b.page.close({ runBeforeUnload:false })
  const fresh = await h.start("restart")
  assert.equal(fresh.reads.length, 0)
  await fresh.resume.click()
  const after = await fresh.outcome()
  t.diagnostic(JSON.stringify({ inB, bMayQuit, after, trace:h.trace,
    persisted:[...h.saved.values()].map(d => d.body) }))
  assert.equal(after.value, latest, "the current reservation must still expose A's last confirmed edit")
  assert.ok(inB.warning || inB.value === latest, "B cannot silently present a stale copy as current")
  assert.equal(await fresh.quit(), true)
  await fresh.check()
})

for (const mode of ["move", "empty", "race", "lost"] as const) {
  test("native edit store hands over the reservation as one write: " + mode, { timeout:45_000 }, async t => {
    const h = await mount(t, "native-" + mode)
    const a = await h.start("A")
    await a.edit()
    if (mode !== "empty") {
      await a.editor.fill(first)
      assert.equal(await a.quit(), true)
    }
    const b = await h.start("B")
    await b.resume.click()
    const seen = await b.outcome()
    assert.equal(h.trace.filter(x => x.startsWith("transfer ")).length, mode === "empty" ? 0 : 1)
    if (mode === "race" || mode === "lost") {
      assert.equal(seen.warning, true)
      assert.equal(seen.value, null)
      await b.page.close()
      const fresh = await h.start("restart")
      await fresh.resume.click()
      assert.deepEqual(await fresh.outcome(), { value:mode === "race" ? latest : first, warning:false })
      await fresh.check()
      assert.equal(await fresh.quit(), true)
    } else {
      assert.deepEqual(seen, { value:mode === "empty" ? "ASTEPT-2" : first, warning:false })
      await b.check()
    }
    assert.equal([...h.versions.values()].some(v => v.startsWith("clear:")), true)
    assert.equal((await a.typeAndWaitForWrite("STALE")).status(), 409)
    assert.equal(await a.quit(), false)
    assert.ok(![...h.saved.values()].some(d => d.body === "STALE"))
    assert.equal(h.saved.size, mode === "empty" ? 1 : 2)
    await a.check()
  })
}

// A has already issued its PATCH when B requests r3. Only the two HTTP routes
// are gated. No test writes to the shared draft or queue state.
for (const initial of ["saved", "absent"] as const) {
  test("F11: retain both edits when A lands after B's second read of " + initial + " r2", { timeout:45_000 }, async t => {
    const h = await mount(t)
    const identity = JSON.stringify(["waiting-edit-v1", "t", "u", "w", "a", "pqg_0", "pqr_b", "b", "ASTEPT-2", null])
    const key = (revision:number) => "a#queue-edit:" + digest([identity, revision])
    const r2 = key(2), r3 = key(3)
    const sourceVersion = (text:string) => {
      const draft = h.saved.get(r2)
      assert.ok(draft)
      assert.equal(draft.body, text)
      assert.equal(draft.mode, "queue-edit")
      assert.equal(draft.workspaceRevision, digest([identity, 2]))
      assert.equal(h.versions.get(r2), revisionOf(draft))
      return revisionOf(draft)
    }
    const a = await h.start("A")
    await a.edit()
    if (initial === "saved") {
      await a.editor.fill(first)
      assert.equal(await a.quit(), true)
    }
    const base = initial === "saved" ? sourceVersion(first) : null
    if (initial === "absent") assert.equal(h.versions.has(r2), false)
    const b = await h.start("B")
    const gate = () => {
      let release!:() => void
      const wait = new Promise<void>(resolve => { release = resolve })
      return { wait, release }
    }
    const incoming = gate(), cleanup = gate()
    const isPatch = (r:import("@playwright/test").Request, text:string) =>
      r.method() === "PATCH" && r.url().includes("/studio-ui-state")
      && r.postDataJSON().conversationId === r2 && r.postDataJSON().composerDraft?.body === text
    await a.page.route("**/studio-ui-state**", async route => {
      if (isPatch(route.request(), latest)) await incoming.wait
      await route.fallback()
    })
    await b.page.route("**/studio-ui-state**", async route => {
      if (isPatch(route.request(), "")) await cleanup.wait
      await route.fallback()
    })
    const other = initial === "saved" ? first : "EDITAT-B"
    try {
      const sent = a.page.waitForRequest(r => isPatch(r, latest))
      await a.editor.fill(latest)
      const pendingA = await sent
      assert.equal(pendingA.postDataJSON().expectedDraftRevision, base)
      assert.deepEqual(h.commits, [2])
      const retire = initial === "saved" ? b.page.waitForRequest(r => isPatch(r, "")) : null
      await b.resume.click()
      const pendingClear = retire && await retire
      if (pendingClear) {
        assert.equal(pendingClear.postDataJSON().expectedDraftRevision, base)
      } else {
        // With no source there is no clear. B creates a real independent r3.
        assert.deepEqual(await b.outcome(), { value:"ASTEPT-2", warning:false })
        await b.editor.fill(other)
        assert.equal(await b.quit(), true)
      }
      assert.deepEqual(h.commits, [2,3])
      const seen = b.reads.filter(r => r.key === r2)
      assert.ok(seen.length >= 2 && seen.every(r => r.body === (initial === "saved" ? first : undefined)))
      const cut = h.trace.indexOf("B begin -> 3")
      const read = "B GET " + r2.slice(-8) + " " + (initial === "saved" ? first : "absent")
      assert.ok(h.trace.indexOf(read) >= 0 && h.trace.indexOf(read) < cut && h.trace.lastIndexOf(read) > cut)
      assert.equal(h.versions.get(r2) ?? null, base)
      assert.equal(h.saved.get(r3)?.body, other)
      assert.equal(h.saved.get(r3)?.workspaceRevision, digest([identity, 3]))
      incoming.release()
      const accepted = await pendingA.response()
      assert.ok(accepted)
      assert.equal(accepted.status(), 200)
      const v2 = sourceVersion(latest)
      assert.equal((await accepted.json()).draftRevision, v2)
      assert.equal(await a.quit(), true)
      cleanup.release()
      if (pendingClear) {
        const refused = await pendingClear.response()
        assert.ok(refused)
        assert.equal(refused.status(), 409)
        const reply = await refused.json()
        assert.equal(reply.code, "studio_composer_draft_conflict")
        assert.equal(reply.draftRevision, v2)
        assert.deepEqual(reply.currentDraft, h.saved.get(r2))
      }
      await b.editor.or(b.page.getByRole("alert")).or(b.page.getByRole("dialog"))
        .or(b.page.getByRole("alertdialog")).first().waitFor()
      assert.equal(sourceVersion(latest), v2)
      assert.equal(h.saved.get(r3)?.body, other)
      await a.check()
      await b.check()
    } finally {
      incoming.release()
      cleanup.release()
    }
    await a.page.close()
    await b.page.close({ runBeforeUnload:false })
    const fresh = await h.start("restart")
    assert.equal(fresh.reads.length, 0)
    assert.equal(await fresh.editor.count(), 0)
    await fresh.resume.click()
    const prompt = fresh.page.getByRole("alert").or(fresh.page.getByRole("dialog")).or(fresh.page.getByRole("alertdialog"))
    await fresh.editor.or(prompt).first().waitFor()
    await fresh.check()
    const opened = await fresh.editor.isVisible() ? await fresh.editor.inputValue() : null
    const warned = await prompt.first().isVisible()
    t.diagnostic(JSON.stringify({ initial, opened, warned, reads:fresh.reads, trace:h.trace }))
    // Negative contract only. Do not prescribe a winner, button labels or conflict layout.
    assert.ok(warned, "Resume silently selected one version and hid the competing edit")
    assert.ok(fresh.reads.some(r => r.key === r2 && r.body === latest), "Resume must identify A's exact confirmed text")
    assert.ok(fresh.reads.some(r => r.key === r3 && r.body === other), "Resume must identify B's exact confirmed text")
    const retained = (text:string) => [2,3,4].some(r => {
      const d = h.saved.get(key(r))
      return d?.mode === "queue-edit" && d.workspaceRevision === digest([identity, r]) && d.body === text
    })
    assert.ok(retained(latest) && retained(other), "no alternative may be discarded without a decision")
    assert.deepEqual(h.commits, [2,3], "compare both texts before requesting another reservation")
    assert.equal(h.versions.has(key(4)), false)
    assert.equal(await fresh.editor.isEditable(), false)
    assert.equal(await fresh.page.getByRole("button", { name:EN["studio.core.save"], exact:true }).count(), 0)
    const choice = initial === "saved" ? 1 : 2
    const chosen = choice === 1 ? other : latest
    await fresh.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " " + choice, exact:true }).click()
    await fresh.page.getByRole("button", { name:EN["studio.core.save"], exact:true }).waitFor()
    await fresh.page.getByRole("alert").waitFor({ state:"detached" })
    assert.equal(await fresh.editor.isEditable(), true)
    assert.equal(await fresh.editor.inputValue(), chosen)
    assert.equal(await fresh.quit(), true)
    await fresh.check()
    await fresh.page.close()
    const again = await h.start("restart")
    await again.resume.click()
    assert.deepEqual(await again.outcome(), { value:chosen, warning:false }, "an explicit choice survives restart")
    assert.equal(await again.editor.isEditable(), true)
    assert.deepEqual(h.commits, [2,3,4,5])
    await again.check()
  })
}

async function twoLegacyEdits(t:TestContext, fault:"native-dual-lost" | "native-dual-uncertain" | "native-dual-race") {
  const h = await mount(t, fault)
  const identity = JSON.stringify(["waiting-edit-v1", "t", "u", "w", "a", "pqg_0", "pqr_b", "b", "ASTEPT-2", null])
  const key = (revision:number) => "a#queue-edit:" + digest([identity, revision])
  const other = "EDITAT-B"
  const confirmed = (revision:number, text:string) => {
    const draft = h.saved.get(key(revision))
    assert.ok(draft)
    assert.equal(draft.mode, "queue-edit")
    assert.equal(draft.workspaceRevision, digest([identity, revision]))
    assert.equal(draft.body, text)
    assert.equal(h.versions.get(key(revision)), revisionOf(draft))
    return revisionOf(draft)
  }

  // Recreate the legacy absent-source interleaving with real editor writes.
  const a = await h.start("A")
  await a.edit()
  const b = await h.start("B")
  const incoming = (r:import("@playwright/test").Request) => r.method() === "PATCH"
    && r.url().includes("/studio-ui-state") && r.postDataJSON().conversationId === key(2)
    && r.postDataJSON().composerDraft?.body === latest
  let release!:() => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await a.page.route("**/studio-ui-state**", async route => {
    if (incoming(route.request())) await gate
    await route.fallback()
  })
  try {
    const sent = a.page.waitForRequest(incoming)
    await a.editor.fill(latest)
    const pending = await sent
    assert.equal(pending.postDataJSON().expectedDraftRevision, null)
    await b.resume.click()
    assert.deepEqual(await b.outcome(), { value:"ASTEPT-2", warning:false })
    const read = "B GET " + key(2).slice(-8) + " absent"
    const cut = h.trace.indexOf("B begin -> 3")
    assert.ok(h.trace.indexOf(read) >= 0 && h.trace.indexOf(read) < cut && h.trace.lastIndexOf(read) > cut)
    await b.editor.fill(other)
    assert.equal(await b.quit(), true)
    confirmed(3, other)
    release()
    const reply = await pending.response()
    assert.ok(reply)
    assert.equal(reply.status(), 200)
    assert.equal((await reply.json()).draftRevision, confirmed(2, latest))
    assert.equal(await a.quit(), true)
    await a.check()
    await b.check()
  } finally {
    release()
  }
  assert.deepEqual(h.commits, [2,3])
  return { h, a, b, key, confirmed, other }
}

test("N154: interrupted upgrade of two confirmed edits must still offer both after restart", { timeout:45_000 }, async t => {
  const { h, a, b, key, confirmed, other } = await twoLegacyEdits(t, "native-dual-lost")
  await a.page.close()
  await b.page.close()

  // Closing the chooser cannot consume a reservation or change either confirmed copy.
  const before = h.trace.length
  const interrupted = await h.start("restart")
  await interrupted.resume.click()
  assert.deepEqual(await interrupted.outcome(), { value:other, warning:true })
  assert.ok(interrupted.reads.some(r => r.key === key(3) && r.body === other))
  assert.ok(interrupted.reads.some(r => r.key === key(2) && r.body === latest))
  assert.equal(await interrupted.editor.isEditable(), false)
  assert.deepEqual(h.commits, [2,3])
  assert.equal(h.hidden(), 0)
  assert.ok(h.trace.slice(before).every(line => line.startsWith("restart GET ")))
  confirmed(2, latest)
  confirmed(3, other)
  assert.equal(h.versions.has(key(4)), false)
  const afterLoss = [2,3,4].map(r => h.saved.get(key(r))?.body)
  await interrupted.page.close({ runBeforeUnload:false })

  const fresh = await h.start("restart")
  assert.equal(fresh.reads.length, 0)
  await fresh.resume.click()
  const opened = await fresh.outcome()
  t.diagnostic(JSON.stringify({ afterLoss, opened, reads:fresh.reads, commits:h.commits, trace:h.trace }))
  assert.ok(opened.warning, "Resume silently selected a single edit after the first upgrade reply was lost")
  assert.equal(await fresh.editor.isEditable(), false)
  assert.equal(await fresh.page.getByRole("alert").textContent(), EN["studio.queue.chooseEditEffect"])
  const alternatives = [opened.value, ...await fresh.page.locator("pre").allTextContents()]
  assert.ok(alternatives.includes(latest) && alternatives.includes(other), "both confirmed edits must be visible")
  for (const n of [1,2]) {
    assert.equal(await fresh.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " " + n, exact:true }).isVisible(), true)
  }
  assert.equal(await fresh.page.getByRole("button", { name:EN["studio.core.save"], exact:true }).count(), 0)
  await fresh.check()
  // Even the original fault (a truncated response after r4 is written) now
  // happens only after the person explicitly selects the older correction.
  assert.deepEqual(h.commits, [2,3])
  await fresh.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " 2", exact:true }).click()
  await fresh.page.getByText("unconfirmed", { exact:true }).waitFor()
  assert.deepEqual(await fresh.outcome(), { value:null, warning:true })
  assert.deepEqual(h.commits, [2,3,4])
  assert.equal(h.hidden(), 1)
  confirmed(4, latest)
  assert.equal(h.saved.has(key(3)), false)
  assert.ok(h.versions.get(key(3))?.startsWith("clear:"))
  await fresh.page.close({ runBeforeUnload:false })
  const reopened = await h.start("restart")
  await reopened.resume.click()
  assert.deepEqual(await reopened.outcome(), { value:latest, warning:false })
  assert.deepEqual(h.commits, [2,3,4,5])
  await reopened.check()
})

for (const changed of [2,3]) {
  test("N155: an unseen change to r" + changed + " before a choice blocks the reservation", { timeout:45_000 }, async t => {
    const { h, a, b, confirmed, other } = await twoLegacyEdits(t, "native-dual-race")
    const deciding = await h.start("restart")
    await deciding.resume.click()
    assert.deepEqual(await deciding.outcome(), { value:other, warning:true })
    const writer = changed === 2 ? a : b
    const newer = "NEWER-" + changed
    await writer.editor.fill(newer)
    assert.equal(await writer.quit(), true)
    const winningRevision = confirmed(changed, newer)
    const remaining = changed === 2 ? other : latest
    const untouched = confirmed(5 - changed, remaining)
    const before = h.trace.length
    await deciding.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " 1", exact:true }).click()
    await deciding.page.getByText("unconfirmed", { exact:true }).waitFor()
    assert.equal(await deciding.editor.isEditable(), false)
    assert.deepEqual(h.commits, [2,3])
    assert.ok(h.trace.slice(before).every(line => line.startsWith("restart GET ")))
    assert.ok(deciding.reads.some(r => r.body === newer))
    assert.equal(await deciding.quit(), true)
    assert.equal(confirmed(changed, newer), winningRevision)
    assert.equal(confirmed(5 - changed, remaining), untouched)
    await deciding.check()
    await deciding.page.close()
    const reopened = await h.start("restart")
    await reopened.resume.click()
    const state = await reopened.outcome()
    assert.equal(state.warning, true)
    const shown = [state.value, ...await reopened.page.locator("pre").allTextContents()]
    assert.ok(shown.includes(newer) && shown.includes(remaining))
    assert.deepEqual(h.commits, [2,3])
  })
}

test("N155: a lost answer to a choice cannot advance the reservation", { timeout:45_000 }, async t => {
  const { h, confirmed, other } = await twoLegacyEdits(t, "native-dual-uncertain")
  const deciding = await h.start("restart")
  await deciding.resume.click()
  assert.deepEqual(await deciding.outcome(), { value:other, warning:true })
  await deciding.page.getByRole("button", { name:EN["studio.artifacts.chooseFrame"] + " 1", exact:true }).click()
  await deciding.page.getByText("unconfirmed", { exact:true }).waitFor()
  assert.equal(h.hidden(), 1)
  assert.equal(await deciding.editor.isEditable(), false)
  assert.deepEqual(h.commits, [2,3])
  confirmed(2, latest)
  confirmed(3, other)
  await deciding.check()
  await deciding.page.close()
  const reopened = await h.start("restart")
  await reopened.resume.click()
  assert.deepEqual(await reopened.outcome(), { value:other, warning:true })
  assert.equal(await reopened.page.locator("pre").textContent(), latest)
  assert.deepEqual(h.commits, [2,3])
})
