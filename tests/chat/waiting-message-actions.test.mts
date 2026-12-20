import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../../lib/localization/bundles/enStudio.ts"
import { QUEUE_CHANGE_KEYS, QUEUE_CHANGE_MESSAGES } from "../../lib/localization/bundles/queueChanges.ts"
import {
  resolveAgentChatHeldRunQueueDelivery,
  resolveAgentChatFailedRunHeldMessages,
} from "../../app/studio/_components/containers/agentChatHeldRunQueueDelivery.ts"
import type { StudioChatRunPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"

test("all 17 Studio bundles expose the waiting message controls and warning", async () => {
  assert.equal(Object.keys(QUEUE_CHANGE_MESSAGES).length, 17)
  for (const [locale, messages] of Object.entries(QUEUE_CHANGE_MESSAGES)) {
    const bundle = await import(`../../lib/localization/bundles/${locale}Studio.ts`)
    const name = Object.keys(bundle).find(key => key.startsWith("CODEVALANCHE_STUDIO_MESSAGES_"))
    assert.ok(name, locale)
    for (const key of QUEUE_CHANGE_KEYS) {
      assert.ok(messages[key].trim())
      assert.equal(bundle[name][key], messages[key], locale + " " + key)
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
    codevalancheRouteRequest: "export const CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000, requestCodevalancheRoute=fetch",
    codevalancheStudioLocalization: "export const translateCodevalancheStudio=k=>globalThis.messages[k]??k",
    CodevalancheStudioChatTimeline: "export const ChatMessage=({body})=>body",
    codevalancheStudioChatPanelModel: "export const buildChatMessageAttachments=({attachments})=>attachments",
    useCodevalancheSession: "export const useCodevalancheSessionSelector=()=>false",
    codevalancheAccountEntryClient: "export const requestCodevalancheAccountEntry=()=>{}",
  }
  const result = await build({
    bundle: true, write: false, platform: "browser", jsx: "automatic",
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
      import { projectQueueSnapshotToPrompts } from "./app/studio/_components/containers/agentChatQueueClientModel"
      import { CodevalancheStudioQueuedMessageBubblesView as Bubbles } from "./app/studio/_components/CodevalancheStudioMidRunMessage"
      function App(){
        const [rows,setRows] = useState([])
        const [warning,warn] = useState(false)
        const [conversationId,switchTo] = useState("a")
        const q = useAgentChatQueueAuthority({workspaceId:"w",conversationId,applySnapshot:s=>setRows(projectQueueSnapshotToPrompts(s))})
        return <><input id="composer" defaultValue="unsent" />
          <button onClick={()=>{setRows([]);switchTo("b")}}>Switch</button>
          {warning && <span role="alert">refused</span>}
          <Bubbles input={{ conversationId, queuedPrompts:rows, renderWaitingMessageActions:row=>
            <WaitingMessageActions key={conversationId+row.queueRowId} row={row} change={q.changeWaitingMessage} warn={()=>warn(true)}/> }}/>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
    ` },
  })
  return result.outputFiles[0]!.text
}

test("waiting bubble reserves before typing, saves or cancels in place, withdraws once and warns when departure won", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  const row = { rowId: "pqr_one", revision: 1, payload: { id: "one", body: "hello", attachments: [], modelId: "model" } }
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
