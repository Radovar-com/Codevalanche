import assert from "node:assert/strict"
import test from "node:test"
import type { Page } from "@playwright/test"
import { browser, Engine, open, editor, show, pass, CONVERSATION, RUNS, QUEUE, type Json } from "../_helpers/parallelComposerWindow.mts"

const CASE = { timeout: 60_000 }
const turnOver = (page: Page) => page.waitForFunction(() => (window as any).__panel.desktopAgentProjection?.status === "finished")

const fixRequest = "Fix the failing checks of pull request 7."
const ownWords = "A thought still in progress"
const otherWords = "Work in the other conversation"
const fixStarts = (engine: Engine) => engine.requests.filter(r => r.path === RUNS && r.method === "POST")
const sendButton = (page: Page) => page.getByTestId("codevalanche-composer-send-slot").locator('button[type="submit"]')

async function checkComposer(page: Page, engine: Engine, id: string, body: string, withFile: boolean) {
  const expected = { body, files: withFile ? ["att_fixture"] : [] }
  const state = await page.evaluate(id => {
    const panel = (window as any).__panel, saved = (window as any).__readDraft(id)
    return {
      files: panel.pendingAttachments.map((file: Json) => [file.id, file.status]),
      local: { body: saved?.body, files: saved?.attachments.map((file: Json) => file.id) },
    }
  }, id)
  const durable = [...engine.drafts].find(([key]) => key.endsWith("/studio-ui-state" + id))?.[1]
  assert.equal(await editor(page).inputValue(), body)
  assert.deepEqual(state.files, expected.files.map(file => [file, "ready"]))
  assert.deepEqual(state.local, expected)
  assert.deepEqual({ body: durable?.body, files: (durable?.attachments ?? []).map((file: Json) => file.id) }, expected)
  assert.ok(await sendButton(page).isVisible())
  assert.ok(await sendButton(page).isEnabled())
}

for (const refused of [false, true]) {
  for (const [scenario, navigate, withFile, running] of [
    ["keeps the open draft", false, false, false],
    ["keeps both drafts when navigating to the watched conversation", true, false, false],
    ["leaves the pending file for the person's own Send", false, true, false],
    ["queues only its own words during a live turn", false, true, true],
  ] as const) {
    test(`pull request fix ${scenario} after ${refused ? "refusal" : "success"}`, CASE, async t => {
      const engine = new Engine(), context = await browser!.newContext({ viewport: { width: 1280, height: 900 } })
      t.after(() => context.close())
      await context.route("**/*", route => route.abort())
      const page = await open(t, engine, context)
      await page.evaluate(() => (window as any).__panel.onSelectNativePermission({ contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }))
      if (running) {
        await editor(page).fill("Start a long turn.")
        await editor(page).press("Enter")
        await page.waitForFunction(() => (window as any).__panel.desktopAgentProjection?.status === "running_external_agent")
      }
      if (withFile) {
        await page.locator("input[type=file]").first().setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("hello") })
        await page.waitForFunction(() => (window as any).__panel.pendingAttachments[0]?.status === "ready")
      }
      await editor(page).fill(ownWords)
      await pass(page, 2)
      await checkComposer(page, engine, CONVERSATION, ownWords, withFile)
      const other = "conversation-other"
      if (navigate) {
        await show(page, engine, other)
        await pass(page, 2)
        await editor(page).fill(otherWords)
        await pass(page, 2)
        await checkComposer(page, engine, other, otherWords, false)
      }
      engine.refuseStart = refused
      engine.queueFull = refused
      const delivery = await page.evaluate(([id, prompt]) => (window as any).__fix(id, prompt), [CONVERSATION, fixRequest])
      assert.equal(delivery.mode, navigate ? "queued_for_navigation" : "immediate")
      await pass(page, 3)
      if (running) {
        const offers = engine.requests.filter(r => r.path === QUEUE && r.body?.kind === "enqueue")
        assert.equal(offers.length, 1)
        const offer = offers[0]!.body!
        assert.equal(offer.conversationId, CONVERSATION)
        assert.equal(offer.payload.body, fixRequest)
        assert.doesNotMatch(JSON.stringify(offer), /att_fixture|fixture\.txt|A thought still/u)
        assert.deepEqual(engine.rows.map(row => row.payload.body), refused ? [] : [fixRequest])
        assert.deepEqual([fixStarts(engine).length, engine.delivers], [1, 0])
        await checkComposer(page, engine, CONVERSATION, ownWords, withFile)
        return
      }
      await engine.seen(r => r.path === RUNS && r.method === "POST")
      if (!refused) {
        await page.waitForFunction(() => (window as any).__panel.desktopAgentProjection?.status === "running_external_agent")
        engine.run!.status = "finished"
        await page.evaluate(run => (window as any).__finish(run), engine.run!)
        await turnOver(page)
      }
      await pass(page, 3)
      await page.waitForFunction(() => !(window as any).__panel.isRunningAgent && !(window as any).__panel.isSubmittingPrompt)
      assert.equal(fixStarts(engine).length, 1)
      const submitted = fixStarts(engine)[0]!.body!
      assert.equal(submitted.workspace.conversationId, CONVERSATION)
      assert.equal(submitted.acceptedPrompt, fixRequest)
      assert.doesNotMatch(JSON.stringify(submitted), /att_fixture|fixture\.txt|A thought still|Work in the other/u)
      assert.equal(engine.run?.status ?? null, refused ? null : "finished")
      await checkComposer(page, engine, CONVERSATION, ownWords, withFile)
      await show(page, engine, other)
      await pass(page, 2)
      if (navigate) await checkComposer(page, engine, other, otherWords, false)
      else assert.equal(await editor(page).inputValue(), "")
      await show(page, engine, CONVERSATION)
      await pass(page, 3)
      await checkComposer(page, engine, CONVERSATION, ownWords, withFile)
      assert.deepEqual([fixStarts(engine).length, engine.rows.length, engine.delivers], [1, 0, 0])
      engine.refuseStart = false
      engine.queueFull = false
      await sendButton(page).click()
      await engine.seen(r => r.path === RUNS && r.method === "POST" && r.body?.acceptedPrompt === ownWords)
      await pass(page, 2)
      assert.equal(fixStarts(engine).length, 2)
      const manual = fixStarts(engine)[1]!.body!
      assert.equal(manual.workspace.conversationId, CONVERSATION)
      assert.equal(JSON.stringify(manual).includes("att_fixture"), withFile)
    })
  }
}
