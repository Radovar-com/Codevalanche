import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { chromium, type Page } from "@playwright/test"

import { buildPanelBundle } from "./_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "./_helpers/repair-r09/L2/_harness/panelEntry.mts"

/**
 * QSV-04. The real composer panel, mounted in Chromium, with the eleven UI-delivered Codex commands
 * that had no action. Only the HTTP boundary and unrelated neighbours are fixtures; the counters on
 * every effect (Settings events, clipboard calls, owner requests, runs) are the evidence.
 */
const UI_ROWS = ["rename", "archive", "resume", "fork", "voice", "copy", "export", "usage", "apps", "plugins", "logout"]
const TARGET_OF: Record<string, string> = { resume: "history" }

type OpenOptions = { conversation?: unknown; initialConversation?: string }
const bundles = new Map<string, Promise<string>>()

async function openPanel(t: TestContext, options: OpenOptions = {}): Promise<Page> {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const key = JSON.stringify(options)
  if (!bundles.has(key)) bundles.set(key, buildPanelBundle({
    entry: panelEntrySource({ initialConversation: options.initialConversation ?? "conv-A", conversation: options.conversation }),
    modules: { "./InlineChip": `const React = require("react"); exports.InlineChip = (props) => React.createElement("span", null, props.label, props.children);` },
  }))
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => { errors.push(error.stack || error.message); t.diagnostic(error.stack || error.message) })
  await page.route("http://127.0.0.1/ui-commands", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>' }))
  await page.goto("http://127.0.0.1/ui-commands")
  await page.addScriptTag({ content: await bundles.get(key)! })
  await page.waitForSelector("textarea", { timeout: 20_000 })
  // The Codex catalog as the server pins it: every one of the eleven rows delivered as a UI command.
  await page.evaluate((rows) => {
    const g = globalThis as any
    g.__catalogCommands = [
      { name: "compact", description: "Compact the session", delivery: { kind: "native" }, provenance: "codex-pinned" },
      ...rows.map(([name, target]: [string, string]) => ({ name, description: `Open ${target}`, delivery: { kind: "ui", target }, provenance: "codex-pinned" })),
    ]
  }, UI_ROWS.map((name) => [name, TARGET_OF[name] ?? name]))
  t.after(() => assert.deepEqual(errors, [], "the mounted panel has no page errors"))
  return page
}

const panel = (page: Page) => page.evaluate(() => (globalThis as any).__panel.read() as { prompts: Record<string, string>; runs: unknown[]; errors: string[]; conv: string })
const ui = (page: Page) => page.evaluate(() => (globalThis as any).__panel.readUi() as { settings: (string | null)[]; copies: { id: string; body: string }[]; hostRequests: unknown[] })
const draft = async (page: Page) => (await panel(page)).prompts[(await panel(page)).conv]
const option = (page: Page, name: string) => page.getByRole("option").filter({ hasText: `/${name}` })
const catalogGets = (page: Page) => page.evaluate(() => (globalThis as any).__panel.catalogRequests().length as number)

async function typeCommand(page: Page, text: string) {
  const textarea = page.locator("textarea")
  await textarea.fill(text)
  await textarea.press("Enter")
}

