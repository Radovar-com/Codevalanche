import assert from "node:assert/strict"
import test, { before } from "node:test"
import type { Page } from "@playwright/test"
import { buildFixture, mount } from "../_helpers/codevalancheNewTaskSendFixture.mts"

/**
 * N112 (24 Dec 2026, Windows): the first message of a new project had its answer,
 * and its file still said "Not confirmed yet." until the page was loaded again.
 * The row this window writes when a run ends replaced the engine's row, the only
 * one that names the files the agent received.
 */

before(async () => { await buildFixture() }, { timeout: 300_000 })

const box = (page: Page) => page.locator("#codevalanche-agent-composer textarea[aria-haspopup=listbox]").first()
const settled = (page: Page) => page.evaluate(() => probe.settled())
const notes = async (page: Page) => { await settled(page); return page.getByTestId("studio-attachment-delivery").allTextContents() }
const waitShown = (page: Page, conversationId: string) => page.waitForFunction(id =>
  document.querySelector<HTMLElement>("[data-codevalanche-chat-conversation]")?.dataset.codevalancheChatConversation === id, conversationId)
const release = (page: Page, ...kinds: string[]) => page.evaluate(kinds => { for (const kind of kinds) { probe.hold[kind] = false; probe.release(kind) } }, kinds)
const confirm = (page: Page) => page.evaluate(() => {
  const at = probe.asks.findIndex(ask => ask.url.endsWith("/chat-attachments"))
  probe.runs[0]!.confirm([{ id: `file-${at + 1}`, batchId: probe.asks[at]!.body.batchId }])
})

for (const when of ["before its conversation opens", "after it", "as the run ends", "never"]) test(`the file of a new project's first message, confirmed ${when}, says so once the run has ended`, { timeout: 90_000 }, async t => {
  const { page, errors } = await mount(t, { emptyProject: true })
  page.setDefaultTimeout(15_000)
  await box(page).waitFor()
  await settled(page)
  await page.evaluate(() => history.pushState({}, "", "/studio?workspaceId=project-c&conversationId=draft-new"))
  await waitShown(page, "draft-new")
  await settled(page)
  await box(page).evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["one"], "one.txt", { type: "text/plain" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await settled(page)
  await box(page).fill("first")
  if (when === "before its conversation opens") await page.evaluate(() => { probe.hold.route = probe.hold.conversation = true })
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  if (when === "before its conversation opens") {
    await confirm(page)
    await settled(page)
    await release(page, "route", "conversation")
  }
  await waitShown(page, "made-1")
  if (when === "after it") {
    assert.deepEqual(await notes(page), ["Not confirmed yet."])
    await confirm(page)
  }
  if (when === "as the run ends") {
    // The list was asked for when the file was confirmed, and answers after the run ended.
    await page.evaluate(() => { probe.hold.history = true })
    await confirm(page)
    await page.waitForFunction(() => probe.held("history") === 1)
  } else assert.deepEqual(await notes(page), [when === "never" ? "Not confirmed yet." : "Sent"])
  await page.evaluate(() => probe.runs[0]!.finish())
  if (when === "as the run ends") {
    await settled(page)
    await release(page, "history")
  }
  assert.deepEqual(await notes(page), [when === "never" ? "Not confirmed yet." : "Sent"])
  assert.deepEqual(errors, [])
})
