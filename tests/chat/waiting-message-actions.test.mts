import { localizedTexts, textsByLanguage } from "../helpers/localizedTexts.mts"
import { storedQueueRow } from "../_helpers/storedQueueRow.mts"
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../helpers/localizedTexts.mts"
const QUEUE_CHANGE_KEYS = ["studio.queue.withdraw", "studio.queue.editing", "studio.queue.changeUnconfirmed"] as const
const QUEUE_CHANGE_MESSAGES = textsByLanguage("studio.queue.")
import {
  resolveAgentChatHeldRunQueueDelivery,
  resolveAgentChatFailedRunHeldMessages,
} from "../../app/studio/_components/containers/agentChatHeldRunQueueDelivery.ts"
import type { StudioChatRunPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"

test("all 17 Studio bundles expose the waiting message controls and warning", async () => {
  assert.ok(Object.keys(QUEUE_CHANGE_MESSAGES).length >= 18)
  for (const [locale, messages] of Object.entries(QUEUE_CHANGE_MESSAGES)) {
    for (const key of QUEUE_CHANGE_KEYS) {
      assert.ok(messages[key].trim(), locale + " " + key)
    }
  }
})

test("a reserved head blocks automatic steering and the resume after a failed run", () => {
  const head = { id: "p", body: "old", modelId: "model", attachments: [] } as unknown as StudioChatRunPromptDraft
  const input = {
    isRunningAgent: true, runId: "run", runningModelId: "model", backgroundWorkState: "held",
    followUpBehavior: "steer" as const, steerSupported: true, attempted: new Set<string>(),
  }
  const editing = { ...head, queueEditing: true }
  assert.ok(resolveAgentChatHeldRunQueueDelivery({ ...input, queuedPrompts: [head] }))
  assert.equal(resolveAgentChatHeldRunQueueDelivery({ ...input, queuedPrompts: [editing, head] }), null)
  const failed = { ...editing, queueDelivery: { state: "paused", pauseReason: "previous_failed" } as const }
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...input, queuedPrompts: [failed] }), null)
})

