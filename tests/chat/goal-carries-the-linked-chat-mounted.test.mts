import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { buildPanelBundle } from "../_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"

// 26 Dec 2026: a chat link pasted beside "/goal ..." waits as a chip and joins the words at Send.
// The goal was read from the words of the last render, so it was set without the link.
const link = "[Demo](codevalanche://conversation/cwc_1234)"
// The link's own hook is the real one; only the chip is drawn plainly.
const chips = `const React = require("react");
  exports.CodevalancheConversationLinkedText = ({ text }) => text;
  exports.CodevalancheComposerConversationLinks = ({ links, onRemove }) => links.map(link => React.createElement("button",
    { key: link.conversationId, type: "button", "data-link": link.title, onClick: () => onRemove(link.conversationId) }, link.title));`

type Panel = {
  read(): { prompts: Record<string, string>; runs: unknown[]; errors: string[] }
  readGoals(): string[]
  setGoalReply(value: unknown): void
}

test("a goal carries the chat linked beside it", async t => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const bundle = await buildPanelBundle({ entry: panelEntrySource({ initialConversation: "conv-B", goals: true }), modules: { "./CodevalancheConversationLinkChip": chips } })

  async function open(words: string): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
    await page.route("http://127.0.0.1/goal-link", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
    await page.goto("http://127.0.0.1/goal-link")
    await page.addScriptTag({ content: bundle })
    await page.locator("textarea").fill(words)
    await page.locator("textarea").evaluate((box, text) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData("text/plain", text)
      box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
    }, link)
    await page.locator('[data-link="Demo"]').waitFor({ timeout: 10_000 })
    assert.equal(await page.locator("textarea").inputValue(), words, "the link waits beside the words")
    return page
  }
  const enter = (page: Page) => page.locator("textarea").press("Enter")
  const settled = async (page: Page) => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return page.evaluate(() => {
      const panel = (globalThis as unknown as { __panel: Panel }).__panel
      const { prompts, runs, errors } = panel.read()
      return { goals: panel.readGoals(), words: prompts["conv-B"], messages: runs.length, errors }
    })
  }

  await t.test("Enter", async () => {
    const page = await open("/goal Follow")
    await enter(page)
    assert.deepEqual(await settled(page), { goals: [`Follow ${link}`], words: "", messages: 0, errors: [] })
  })

  await t.test("the Send button", async () => {
    const page = await open("/goal Follow")
    await page.locator('form button[type="submit"]').click()
    assert.deepEqual(await settled(page), { goals: [`Follow ${link}`], words: "", messages: 0, errors: [] })
  })

  await t.test("the link alone is the goal", async () => {
    const page = await open("/goal ")
    await enter(page)
    assert.deepEqual((await settled(page)).goals, [link])
  })

  await t.test("a link taken out before Send is not in the goal", async () => {
    const page = await open("/goal Follow")
    await page.locator('[data-link="Demo"]').click()
    await enter(page)
    assert.deepEqual((await settled(page)).goals, ["Follow"])
  })

  await t.test("a refused goal keeps the words and the link once, and Send again asks for the same", async () => {
    const page = await open("/goal Follow")
    const answer = (value: unknown) => page.evaluate(reply => (globalThis as unknown as { __panel: Panel }).__panel.setGoalReply(reply), value)
    await answer({ ok: false })
    await enter(page)
    assert.deepEqual(await settled(page), { goals: [`Follow ${link}`], words: `/goal Follow ${link}`, messages: 0, errors: [] })
    await answer({ ok: true })
    await enter(page)
    assert.deepEqual(await settled(page), { goals: [`Follow ${link}`, `Follow ${link}`], words: "", messages: 0, errors: [] })
  })
})