// f51 (pas 2, lot 2): /export downloads the open conversation through the menu's own export, once, and sends nothing.
test("/export typed downloads the open conversation once and sends nothing", async (t) => {
  const page = await openPanel(t)
  await typeCommand(page, "/export")
  await page.waitForFunction(() => ((globalThis as any).__conversationExports ?? []).length > 0, null, { timeout: 8_000 })
  await page.waitForFunction(() => (globalThis as any).__panel.read().prompts["conv-A"] === "", null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  const exports = await page.evaluate(() => (globalThis as any).__conversationExports as [string, string][])
  assert.equal(exports.length, 1, "one download")
  assert.equal(exports[0][1], "conv-A", "the open conversation")
  const state = await panel(page)
  assert.deepEqual(state.runs, [], "no run, no prompt to any model")
  assert.deepEqual(state.errors, [], "no refusal")
})

for (const [command, section] of [["plugins", "plugins"], ["voice", "voice"]] as const) {
  test(`/${command} typed opens the ${section} settings once and sends nothing`, async (t) => {
    const page = await openPanel(t)
    await typeCommand(page, `/${command}`)
    await page.waitForFunction(() => (globalThis as any).__panel.readUi().settings.length > 0, null, { timeout: 8_000 })
    await page.waitForFunction(() => (globalThis as any).__panel.read().prompts["conv-A"] === "", null, { timeout: 8_000 })
    await page.waitForTimeout(250)
    assert.deepEqual((await ui(page)).settings, [section], "one navigation to the section, nothing else")
    const state = await panel(page)
    assert.deepEqual(state.runs, [], "no run, no prompt to any model")
    assert.deepEqual(state.errors, [], "no refusal")
    assert.equal(await draft(page), "", "the command text is consumed once it was accepted")
  })

  test(`/${command} picked from the menu opens the ${section} settings once and keeps the rest of the draft`, async (t) => {
    const page = await openPanel(t)
    const textarea = page.locator("textarea")
    await textarea.fill("/")
    await option(page, command).waitFor({ timeout: 8_000 })
    assert.equal(await option(page, command).getAttribute("aria-disabled"), null, "the row is enabled by a real adapter")
    await option(page, command).click()
    await textarea.press("Enter")
    await page.waitForFunction(() => (globalThis as any).__panel.readUi().settings.length > 0, null, { timeout: 8_000 })
    await page.waitForTimeout(250)
    assert.deepEqual((await ui(page)).settings, [section])
    assert.deepEqual((await panel(page)).runs, [])
  })

  test(`/${command} with an argument is refused before anything opens, and the draft stays`, async (t) => {
    const page = await openPanel(t)
    await typeCommand(page, `/${command} install something`)
    await page.waitForFunction(() => (globalThis as any).__panel.read().errors.length > 0, null, { timeout: 8_000 })
    await page.waitForTimeout(250)
    assert.deepEqual((await panel(page)).errors, ["studio.composer.commandUseWithoutArguments"])
    assert.deepEqual((await ui(page)).settings, [])
    assert.equal(await draft(page), `/${command} install something`)
  })
}

test("Enter pressed twice in a row on /plugins opens the settings once", async (t) => {
  const page = await openPanel(t)
  const textarea = page.locator("textarea")
  await textarea.fill("/plugins")
  await textarea.press("Enter")
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__panel.readUi().settings.length > 0, null, { timeout: 8_000 })
  await page.waitForTimeout(400)
  assert.deepEqual((await ui(page)).settings, ["plugins"], "the second Enter found an empty composer or joined the first")
  assert.deepEqual((await panel(page)).runs, [])
})

const LIMITS: Record<string, string> = {
  fork: "studio.composer.uiCommandForkNeedsPoint",
  usage: "studio.composer.uiCommandUsageMissing",
  apps: "studio.composer.uiCommandAppsMissing",
  logout: "studio.composer.uiCommandLogoutInSettings",
}
for (const [command, sentence] of Object.entries(LIMITS)) {
  test(`/${command} says why it cannot run, in its own sentence, and does nothing else`, async (t) => {
    const page = await openPanel(t)
    await typeCommand(page, `/${command}`)
    await page.waitForFunction(() => (globalThis as any).__panel.read().errors.length > 0, null, { timeout: 8_000 })
    await page.waitForTimeout(250)
    const state = await panel(page)
    assert.deepEqual(state.errors, [sentence], "the specific sentence, not the generic 'unavailable in this view'")
    assert.deepEqual(state.runs, [], "nothing sent to a model")
    const after = await ui(page)
    assert.deepEqual([after.settings, after.copies, after.hostRequests], [[], [], []], "no navigation, no copy, no owner asked")
    assert.equal(await draft(page), `/${command}`, "the draft is kept")
  })
}

test("the menu shows each limit under its own row", async (t) => {
  const page = await openPanel(t)
  await page.locator("textarea").fill("/")
  await option(page, "export").waitFor({ timeout: 8_000 })
  for (const [command, sentence] of Object.entries(LIMITS)) {
    assert.ok((await option(page, command).innerText()).includes(sentence), `/${command} shows ${sentence}`)
  }
  assert.ok(!(await option(page, "plugins").innerText()).includes("studio.composer.commandUnavailableInView"), "an adapter row is not marked unavailable")
  assert.equal(await catalogGets(page), 1)
})

