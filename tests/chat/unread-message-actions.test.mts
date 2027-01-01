import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { createAgentChatUnreadMessages, leaveQueuedPromptInItsBox } from "../../app/studio/_components/containers/agentChatUnreadMessages.ts"
import { textsByLanguage } from "../helpers/localizedTexts.mts"

type Ports = Parameters<typeof createAgentChatUnreadMessages>[0]
const SENT = { runId: "run", messageId: "m1", body: "also this" }
const RETURNED = { id: "p1", body: "also this", queueRowId: "pqr_1", queueRowRevision: 3,
  queueDelivery: { state: "paused", held: true, returnedMessageId: "desktop-run-steer:run:m1" } }
const WAITING = { id: "p2", body: "later", queueRowId: "pqr_2", queueRowRevision: 1 }

function scene(over: Partial<Record<keyof Ports, unknown>> = {}) {
  const did: string[] = []
  const controls = createAgentChatUnreadMessages({
    liveRunId: "run",
    request: async (message: typeof SENT, action: string) => { did.push(`${action}:${message.runId}:${message.messageId}`); return "done" },
    readRows: () => [WAITING, RETURNED],
    refreshRows: async () => { did.push("refresh") },
    steerRow: async (id: string) => { did.push(`steer:${id}`); return true },
    removeRow: async (row: { queueRowId: string }) => { did.push(`remove:${row.queueRowId}`); return true },
    boxHasOwnFiles: () => false,
    putInBox: (row: { id: string }) => { did.push(`box:${row.id}`) },
    leaveInItsBox: (row: { id: string }) => { did.push(`left:${row.id}`) },
    isCurrent: () => true,
    warn: () => { did.push("warn") },
    ...over,
  } as unknown as Ports)
  return { did, controls }
}

test("the X brings a sent message back to the box, out of the queue first", async () => {
  const { did, controls } = scene()
  await controls.takeBack(SENT)
  assert.deepEqual(did, ["take_back:run:m1", "refresh", "remove:pqr_1", "box:p1"])
})

test("an annotation keeps its element data in its row, never in the box", async () => {
  const body = 'make it blue\n\n[1] h1 "Hi"\n- route: /\n- selector: main > h1\n- rect: x=1, y=2, width=6, height=7\n- element: <h1>\n- text: Hi'
  const { did, controls } = scene({ readRows: () => [{ ...WAITING, body }] })
  assert.equal(await controls.takeRowBack({ ...WAITING, body } as never), false)
  assert.deepEqual(did, [])
})

test("a message the agent has read meanwhile stays as sent, without an error", async () => {
  for (const act of ["takeBack", "sendNow"] as const) {
    const { did, controls } = scene({ request: async () => "refused" })
    await controls[act](SENT)
    assert.deepEqual(did, [])
  }
})

test("a lost answer changes nothing on screen and says so", async () => {
  for (const act of ["takeBack", "sendNow"] as const) {
    const { did, controls } = scene({ request: async () => "failed" })
    await controls[act](SENT)
    assert.deepEqual(did, ["warn"])
  }
})

test("a returned message waits in the queue when the box has files or another conversation is open", async () => {
  for (const over of [{ boxHasOwnFiles: () => true }, { isCurrent: () => false }]) {
    const { did, controls } = scene(over)
    await controls.takeBack(SENT)
    assert.deepEqual(did, ["take_back:run:m1", "refresh"])
  }
})

test("a row the queue did not let go never reaches the box, where it could be sent twice", async () => {
  const { did, controls } = scene({ removeRow: async () => false })
  assert.equal(await controls.takeRowBack(WAITING as never), true)
  assert.deepEqual(did, ["warn"])
  const changed = scene()
  assert.equal(await changed.controls.takeRowBack({ ...WAITING, queueRowRevision: 9 } as never), true)
  assert.deepEqual(changed.did, ["warn"])
})

test("a conversation left while its row comes out keeps the words in its own box", async () => {
  let current = true
  const { did, controls } = scene({ isCurrent: () => current, removeRow: async () => { current = false; return true } })
  await controls.takeRowBack(WAITING as never)
  assert.deepEqual(did, ["left:p2"])

  const actions: { type: string; prompt?: string }[] = [], saved: { body: string }[] = []
  leaveQueuedPromptInItsBox({ ...WAITING, attachments: [{ localId: "a" }], attachmentBatchId: "b" } as never,
    { words: "typed since", dispatch: (action) => { actions.push(action as never) }, save: (draft) => { saved.push(draft) } })
  assert.equal(actions.find(({ type }) => type === "chat/setPrompt")?.prompt, "later\n\ntyped since")
  assert.deepEqual(saved, [{ body: "later\n\ntyped since", references: [], attachments: [{ localId: "a" }], attachmentBatchId: "b", pendingAdmissionKey: undefined }])
})

