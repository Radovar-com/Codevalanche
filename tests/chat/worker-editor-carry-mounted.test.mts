import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { Page } from "@playwright/test"
import { browser, Engine, open, editor, pass, workerId, WORKSPACE, CONVERSATION, RUNS, WORDS } from "../_helpers/parallelComposerWindow.mts"

const boxFor = (page: Page, id: string) => page.locator(`[data-codevalanche-chat-conversation="${id}"]`).locator(editor(page))
const savedBody = (page: Page, id: string) => page.evaluate(key => (window as any).__savedBody(key), id)

async function visitMain(page: Page, conversationId: string, worker: string | null = null) {
  await page.evaluate(view => {
    const { workspaceId, conversationId } = view
    history.replaceState(null, "", "/studio?" + new URLSearchParams({ workspaceId, conversationId }))
    ;(window as any).__show(view)
  }, { workspaceId: WORKSPACE, conversationId, entries: [], worker })
  await boxFor(page, conversationId).waitFor({ state: "attached" })
  await pass(page, 1)
}

async function openWithWorker(t: TestContext) {
  const engine = new Engine(), context = await browser!.newContext({ viewport: { width: 1280, height: 900 } })
  t.after(() => context.close())
  await context.route("**/*", route => route.abort())
  const page = await open(t, engine, context)
  await visitMain(page, CONVERSATION, workerId)
  await page.waitForFunction(() => (window as any).__workerPanel?.nativePermissionPolicyReady && (window as any).__workerPanel.chatModelsStatus !== "loading")
  await page.evaluate(() => (window as any).__workerPanel.onSelectNativePermission({ contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }))
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000))
  assert.equal(await boxFor(page, CONVERSATION).inputValue(), "")
  return { page, engine, worker: boxFor(page, workerId) }
}

for (const sent of [false, true]) {
  test(`worker editor keeps ${sent ? "sent" : "unsent"} words out of the reopened main chat`, { timeout: 60_000 }, async t => {
    const { page, engine, worker } = await openWithWorker(t)
    await worker.fill(WORDS)
    if (sent) {
      await worker.press("Enter")
      await page.clock.runFor(250)
      await engine.seen(request => request.path === RUNS && request.method === "POST")
    }
    await pass(page, 1)
    const expected = sent ? "" : WORDS
    assert.equal(await worker.inputValue(), expected)
    assert.equal(await savedBody(page, workerId), expected)
    assert.equal(await boxFor(page, CONVERSATION).inputValue(), "")
    assert.deepEqual(engine.requests.filter(r => r.path === RUNS && r.method === "POST")
      .map(r => [r.body?.workspace.conversationId, r.body?.acceptedPrompt]), sent ? [[workerId, WORDS]] : [])
    await visitMain(page, "other-fixture")
    await visitMain(page, CONVERSATION)
    assert.deepEqual({
      visible: await boxFor(page, CONVERSATION).inputValue(),
      main: await savedBody(page, CONVERSATION),
      worker: await savedBody(page, workerId),
    }, { visible: "", main: "", worker: expected })
  })
}

test("worker editor leaves an in-flight main chat edit intact", { timeout: 60_000 }, async t => {
  const { page, worker } = await openWithWorker(t)
  const destination = "next-fixture"
  await page.evaluate(search => history.replaceState(null, "", search), `?workspaceId=${WORKSPACE}&conversationId=${destination}`)
  await boxFor(page, CONVERSATION).fill("Main note")
  await worker.fill(WORDS)
  await pass(page, 1)
  assert.equal(await savedBody(page, workerId), WORDS)
  await visitMain(page, destination)
  assert.equal(await boxFor(page, destination).inputValue(), "Main note")
  assert.equal(await savedBody(page, workerId), WORDS)
})