// ---- /copy: the last finished answer, through the transcript's own copy path ----
const serverEntry = (id: string, kind: "user" | "agent", body: string, createdAt: string) => ({
  id, kind, title: kind === "user" ? "You" : "Codex", body, status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [],
  coordinationFileDiffs: [], relatedId: null, createdAt,
})
const ANSWER = "the second answer\n\nwith two paragraphs"
const WITH_ANSWERS = {
  workspaceId: "ws",
  entries: [
    serverEntry("e1", "user", "first question", "2026-10-15T10:00:00.000Z"),
    serverEntry("e2", "agent", "first answer", "2026-10-15T10:00:05.000Z"),
    serverEntry("e3", "user", "second question", "2026-10-15T10:01:00.000Z"),
    serverEntry("e4", "agent", ANSWER, "2026-10-15T10:01:05.000Z"),
    serverEntry("e5", "user", "a follow-up nobody answered yet", "2026-10-15T10:02:00.000Z"),
  ],
}
const ONLY_A_QUESTION = { workspaceId: "ws", entries: [serverEntry("e1", "user", "hello?", "2026-10-15T10:00:00.000Z")] }

test("/copy typed copies the last finished answer once, by the id and words the transcript's Copy uses", async (t) => {
  const page = await openPanel(t, { conversation: WITH_ANSWERS })
  await typeCommand(page, "/copy")
  await page.waitForFunction(() => (globalThis as any).__panel.readUi().copies.length > 0, null, { timeout: 8_000 })
  await page.waitForFunction(() => (globalThis as any).__panel.read().prompts["conv-A"] === "", null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  assert.deepEqual((await ui(page)).copies, [{ id: "e4", body: ANSWER }], "the second answer, not the first and not the unanswered question")
  const state = await panel(page)
  assert.deepEqual(state.errors, [])
  assert.deepEqual(state.runs, [], "nothing sent to a model")
  assert.deepEqual((await ui(page)).settings, [])
})

test("/copy picked from the menu, then Enter, copies once", async (t) => {
  const page = await openPanel(t, { conversation: WITH_ANSWERS })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await option(page, "copy").waitFor({ timeout: 8_000 })
  await option(page, "copy").click()
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__panel.readUi().copies.length > 0, null, { timeout: 8_000 })
  await page.waitForTimeout(400)
  assert.equal((await ui(page)).copies.length, 1)
})

test("/copy with the clipboard refusing keeps the draft and says so in its own sentence", async (t) => {
  const page = await openPanel(t, { conversation: WITH_ANSWERS })
  await page.evaluate(() => (globalThis as any).__panel.setCopyResult(false))
  await typeCommand(page, "/copy")
  await page.waitForFunction(() => (globalThis as any).__panel.read().errors.length > 0, null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  assert.equal((await ui(page)).copies.length, 1, "asked exactly once")
  assert.deepEqual((await panel(page)).errors, ["studio.composer.uiCommandCopyRefused"])
  assert.equal(await draft(page), "/copy")
})

test("/copy with no finished answer copies nothing and says why, in the menu and on Enter", async (t) => {
  const page = await openPanel(t, { conversation: ONLY_A_QUESTION })
  await page.locator("textarea").fill("/")
  await option(page, "copy").waitFor({ timeout: 8_000 })
  assert.ok((await option(page, "copy").innerText()).includes("studio.composer.uiCommandNothingToCopy"))
  await typeCommand(page, "/copy")
  await page.waitForFunction(() => (globalThis as any).__panel.read().errors.length > 0, null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  assert.deepEqual((await panel(page)).errors, ["studio.composer.uiCommandNothingToCopy"])
  assert.deepEqual((await ui(page)).copies, [])
  assert.equal(await draft(page), "/copy")
})

test("/copy with an argument is refused and copies nothing", async (t) => {
  const page = await openPanel(t, { conversation: WITH_ANSWERS })
  await typeCommand(page, "/copy everything")
  await page.waitForFunction(() => (globalThis as any).__panel.read().errors.length > 0, null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  assert.deepEqual((await panel(page)).errors, ["studio.composer.commandUseWithoutArguments"])
  assert.deepEqual((await ui(page)).copies, [])
  assert.equal(await draft(page), "/copy everything")
})