test("Send now on a waiting row reaches the running agent under the row's own identity", async () => {
  const { did, controls } = scene()
  await controls.sendRowNow(WAITING as never)
  assert.deepEqual(did, ["steer:p2", "send_now:run:p2"])
  const refused = scene({ steerRow: async () => false })
  await refused.controls.sendRowNow(WAITING as never)
  assert.deepEqual(refused.did, [], "still in the queue: nothing to hurry")
})

test("both controls are named in every language", () => {
  for (const [locale, messages] of Object.entries(textsByLanguage("studio.midRun."))) {
    for (const key of ["studio.midRun.sendNow", "studio.midRun.takeBack"]) assert.ok(messages[key]?.trim(), `${locale} ${key}`)
  }
})

test("a waiting row shows Send now and the X; Edit and Withdraw are gone, and one press acts once", async t => {
  const stubs: Record<string, string> = {
    codevalancheStudioLocalization: "export const translateCodevalancheStudio=k=>k",
    CodevalancheStudioMidRunMessage: "import {createContext} from 'react';export const CodevalancheStudioMidRunQuietContext=createContext(false)",
  }
  const { outputFiles } = await build({
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "boundaries", setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path }) => {
        const key = path.split("/").pop()!.replace(/\.tsx?$/, "")
        if (Object.hasOwn(stubs, key)) return { path: key, namespace: "boundary" }
      })
      build.onLoad({ filter: /.*/, namespace: "boundary" }, ({ path }) => ({ contents: stubs[path], resolveDir: process.cwd() }))
    } }],
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client"
      import { WaitingMessageActions } from "./app/studio/_components/WaitingMessageActions"
      import { UnreadMessageContext, UnreadSentMessageActions } from "./app/studio/_components/UnreadMessageActions"
      window.did = []
      const later = name => async () => { window.did.push(name); await new Promise(done => setTimeout(done, 100)); return name !== "row-back-files" }
      const controls = { liveRunId:"run", sendNow:later("sent-now"), takeBack:later("sent-back"), sendRowNow:later("row-now"), takeRowBack:later("row-back") }
      const row = { id:"p", body:"words", queueRowId:"r", queueRowRevision:1, attachments:[] }
      const change = async command => { window.did.push(command.kind); return true }
      const Row = ({ id, value, over }) => <div id={id}><UnreadMessageContext.Provider value={value}>
        <WaitingMessageActions row={{ ...row, ...over }} change={change} warn={() => {}} /></UnreadMessageContext.Provider></div>
      createRoot(document.getElementById("root")).render(<>
        <Row id="waiting" value={controls} />
        <Row id="files" value={controls} over={{ attachments:[{ localId:"a" }] }} />
        <Row id="only-files" value={controls} over={{ body:"", attachments:[{ localId:"a" }] }} />
        <Row id="other-agent" value={{ ...controls, liveRunId:null }} />
        <Row id="held" value={controls} over={{ queueDelivery:{ state:"paused", held:true } }} />
        <Row id="busy-box" value={{ ...controls, takeRowBack:later("row-back-files") }} />
        <UnreadMessageContext.Provider value={controls}>
          <div id="sent"><UnreadSentMessageActions message={{ runId:"run", messageId:"m", body:"x" }} /></div>
          <div id="old-run"><UnreadSentMessageActions message={{ runId:"before", messageId:"m", body:"x" }} /></div>
        </UnreadMessageContext.Provider></>)` },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: outputFiles[0]!.text })
  const NOW = "studio.midRun.sendNow", BACK = "studio.midRun.takeBack"
  const names = (id: string) => page.locator(`#${id} button`).evaluateAll(all => all.map(one => one.getAttribute("aria-label") ?? one.textContent))
  await page.locator("#sent button").first().waitFor()
  assert.deepEqual(await names("waiting"), [NOW, BACK])
  assert.deepEqual(await names("files"), [NOW, BACK], "a message goes with its files")
  assert.deepEqual(await names("only-files"), [BACK])
  assert.deepEqual(await names("other-agent"), [BACK])
  assert.deepEqual(await names("held"), ["studio.midRun.edit"])
  assert.deepEqual(await names("sent"), [NOW, BACK])
  assert.deepEqual(await names("old-run"), [])
  await page.locator("#sent button").first().evaluate((one: HTMLElement) => { one.click(); one.click() })
  await page.waitForFunction(() => (window as unknown as { did: string[] }).did.includes("sent-now"))
  await page.locator("#sent [aria-busy=false]").waitFor()
  await page.locator("#waiting button").last().click()
  await page.waitForFunction(() => (window as unknown as { did: string[] }).did.includes("row-back"))
  await page.locator("#waiting [aria-busy=false]").waitFor()
  assert.deepEqual(await page.evaluate("window.did"), ["sent-now", "row-back"])
  // The box has its own files: the row opens for editing where it stands.
  await page.locator("#busy-box button").last().click()
  await page.locator("#busy-box textarea").waitFor()
  assert.deepEqual(await page.evaluate("window.did"), ["sent-now", "row-back", "row-back-files", "begin_edit"])
})