// Mount the actual transcript rows, authority hook, projection and intent serializer.
// Only the transport and unrelated transcript/session dependencies are stood in.
async function bundle() {
  const stubs = {
    codevalancheRouteRequest: "export const CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000, requestCodevalancheRoute=fetch, codevalancheRouteFetchWithin=()=>fetch",
    codevalancheStudioLocalization: "export const translateCodevalancheStudio=k=>globalThis.messages[k]??k",
    CodevalancheStudioChatTimeline: "export const ChatMessage=({body})=>body",
    codevalancheStudioChatPanelModel: "export const buildChatMessageAttachments=({attachments})=>attachments",
    useCodevalancheSession: "export const useCodevalancheSessionSelector=()=>false",
    codevalancheAccountEntryClient: "export const requestCodevalancheAccountEntry=()=>{}",
  }
  const result = await build({
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [{
      name: "test-boundaries",
      setup(build) {
        build.onResolve({ filter: /.*/ }, ({ path }) => {
          const key = path.split("/").pop()!.replace(/\.tsx?$/, "")
          if (Object.hasOwn(stubs, key)) return { path: key, namespace: "boundary" }
        })
        build.onLoad({ filter: /.*/, namespace: "boundary" }, ({ path }) => ({ contents: stubs[path as keyof typeof stubs] }))
      },
    }],
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { WaitingMessageActions } from "./app/studio/_components/WaitingMessageActions"
      import { useAgentChatQueueAuthority } from "./app/studio/_components/containers/agentChatQueueAuthorityHook"
      import { projectQueueSnapshotToRunPrompts } from "./app/studio/_components/containers/agentChatQueueClientModel"
      import { CodevalancheStudioQueuedMessageBubblesView as Bubbles } from "./app/studio/_components/CodevalancheStudioMidRunMessage"
      function App(){
        const [rows,setRows] = useState([])
        const [warning,warn] = useState(false)
        const [conversationId,switchTo] = useState("a")
        const q = useAgentChatQueueAuthority({workspaceId:"w",conversationId,applySnapshot:s=>setRows(projectQueueSnapshotToRunPrompts(s))})
        return <><input id="composer" defaultValue="unsent" />
          <button onClick={()=>{setRows([]);switchTo("b")}}>Switch</button>
          {warning && <span role="alert">refused</span>}
          <Bubbles input={{ conversationId, queuedPrompts:rows,
            onRetryQueuedPrompt(){}, onRemoveQueuedPrompt(){}, onMoveQueuedPrompt(){}, onMakeQueuedPromptNext(){},
            onEditQueuedPrompt:id=>{ document.getElementById("composer").value = rows.find(row=>row.id===id).body },
            renderWaitingMessageActions:row=>
            <WaitingMessageActions key={conversationId+row.queueRowId} row={row} change={q.changeWaitingMessage} warn={()=>warn(true)}/> }}/>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
    ` },
  })
  return result.outputFiles[0]!.text
}

// The existing fixture mounts the real queue authority and a row without a draft store.
for (const outcome of ["lost", "refused"] as const) {
  test("a " + outcome + " reservation reply cannot advance revision two twice", async t => {
    const browser = await chromium.launch({ headless:true })
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const row = storedQueueRow({ rowId:"pqr_one", revision:2, editing:true,
      payload:{ id:"one", body:"ASTEPT-2", attachments:[], modelId:"model" } })
    const snapshot = { workspaceId:"w", conversationId:"a", sequence:21, queueGeneration:"pqg_0",
      rows:[row], claims:[], steering:[], dispatchPaused:true, dispatchPauseReason:"stopped" }
    const commands: Record<string, unknown>[] = []
    await page.route("**/*", async route => {
      const request = route.request()
      if (request.isNavigationRequest()) return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
      assert.match(request.url(), /prompt-queue/)
      if (request.method() === "POST") {
        const cmd = request.postDataJSON()
        commands.push(cmd)
        if (outcome === "refused") return route.fulfill({ status:409, json:{ ok:false, reason:"stale_row_revision", snapshot } })
        if (commands.length === 1) {
          row.revision++
          snapshot.sequence++
          // The transaction committed. Its receipt was truncated in transit.
          return route.fulfill({ status:200, contentType:"application/json", body:"{" })
        }
        assert.deepEqual(cmd, commands[0], "the server replays only the same receipt")
      }
      return route.fulfill({ json:{ ok:true, snapshot } })
    })
    const content = await bundle()
    await page.goto("http://localhost/")
    await page.evaluate(m => { Object.assign(globalThis, { messages:m }) }, EN)
    await page.addScriptTag({ content })
    const editor = page.getByRole("textbox", { name:EN["studio.midRun.edit"] })
    await page.getByRole("button", { name:EN["studio.midRun.edit"], exact:true }).click()
    if (outcome === "lost") {
      await editor.waitFor()
      assert.equal(await editor.inputValue(), "ASTEPT-2")
      assert.equal(row.revision, 3)
      assert.equal(commands.length, 2)
      assert.deepEqual(commands[0], commands[1])
    } else {
      await page.getByRole("alert").waitFor()
      assert.equal(await editor.count(), 0)
      assert.equal(row.revision, 2)
      assert.equal(commands.length, 1)
    }
    assert.equal(commands[0].kind, "begin_edit")
    assert.equal(commands[0].expectedRowRevision, 2)
    assert.equal(commands[0].expectedSequence, 21)
    assert.ok(commands[0].idempotencyKey)
    assert.equal(snapshot.dispatchPaused, true)
    assert.deepEqual(errors, [])
  })
}

test("waiting bubble reserves before typing, saves or cancels in place, withdraws once and warns when departure won", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  const row = storedQueueRow({ rowId: "pqr_one", revision: 1, payload: { id: "one", body: "hello", attachments: [], modelId: "model" } })
  const base = { workspaceId: "w", conversationId: "a", sequence: 1, queueGeneration: "pqg_0", rows: [row], claims: [], steering: [] }
  let snapshot: unknown = base
  const requests: Record<string, unknown>[] = []
  let release: ((ok: boolean) => void) | undefined
  await page.route("**/*", async route => {
    const request = route.request()
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    assert.match(request.url(), /prompt-queue/)
    if (new URL(request.url()).searchParams.get("conversationId") === "b") {
      const other = { ...row, rowId: "pqr_other", payload: { ...row.payload, body: "different conversation" } }
      return route.fulfill({ json: { ok: true, snapshot: { ...base, conversationId: "b", rows: [other] } } })
    }
    let ok = true
    if (request.method() === "POST") {
      requests.push(request.postDataJSON())
      ok = await new Promise<boolean>(resolve => { release = resolve })
    }
    await route.fulfill({ status: ok ? 200 : 409, json: { ok, snapshot, ...(!ok && { reason: "stale_sequence" }) } })
  })
  const content = await bundle()
  await page.goto("http://localhost/")
  await page.evaluate(m => { Object.assign(globalThis, { messages: m }) }, EN)
  await page.addScriptTag({ content })
  const edit = page.getByRole("button", { name: EN["studio.midRun.edit"], exact: true })
  const editor = page.getByRole("textbox", { name: EN["studio.midRun.edit"] })
  const check = async (kind: string, revision: number, next: unknown, ok = true) => {
    await tWait(() => Boolean(release))
    const { conversationId, rowId, expectedRowRevision, kind: sent } = requests.at(-1)!
    assert.deepEqual([conversationId, rowId, expectedRowRevision, sent], ["a", "pqr_one", revision, kind])
    snapshot = next
    release!(ok)
    release = undefined
  }
  await edit.waitFor()
  await edit.evaluate(button => { (button as HTMLElement).click(); (button as HTMLElement).click() })
  await tWait(() => Boolean(release))
  assert.equal(await editor.count(), 0)
  const reserved = { ...base, sequence: 2, rows: [{ ...row, editing: true, revision: 2 }] }
  await check("begin_edit", 1, reserved)
  await editor.fill("corrected")
  await page.getByRole("button", { name: EN["studio.core.save"], exact: true }).click()
  const corrected = { ...row, revision: 3, payload: { ...row.payload, body: "corrected" } }
  await check("save_edit", 2, { ...base, sequence: 3, rows: [corrected] })
  assert.equal(requests.at(-1)!.payload, "corrected")
  await edit.click()
  await check("begin_edit", 3, { ...base, sequence: 4, rows: [{ ...corrected, revision: 4, editing: true }] })
  await editor.waitFor()
  assert.equal(await editor.inputValue(), "corrected")
  await editor.fill("discard me")
  await page.getByRole("button", { name: EN["studio.core.cancel"], exact: true }).click()
  await check("cancel_edit", 4, { ...base, sequence: 5, rows: [{ ...corrected, revision: 5 }] })
  await page.getByRole("button", { name: EN["studio.queue.withdraw"] }).click()
  await check("remove", 5, { ...base, sequence: 6, rows: [] })
  await edit.waitFor({ state: "detached" })
  assert.equal(requests.length, 5)
  assert.equal(await page.locator("#composer").inputValue(), "unsent")
  snapshot = base
  await page.reload()
  await page.evaluate(m => { Object.assign(globalThis, { messages: m }) }, EN)
  await page.addScriptTag({ content })
  await edit.click()
  await check("begin_edit", 1, { ...base, sequence: 2, rows: [] }, false)
  await page.getByRole("alert").waitFor()
  assert.equal(await editor.count(), 0)
  assert.equal(requests.length, 6)
  // A reload sees the durable reservation. Reopening claims a new revision.
  snapshot = { ...reserved, dispatchPaused: true, dispatchPauseReason: "stopped" }
  await page.reload()
  await page.evaluate(m => { Object.assign(globalThis, { messages: m }) }, EN)
  await page.addScriptTag({ content })
  await page.getByText(EN["studio.queue.editing"]).waitFor()
  await edit.click()
  await tWait(() => Boolean(release))
  await page.getByRole("button", { name: "Switch" }).click()
  await page.getByText("different conversation").waitFor()
  const completed = page.waitForResponse(r => r.request().method() === "POST")
  await check("begin_edit", 2, { ...reserved, sequence: 3, rows: [{ ...row, revision: 3, editing: true }] })
  await (await completed).finished()
  assert.equal(await editor.count(), 0)
  assert.equal(await page.getByTestId("codevalanche-queued-message").count(), 1)
  assert.equal(await page.getByText("different conversation").count(), 1)
  assert.equal(await page.locator("#composer").inputValue(), "unsent")
  assert.equal(requests.length, 7)
  assert.deepEqual(errors, [])
})

async function tWait(predicate: () => boolean) {
  const deadline = Date.now() + 5000
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(predicate())
}

test("a message waiting on Automatic is shown with its words and Edit, like one waiting on a named model", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const automatic = { kind: "agent_default", connectionId: "one", driverId: "anthropic-cli", harnessId: "claude-code" }
  const row = (id: string, model: object) => storedQueueRow({ rowId: `pqr_${id}`, revision: 1, payload: { id, body: `${id} words`, attachments: [], ...model } })
  const snapshot = { workspaceId: "w", conversationId: "a", sequence: 2, queueGeneration: "pqg_0", claims: [], steering: [],
    rows: [row("automatic", { modelChoice: automatic, reasoningEffort: null }), row("named", { modelId: "model" })] }
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    : route.fulfill({ json: { ok: true, snapshot } }))
  const content = await bundle()
  await page.goto("http://localhost/")
  await page.evaluate(m => { Object.assign(globalThis, { messages: m }) }, EN)
  await page.addScriptTag({ content })
  await page.getByText("named words").waitFor()
  assert.equal(await page.getByText("automatic words").count(), 1)
  assert.equal(await page.getByRole("button", { name: EN["studio.midRun.edit"], exact: true }).count(), 2)
})

test("a message held by Stop is edited in its own bubble: what the person was writing in the box stays, saved or cancelled", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  let sequence = 1
  let row: Record<string, any> = { rowId: "pqr_b", revision: 1, held: true, payload: { id: "b", body: "message B", modelId: "model",
    attachments: [{ localId: "f", id: "file-B", fileName: "B.txt", status: "ready" }] } }
  const sent: Record<string, any>[] = []
  // The queue as the engine keeps it: reserve, then change the words or let the row go, files untouched.
  await page.route("**/*", async route => {
    const request = route.request()
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (request.method() === "POST") {
      const intent = request.postDataJSON()
      sent.push(intent)
      assert.equal(intent.expectedRowRevision, row.revision)
      const { editing: _editing, ...released } = row
      row = { ...released, revision: row.revision + 1, ...(intent.kind === "begin_edit" ? { editing: true } : {}),
        payload: intent.kind === "save_edit" ? { ...row.payload, body: intent.payload } : row.payload }
      sequence += 1
    }
    await route.fulfill({ json: { ok: true, snapshot: { workspaceId: "w", conversationId: "a", sequence, queueGeneration: "pqg_0",
      dispatchPaused: true, dispatchPauseReason: "stopped", rows: [storedQueueRow(row as Parameters<typeof storedQueueRow>[0])], claims: [], steering: [] } } })
  })
  const content = await bundle()
  await page.goto("http://localhost/")
  await page.evaluate(m => { Object.assign(globalThis, { messages: m }) }, EN)
  await page.addScriptTag({ content })
  const button = (key: keyof typeof EN) => page.getByRole("button", { name: EN[key], exact: true })
  const editor = page.getByRole("textbox", { name: EN["studio.midRun.edit"] })
  const box = page.locator("#composer")
  await box.fill("draft C, not sent yet")

  // Beside Edit the held message still has Retry and its menu with Delete, and one way to give it up, not two.
  await button("studio.midRun.edit").waitFor()
  assert.equal(await button("studio.core.retry").count(), 1)
  assert.equal(await button("studio.queue.withdraw").count(), 0)
  await page.getByTestId("codevalanche-mid-run-message-menu-trigger").click()
  await page.getByTestId("codevalanche-mid-run-message-menu-delete").waitFor()
  await page.keyboard.press("Escape")

  await button("studio.midRun.edit").click()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), "message B")
  assert.equal(await box.inputValue(), "draft C, not sent yet")
  assert.equal(await button("studio.core.retry").count(), 0, "it cannot be started while it is being changed")
  assert.equal(await page.getByTestId("codevalanche-mid-run-message-menu-trigger").count(), 0)
  await editor.fill("thrown away")
  await button("studio.core.cancel").click()
  await editor.waitFor({ state: "detached" })
  assert.equal(row.payload.body, "message B")

  await button("studio.midRun.edit").click()
  await editor.fill("message B, corrected")
  await button("studio.core.save").click()
  await editor.waitFor({ state: "detached" })
  await page.getByText("message B, corrected").waitFor()
  assert.deepEqual(row.payload.attachments.map((file: { id: string }) => file.id), ["file-B"])
  assert.equal(await button("studio.core.retry").count(), 1, "still held: only the person starts it")
  assert.deepEqual(sent.map(intent => intent.kind), ["begin_edit", "cancel_edit", "begin_edit", "save_edit"])
  assert.equal(await box.inputValue(), "draft C, not sent yet")
})
