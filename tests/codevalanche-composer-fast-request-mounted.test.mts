import { addMergedComposerModules } from "./_helpers/mergedComposerModules.mts"
import { buildCodevalancheSharedBrowserModules } from "./_helpers/codevalancheSharedBrowserModules.mts"
import { buildCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"
import { commonJsModuleRequests, rewriteCommonJsModuleRequests } from "./_helpers/astra135CommonJsImports.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "./helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"
import { screenStateBrowserModules } from "./astra77/load-ui.mts"
import { compile as compileStyles } from "@tailwindcss/node"

const runtimeRequire = createRequire(import.meta.url)
const ROOT = process.cwd()
const SCREENSHOT_DIR = path.join(ROOT, "scratchpad/task9-fix-round-2/screenshots")

// Steering stage 4 (owner mockup, 24 Oct 2026): a running turn shows ONE Send ("studio.core.sendMessage");
// the Send labelled "studio.core.queueFollowUpMessage" that replaced Stop is retired.
// Maintainer, 14 Nov 2026: one button, like Claude -- with a draft the running composer shows Send ALONE
// (Stop returns when the box is empty; Escape stops at any time). The running box is told by its
// placeholder, one of the two a running composer shows.
async function waitForRunningComposer(page: import("@playwright/test").Page) {
  const running = [CODEVALANCHE_STUDIO_MESSAGES_EN["studio.composer.placeholderWhileRunning"], CODEVALANCHE_STUDIO_MESSAGES_EN["studio.composer.placeholderWhileQueued"]]
  await page.waitForFunction(texts => texts.includes(document.querySelector("textarea")?.getAttribute("placeholder") ?? ""), running)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).waitFor()
}
/** That many frames drawn, so what was about to leave by itself has had its chance to. */
const painted = (page: import("@playwright/test").Page, frames: number) => page.evaluate(async count => { for (let i = 0; i < count; i++) await new Promise(frame => requestAnimationFrame(frame)) }, frames)
/** The run is over: the box no longer shows a running placeholder (there may never have been a Stop to wait out). */
async function waitForIdleComposer(page: import("@playwright/test").Page) {
  const running = [CODEVALANCHE_STUDIO_MESSAGES_EN["studio.composer.placeholderWhileRunning"], CODEVALANCHE_STUDIO_MESSAGES_EN["studio.composer.placeholderWhileQueued"]]
  await page.waitForFunction(texts => !texts.includes(document.querySelector("textarea")?.getAttribute("placeholder") ?? ""), running)
}

test("mounted CodevalancheStudioChatPanel submit captures exact Fast parameter and omits stale/off/unavailable", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, String(value)),
        removeItem: (key: string) => values.delete(key),
      },
    })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForTimeout(100)
  assert.deepEqual(pageErrors, [], await page.locator("body").innerText())
  const bootSamples = await page.evaluate(() => (globalThis as unknown as {
    __bootSamples: { event: string; extra: Record<string, number> }[]
  }).__bootSamples.filter((entry) => entry.event === "studio.interactive"))
  assert.equal(bootSamples.length, 1, "the mounted composer emits one actual interactive observation")
  // The detail the mounted composer actually emits. It was eight flat numbers;
  // 89f94d1a9 added `pageTimeOriginMs`/`bootHolds` and a1371bb0a `bootRequests`,
  // two of which are bounded STRINGS. Its caps are owned by
  // `codevalanche-desktop-boot-milestone-emitters.test.mts`; what this mount
  // states is that the emitter reached the host with the whole current detail.
  assert.equal(Object.keys(bootSamples[0].extra).length, 15, "detail fits the native host limit of 16 (26 Nov: + bootRetries)")
  assert.ok(Object.values(bootSamples[0].extra)
    .every((value) => typeof value === "string" || (Number.isFinite(value) && value >= -1)))
  assert.ok(bootSamples[0].extra.promptAdmissibleAtMs >= 0)
  assert.equal(bootSamples[0].extra.permissionRequestAtMs, -1, "this component mount has no real catalog request")
  await page.waitForSelector('[data-testid="mounted-fast-toggle"]', { timeout: 5_000 })

  await page.getByTestId("mounted-fast-toggle").click()
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "fast-chat-panel-enabled.png"), fullPage: true })
  // A run in flight with text in the draft: ONE button, and it is Send (the
  // queue/steer submit), not Stop. Enter goes through the same form submit as
  // that button, so the Fast intent reaches the container's submit handler,
  // which steers or queues (B1, 2026-09-09). The panel has no separate
  // keyboard-only queue door any more.
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await waitForRunningComposer(page)
  assert.equal(await page.getByRole("button", { name: "studio.core.stopGenerating", exact: true }).count(), 0,
    "with a draft the running composer shows ONE Send and no Stop (Maintainer, 14 Nov: one button, like Claude)")
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "fast-chat-panel-queued.png"), fullPage: true })
  await page.locator("textarea").press("Enter")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.queued()), [],
    "the panel no longer queues from the keyboard on its own")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [{
    modelId: "codex:gpt-a",
    prompt: "Ship it",
    nativeParameter: { name: "serviceTierForTurn", value: "fast" },
  }], "the active-run Enter must reach the form submit with the same Fast intent as the button")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await waitForIdleComposer(page)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).waitFor()
  await page.getByRole("button", { name: "studio.core.sendMessage" }).click()
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[1], {
    modelId: "codex:gpt-a",
    prompt: "Ship it",
    nativeParameter: { name: "serviceTierForTurn", value: "fast" },
  })

  await page.getByTestId("mounted-fast-toggle").click()
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await waitForRunningComposer(page)
  await page.locator("textarea").press("Enter")
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[2], {
    modelId: "codex:gpt-a",
    prompt: "Ship it",
  }, "Fast OFF must submit without a native parameter intent")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await waitForIdleComposer(page)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).waitFor()
  await page.getByRole("button", { name: "studio.core.sendMessage" }).click()
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[3], {
    modelId: "codex:gpt-a",
    prompt: "Ship it",
  }, "Fast OFF must omit the field instead of sending a falsy value")

  await page.getByTestId("mounted-fast-toggle").click()
  await page.evaluate(() => globalThis.__fastSubmitHarness.select("codex:gpt-b"))
  await page.getByRole("button", { name: "studio.core.sendMessage" }).click()
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[4], {
    modelId: "codex:gpt-b",
    prompt: "Ship it",
  }, "a new model binding must not inherit the previous model's parameter")

  await page.evaluate(() => globalThis.__fastSubmitHarness.select("claude:gpt-c"))
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="mounted-fast-toggle"]').length === 0)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "fast-chat-panel-unavailable.png"), fullPage: true })
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await waitForRunningComposer(page)
  await page.locator("textarea").press("Enter")
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[5], {
    modelId: "claude:gpt-c",
    prompt: "Ship it",
  }, "an unavailable runtime must submit without a native parameter intent")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await waitForIdleComposer(page)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).waitFor()
  await page.getByRole("button", { name: "studio.core.sendMessage" }).click()
  assert.deepEqual((await page.evaluate(() => globalThis.__fastSubmitHarness.requests()))[6], {
    modelId: "claude:gpt-c",
    prompt: "Ship it",
  }, "a runtime with no native writer must render no bolt and submit no parameter")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.queued()), [],
    "nothing ever went through a panel-owned queue door")
  assert.deepEqual(pageErrors, [])
})

test("cold native permission discovery holds Send (between turns and mid-turn), keeps the draft and releases it once", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle(false) })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  assert.deepEqual(errors, [])
  assert.equal(await textarea.isEnabled(), true, "draft editing stays available during discovery")
  // SOL-24n 0015: Send is not a dead control while discovery runs; pressing it
  // (or Enter, twice) sends nothing yet, keeps the draft and holds the Send.
  assert.equal(await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).isDisabled(), false)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).click()
  await textarea.press("Enter")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  assert.equal(await textarea.inputValue(), "Ship it")
  assert.equal(await page.evaluate(() => (globalThis as unknown as { __bootSamples: { event: string }[] })
    .__bootSamples.some((sample) => sample.event === "studio.interactive")), false)
  // The modes answer: the held Send leaves by itself, exactly once.
  await page.evaluate(() => globalThis.__fastSubmitHarness.setPermissionReady(true))
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length > 0)
  await page.waitForTimeout(1200)
  assert.equal(await textarea.inputValue(), "Ship it")
  assert.equal((await page.evaluate(() => globalThis.__fastSubmitHarness.requests())).length, 1)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  assert.equal(await page.evaluate(() => (globalThis as unknown as { __bootSamples: { event: string }[] })
    .__bootSamples.filter((sample) => sample.event === "studio.interactive").length), 1)
  await page.evaluate(() => {
    globalThis.__fastSubmitHarness.setRunning(true)
    globalThis.__fastSubmitHarness.setPermissionReady(false)
  })
  await waitForRunningComposer(page)
  // T02 (probe 1.1.85.2, 6821888cf5): mid-turn, a Send pressed while the
  // permission modes are re-read used to be refused without a word. It is held
  // like a Send between turns: nothing goes yet, the words stay, no error...
  await textarea.press("Enter")
  await textarea.press("Enter")
  await page.waitForTimeout(600)
  assert.equal((await page.evaluate(() => globalThis.__fastSubmitHarness.requests())).length, 1,
    "mid-turn, the Send waits for the re-read instead of leaving without its permission profile")
  assert.equal(await textarea.inputValue(), "Ship it")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  // ...and once the modes answer, it leaves by itself into the running turn, exactly once.
  await page.evaluate(() => globalThis.__fastSubmitHarness.setPermissionReady(true))
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length > 1)
  await page.waitForTimeout(1200)
  assert.equal((await page.evaluate(() => globalThis.__fastSubmitHarness.requests())).length, 2,
    "the held mid-turn Send is released once, pressed twice or not")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  await page.evaluate(() => {
    globalThis.__fastSubmitHarness.setPermissionReady(false)
    globalThis.__fastSubmitHarness.setRunning(false)
  })
  await waitForIdleComposer(page)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).waitFor()
  await textarea.press("Enter")
  assert.equal((await page.evaluate(() => globalThis.__fastSubmitHarness.requests())).length, 2,
    "a subsequent new turn again waits for its native profile")
  assert.deepEqual(errors, [])
})

// SOL-24n 0013 (1.1.74.15, 24 Nov): a message to the Coordinator never left.
// The turn had ended and the model list was reloading (a spinner beside the
// model picker); Send was greyed, Enter did nothing, and the composer hides its
// model reason while the list loads, so nothing on screen said why. Send now
// sends, or says why not and keeps the words.
test("SOL-24n 0015: Send while the model list reloads is held, keeps the draft, and leaves by itself once the list is back", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelsLoading(true))
  await page.waitForFunction(() => (globalThis as unknown as { __renderedModelsLoading?: boolean }).__renderedModelsLoading === true)
  const send = page.getByRole("button", { name: "studio.core.sendMessage", exact: true })
  assert.equal(await send.isDisabled(), false, "Send is not a dead control while the list loads")
  await send.click()
  await textarea.press("Enter")
  // SOL-24n 0015 (drum-14 on 1.1.74.17, one round in five): saying why still
  // asked for a second press. The Send is held and leaves by itself, once.
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  assert.equal(await textarea.inputValue(), "Ship it")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelsLoading(false))
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length > 0)
  await page.waitForTimeout(1200)
  assert.equal((await page.evaluate(() => globalThis.__fastSubmitHarness.requests())).length, 1, "held twice, sent once")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
  assert.deepEqual(errors, [])
})

// 23 Dec 2026, Windows: Enter 27-78 ms after a file was attached, with the agent at work, was lost ten times of ten:
// nothing left, nothing was said, and the words and the file stayed in the box.
async function openUploadingBox(t: { after(run: () => Promise<void>): void }, running: boolean) {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  const setFile = async (status: string) => {
    await page.evaluate((value) => (globalThis as any).__setAttachments([{ localId: "f", id: "f", batchId: "b", fileName: "nota.txt", mimeType: "text/plain", sizeBytes: 4, kind: "document", status: value }]), status)
    await page.waitForFunction((value) => (globalThis as any).__renderedAttachments === value, status)
  }
  const sent = () => page.evaluate(() => globalThis.__fastSubmitHarness.requests().length + globalThis.__fastSubmitHarness.queued().length)
  await page.evaluate((value) => globalThis.__fastSubmitHarness.setRunning(value), running)
  await setFile("uploading")
  return { page, errors, textarea, setFile, sent }
}

for (const running of [true, false]) {
  test(`Enter while a file is still uploading ${running ? "during a turn" : "between turns"} leaves by itself, once, when the file is ready`, async (t) => {
    const { page, errors, textarea, setFile, sent } = await openUploadingBox(t, running)
    await textarea.press("Enter")
    await textarea.press("Enter")
    await painted(page, 18)
    assert.equal(await sent(), 0, "not without its file")
    assert.equal(await textarea.inputValue(), "Ship it")
    await setFile("ready")
    await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length + globalThis.__fastSubmitHarness.queued().length > 0, undefined, { timeout: 5000 })
    await painted(page, 48)
    assert.equal(await sent(), 1, "pressed twice, sent once")
    assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.composerErrors()), [])
    assert.deepEqual(errors, [])
  })

  test(`a held Send ${running ? "during a turn" : "between turns"} never leaves without the file that failed to upload`, async (t) => {
    const { page, errors, textarea, setFile, sent } = await openUploadingBox(t, running)
    await textarea.press("Enter")
    await setFile("error")
    await painted(page, 48)
    assert.equal(await sent(), 0)
    assert.equal(await textarea.inputValue(), "Ship it", "the words stay, beside the file that says it failed")
    assert.deepEqual(errors, [])
  })
}

for (const key of ["Enter", "Control+Enter"]) test(`${key} held for a file keeps the way it was pressed for`, async (t) => {
  const { page, errors, textarea, setFile } = await openUploadingBox(t, true)
  await page.evaluate(() => { (globalThis as any).__followUpCapability = { effectiveBehavior: "steer", steerSupported: true } })
  await setFile("uploading")
  await textarea.press(key)
  await setFile("ready")
  await page.waitForFunction(() => (globalThis as any).__submitContexts?.length > 0, undefined, { timeout: 5000 })
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__submitContexts), [key === "Control+Enter"])
  assert.deepEqual(errors, [])
})

for (const held of [true, false]) test(`Stop ${held ? "after a held Enter" : "with words in the box"} stops at once while a file uploads, and nothing leaves after it`, async (t) => {
  const { page, errors, textarea, setFile, sent } = await openUploadingBox(t, true)
  if (held) await textarea.press("Enter")
  await textarea.press("Escape")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.stops() === 1, undefined, { timeout: 2000 })
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await setFile("ready")
  await painted(page, 48)
  assert.equal(await sent(), 0, "Stop is the last word")
  assert.equal(await textarea.inputValue(), "Ship it")
  assert.deepEqual(errors, [])
})

test("a Stop pressed elsewhere (the goal card, the PC load panel, another window) lets a held Enter go", async (t) => {
  const { page, errors, textarea, setFile, sent } = await openUploadingBox(t, true)
  await textarea.press("Enter")
  // What the goal card's Stop, Force stop and a Stop in another window all count (agentChatReturnedFollowUp.ts).
  await page.evaluate(() => (globalThis as any).__noteStop("ws:conversation-1"))
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await setFile("ready")
  await painted(page, 48)
  assert.equal(await sent(), 0, "Stop is the last word")
  assert.equal(await textarea.inputValue(), "Ship it")
  assert.deepEqual(errors, [])
})

test("Ctrl+Enter whose file failed leaves nothing behind: the next plain Enter goes the plain way", async (t) => {
  const { page, errors, textarea, setFile } = await openUploadingBox(t, true)
  await page.evaluate(() => { (globalThis as any).__followUpCapability = { effectiveBehavior: "steer", steerSupported: true } })
  await setFile("uploading")
  await textarea.press("Control+Enter")
  await setFile("error")
  await page.evaluate(() => (globalThis as any).__setAttachments([]))
  await page.waitForFunction(() => (globalThis as any).__renderedAttachments === "")
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__submitContexts?.length > 0, undefined, { timeout: 5000 })
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__submitContexts), [false])
  assert.deepEqual(errors, [])
})

test("SOL-24n 0015: a held Send lets go when the words change, and never sends the old words", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelsLoading(true))
  await page.waitForFunction(() => (globalThis as unknown as { __renderedModelsLoading?: boolean }).__renderedModelsLoading === true)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).click()
  await textarea.fill("Ship it later")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelsLoading(false))
  await page.waitForFunction(() => (globalThis as unknown as { __renderedModelsLoading?: boolean }).__renderedModelsLoading === false)
  await page.waitForTimeout(1500)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  assert.equal(await textarea.inputValue(), "Ship it later")
  assert.deepEqual(errors, [])
})

// Astra's Linux audit of 1.1.85.3 (17 Dec 2026, finding 2): with xdotool
// typing 12 ms apart and a click right after, WebKitGTK under Xvfb sent only a
// prefix (48 of 57, 60 of 138). Send reads the box itself, so what goes is
// what the page holds at the click; this pins that nothing between the last
// keystroke the page received and the click drops or delays words.
test("138 characters typed with no pause and Send clicked at once all arrive, once", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await textarea.fill("")
  const words = "Creeaza doar fisierul astra-1729.txt in radacina proiectului, cu un singur rand ASTRA-1729 si newline. Fara commit. Raspunde doar cu GATA."
  assert.equal(words.length, 138)
  await textarea.focus()
  await page.keyboard.type(words)
  await page.getByRole("button", { name: "studio.core.sendMessage", exact: true }).click()
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length > 0)
  const requests = await page.evaluate(() => globalThis.__fastSubmitHarness.requests())
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.prompt, words)
  assert.deepEqual(errors, [])
})

test("Linux WebKit Send retains older queued keys and cancels on a newer edit", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const script = await buildBrowserBundle()
  for (const later of [false, true]) {
    const page = await browser.newPage({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Safari/605.1.15" })
    await page.setContent('<div id="root"></div>')
    await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } }))
    await page.addScriptTag({ content: script })
    const editor = page.locator("textarea")
    await editor.fill("first")
    const focused = await page.evaluate(newer => {
      const box = document.querySelector("textarea")!
      const send = document.querySelector<HTMLButtonElement>('button[aria-label="studio.core.sendMessage"]')!
      const key = () => new KeyboardEvent("keydown", { bubbles: true, key: "a" })
      box.dispatchEvent(key())
      const old = key()
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 })
      if (send.dispatchEvent(down)) send.focus()
      send.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))
      const tail = newer ? key() : old
      if (newer) Object.defineProperty(tail, "timeStamp", { value: performance.now() + 1 })
      box.dispatchEvent(tail)
      box.setRangeText(" a", box.value.length, box.value.length, "end")
      box.dispatchEvent(new InputEvent("input", { bubbles: true, data: " a", inputType: "insertText" }))
      return document.activeElement === box
    }, later)
    assert.ok(focused)
    await painted(page, 18)
    const sent = await page.evaluate(() => globalThis.__fastSubmitHarness.requests().map(x => x.prompt))
    assert.deepEqual(sent, later ? [] : ["first a"])
    if (later) assert.equal(await editor.inputValue(), "first a")
    await page.close()
  }
})

test("Linux WebKit keeps queued draft keys in the original conversation before switching", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const script = await buildBrowserBundle()
  for (const target of ["sidebar", "tab", "cancel"]) {
    const page = await browser.newPage({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Safari/605.1.15" })
    await page.setContent('<div id="root"></div><a href="#other" data-codevalanche-sidebar-row="other">other</a><button role="tab" class="cv-tab-main" data-testid="project-tab">tab</button>')
    await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } }))
    await page.addScriptTag({ content: script })
    await page.locator("textarea").fill("draft")
    const result = await page.evaluate(async variant => {
      const link = document.querySelector<HTMLElement>(variant === "tab" ? '[data-testid="project-tab"]' : "[data-codevalanche-sidebar-row]")!
      const editor = document.querySelector("textarea")!
      const opened: string[] = []
      link.addEventListener("pointerdown", () => opened.push("early"))
      link.onclick = event => { event.preventDefault(); opened.push(editor.value) }
      const init = { bubbles: true, cancelable: true, detail: 1 }
      const queued = new KeyboardEvent("keydown", { ...init, key: "t" })
      editor.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "f" }))
      link.dispatchEvent(new PointerEvent("pointerdown", init))
      if (link.dispatchEvent(new MouseEvent("mousedown", init))) link.focus()
      link.dispatchEvent(new MouseEvent("click", init))
      if (variant === "cancel") editor.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "Escape" }))
      if (document.activeElement === editor) {
        editor.dispatchEvent(queued)
        editor.setRangeText(" tail", 5, 5, "end")
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: " tail", inputType: "insertText" }))
      }
      await new Promise(resolve => setTimeout(resolve, 350))
      return { opened, count: globalThis.__fastSubmitHarness.requests().length }
    }, target)
    assert.deepEqual(result, { opened: target === "cancel" ? [] : ["draft tail"], count: 0 })
    await page.close()
  }
})

test("Linux WebKit Send waits for older keys that arrive slower than 120 ms apart", async t => {
  // 1.1.86 probe in cv-curat: right after an answer on a long conversation
  // WebKitGTK handled one queued key every 150-300 ms, and the fixed 120 ms
  // quiet window sent half the words. The window now follows the key gaps.
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const script = await buildBrowserBundle()
  const page = await browser.newPage({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Safari/605.1.15" })
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} } }))
  await page.addScriptTag({ content: script })
  await page.locator("textarea").fill("one")
  await page.evaluate(async () => {
    const box = document.querySelector("textarea")!
    const send = document.querySelector<HTMLButtonElement>('button[aria-label="studio.core.sendMessage"]')!
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const type = (event: KeyboardEvent, text: string) => {
      box.dispatchEvent(event)
      box.setRangeText(text, box.value.length, box.value.length, "end")
      box.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }))
    }
    // Typed before the click (older time stamps), delivered one by one later.
    const queued = [" two", " three", " four"].map(text => ({ text, event: new KeyboardEvent("keydown", { bubbles: true, key: "a" }) }))
    type(new KeyboardEvent("keydown", { bubbles: true, key: "a" }), "")
    await sleep(200)
    type(new KeyboardEvent("keydown", { bubbles: true, key: "a" }), "")
    send.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 }))
    send.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))
    for (const key of queued) {
      await sleep(250)
      type(key.event, key.text)
    }
  })
  await page.waitForTimeout(1600)
  const sent = await page.evaluate(() => globalThis.__fastSubmitHarness.requests().map(x => x.prompt))
  assert.deepEqual(sent, ["one two three four"])
})

// Audit UI-02 (26 Sep 2026): with text in the draft the button beside the box
// is Send, not Stop, so Escape in the box is the Stop that stays in reach.
test("Escape in the prompt stops a running agent even with text in the draft, and does nothing when idle", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await textarea.press("Escape")
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 0, "no run, nothing to stop")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await waitForRunningComposer(page)
  await textarea.press("Escape")
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 1, "Escape stops the run while the draft holds text")
  assert.equal(await textarea.inputValue(), "Ship it", "the draft stays")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "Escape sends nothing")
  assert.deepEqual(errors, [])
})

test("mounted Send then immediate Escape retains Stop until the exact admitted run arrives", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await page.evaluate(() => globalThis.__fastSubmitHarness.deferInitialStart(true))
  await textarea.press("Enter")
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.pendingInitialStart()), true,
    "Enter opened a pending admission before Escape")
  await textarea.press("Escape")
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 1,
    "Escape must reach Stop before React publishes isRunningAgent")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.cancellations()), [],
    "no run ID means no claimed Stop success")
  await page.evaluate(() => globalThis.__fastSubmitHarness.acceptInitialStart("run-late-A"))
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.cancellations()), ["run-late-A"])
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.pendingInitialStart()), false)
})

test("mounted click Send then Escape reaches the same pending attempt from button and detached focus", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  for (const replaceSendButton of [false, true]) {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.evaluate(() => {
      Object.defineProperty(window, "localStorage", { configurable: true,
        value: { getItem: () => null, setItem() {}, removeItem() {} } })
    })
    await page.addScriptTag({ content: await buildBrowserBundle() })
    await page.locator("textarea").waitFor()
    await page.evaluate((replace) => {
      globalThis.__fastSubmitHarness.deferInitialStart(true)
      globalThis.__fastSubmitHarness.replaceSendButton(replace)
    }, replaceSendButton)
    await page.getByRole("button", { name: "studio.core.sendMessage" }).click()
    assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.pendingInitialStart()), true,
      "click opened a pending admission before moving focus")
    await page.evaluate(() => {
      const foreign = document.createElement("input")
      foreign.id = "unrelated-field"
      document.body.append(foreign)
      foreign.focus()
    })
    await page.keyboard.press("Escape")
    assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 0,
      "Escape in a foreign editable field cannot stop the pending attempt")
    await page.evaluate((replace) => {
      document.getElementById("unrelated-field")?.remove()
      if (!replace) document.querySelector<HTMLButtonElement>('button[aria-label="studio.core.sendMessage"]')?.focus()
    }, replaceSendButton)
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), replaceSendButton ? "BODY" : "BUTTON")
    await page.evaluate(() => {
      const target = document.activeElement === document.body
        ? document.body : document.activeElement
      target?.addEventListener("keydown", (event) => event.preventDefault(), { once: true })
      target?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    })
    assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 0,
      "an Escape already consumed by a menu or dialog is not a second Stop")
    if (replaceSendButton) {
      await page.evaluate(() => {
        const modal = document.createElement("div")
        modal.id = "other-modal"
        modal.setAttribute("role", "dialog")
        modal.setAttribute("aria-modal", "true")
        document.body.append(modal)
      })
      await page.keyboard.press("Escape")
      assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 0,
        "a modal owns Escape even if its focus has fallen to the document")
      await page.evaluate(() => document.getElementById("other-modal")?.remove())
      await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(true))
      await page.waitForFunction(() => globalThis.__fastSubmitHarness.isModelPickerOpen())
      await page.keyboard.press("Escape")
      assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 0,
        "a composer picker owns Escape while pending admission")
      await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(false))
      await page.waitForFunction(() => !globalThis.__fastSubmitHarness.isModelPickerOpen())
    }
    await page.keyboard.press("Escape")
    assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.stops()), 1,
      `Escape must reach pending Stop from ${replaceSendButton ? "document" : "Send button"} focus`)
    assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.cancellations()), [],
      "the UI cannot claim a Stop before admission")
    await page.evaluate(() => globalThis.__fastSubmitHarness.acceptInitialStart("run-after-click"))
    assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.cancellations()), ["run-after-click"])
    assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.pendingInitialStart()), false)
    await page.close()
  }
})

test("streaming transcript updates leave the mounted composer textarea untouched while typing stays live", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", { configurable: true,
      value: { getItem: () => null, setItem() {}, removeItem() {} } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await page.waitForTimeout(100)
  const before = await page.evaluate(() => ({
    textarea: globalThis.__fastSubmitHarness.textareaRenders(),
    stream: globalThis.__fastSubmitHarness.streamRenders(),
  }))
  await page.evaluate(() => globalThis.__fastSubmitHarness.stream("first fragment"))
  await page.waitForFunction((prior) => globalThis.__fastSubmitHarness.streamRenders() > prior, before.stream)
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.textareaRenders()), before.textarea)
  await textarea.fill("Edited while streaming")
  assert.equal(await textarea.inputValue(), "Edited while streaming")
  const afterTyping = await page.evaluate(() => ({
    textarea: globalThis.__fastSubmitHarness.textareaRenders(),
    stream: globalThis.__fastSubmitHarness.streamRenders(),
  }))
  await page.evaluate(() => globalThis.__fastSubmitHarness.stream("second fragment"))
  await page.waitForFunction((prior) => globalThis.__fastSubmitHarness.streamRenders() > prior, afterTyping.stream)
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.textareaRenders()), afterTyping.textarea)
  assert.equal(await textarea.inputValue(), "Edited while streaming")
  assert.deepEqual(errors, [])
})

test("mounted draft slash menu is visible above the writing surface and supports scroll filter keyboard and add-menu entry", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("http://127.0.0.1/slash-mounted", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>' }))
  await page.goto("http://127.0.0.1/slash-mounted")
  await page.addScriptTag({ content: await buildBrowserBundle(true, true) })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  assert.deepEqual(await page.evaluate(() => globalThis.__slashDeliveryCatalogModels), [], "mount does not discover commands")
  assert.deepEqual(errors, [])
  await textarea.fill("/")
  const menu = page.getByRole("listbox")
  await menu.waitFor()
  const classes = await page.evaluate(() => [...new Set([...document.querySelectorAll("*")].flatMap((element) => [...element.classList]))])
  const styles = await compileStyles(await fs.readFile(path.join(ROOT, "app/globals.css"), "utf8"), { base: path.join(ROOT, "app"), onDependency() {} })
  await page.addStyleTag({ content: styles.build(classes) })
  const option = menu.getByRole("option").first()
  const visible = await option.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('[role="option"]') === element
  })
  assert.equal(visible, true, "the first slash option must be painted and hit-testable above the composer")
  const box = await menu.boundingBox()
  const editor = await page.getByTestId("codevalanche-composer-editor-row").boundingBox()
  assert.ok(box && editor && box.y + box.height <= editor.y, "slash commands open above the editor")
  assert.equal(await menu.evaluate((element) => element.scrollHeight > element.clientHeight), true)
  await menu.evaluate((element) => { element.scrollTop = element.scrollHeight })
  assert.ok(await menu.evaluate((element) => element.scrollTop) > 0)
  // The New task page has its title again since 22 Nov 2026 (c6bb54d786): one heading, inside the start page.
  assert.equal(await page.locator("h2").count(), 1)
  assert.equal(await page.locator('[data-testid="codevalanche-start-page-hero"] h2').count(), 1)
  await textarea.fill("/review39")
  await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 1)
  await textarea.press("Enter")
  await page.waitForFunction(() => document.activeElement === document.querySelector("textarea") && document.querySelector("textarea")?.value === "/review39 ")
  assert.equal(await menu.count(), 0)
  assert.equal(await textarea.evaluate((element: HTMLTextAreaElement) => element.selectionStart), "/review39 ".length)
  await textarea.fill("")
  await page.getByRole("button", { name: "studio.core.openAddMenu", exact: true }).click()
  await menu.waitFor()
  assert.equal(await textarea.inputValue(), "/")
  await textarea.press("ArrowDown")
  assert.equal(await menu.getByRole("option").nth(1).getAttribute("aria-selected"), "true")
  const optionCount = await menu.getByRole("option").count()
  for (let index = 1; index < optionCount - 1; index += 1) await textarea.press("ArrowDown")
  const lastOption = menu.getByRole("option").last()
  assert.equal(await lastOption.getAttribute("aria-selected"), "true")
  assert.equal(await lastOption.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('[role="option"]') === element
  }), true, "deep keyboard traversal keeps the active option painted inside its scroll container")
  await textarea.press("Escape")
  assert.equal(await menu.count(), 0)
  assert.deepEqual(errors, [])
})

test("mounted harness slash delivery invokes UI and refuses unsupported or stale commands without model forwarding", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("http://127.0.0.1/slash-delivery", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/slash-delivery")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addScriptTag({ content: await buildBrowserBundle(true, true, true) })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  assert.deepEqual(await page.evaluate(() => globalThis.__slashDeliveryCatalogModels), [], "mount does not discover commands")
  await textarea.fill("ordinary text")
  assert.deepEqual(await page.evaluate(() => globalThis.__slashDeliveryCatalogModels), [], "ordinary editing does not discover commands")
  await textarea.fill("/model ")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.isModelPickerOpen(), undefined, { timeout: 3_000 })
  assert.deepEqual(await page.evaluate(() => globalThis.__slashDeliveryCatalogModels), [], "app-owned typed UI command needs no native discovery")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(false))
  await textarea.fill("/model")
  await page.getByRole("option").click()
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.isModelPickerOpen(), undefined, { timeout: 3_000 })
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(false))
  await textarea.fill("/model ")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.isModelPickerOpen(), undefined, { timeout: 3_000 })
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(false))
  await textarea.fill("/restart ")
  await textarea.press("Enter")
  assert.equal(await textarea.inputValue(), "/restart ")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  assert.ok((await page.evaluate(() => globalThis.__slashDeliveryErrors)).some((message) => message.includes("Restart is unavailable")))
  await textarea.fill("/diff")
  const unavailable = page.getByRole("option")
  assert.equal(await unavailable.isDisabled(), true)
  assert.match(await unavailable.innerText(), /no changes to review/i)
  // Codex never interprets typed slash text: an unknown name is refused like the
  // Codex TUI's "Unrecognized command", and a leading space sends it as words.
  await textarea.fill("/not-a-command ")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__slashDeliveryErrors.some((message) => message.includes("/not-a-command")), undefined, { timeout: 3_000 })
  assert.equal(await textarea.inputValue(), "/not-a-command ")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "an unknown Codex command never reaches the model")
  assert.ok((await page.evaluate(() => globalThis.__slashDeliveryErrors)).includes("Unrecognized command /not-a-command. Start with a space to send it as text."))
  await textarea.fill(" /not-a-command ")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length === 1, undefined, { timeout: 3_000 })
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [{ modelId: "codex:gpt-a", prompt: " /not-a-command " }],
    "a leading space sends the exact text as ordinary words")
  await page.evaluate(() => globalThis.__fastSubmitHarness.resetRequests())
  await textarea.fill('/prompts:check FILE="two words.ts"')
  await textarea.press("Enter")
  await page.waitForFunction(() => document.querySelector("textarea")?.value === 'Expanded FILE="two words.ts"')
  // Expansion commits the text before its next-frame caret placement. Finish
  // that earlier interaction before fill() selects the next draft: Playwright
  // selects and inserts in separate browser operations.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  assert.deepEqual(await textarea.evaluate((element: HTMLTextAreaElement) => ({
    focused: document.activeElement === element,
    start: element.selectionStart,
    end: element.selectionEnd,
  })), { focused: true, start: 'Expanded FILE="two words.ts"'.length, end: 'Expanded FILE="two words.ts"'.length })
  assert.deepEqual(await page.evaluate(() => globalThis.__slashDeliveryExpansionCalls.map((input) => input.arguments)), ['FILE="two words.ts"'])
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "expansion stages text without sending")
  await page.evaluate(() => { globalThis.__slashDeliveryHoldExpansion = true })
  await textarea.fill("/prompts:check old")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__slashDeliveryExpansionCalls.length === 2)
  await textarea.fill("Newer draft")
  assert.equal(await textarea.inputValue(), "Newer draft", "editing installed the exact new draft while the expansion was held")
  await page.evaluate(async () => { globalThis.__slashDeliveryReleaseExpansion?.(); await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())) })
  assert.equal(await textarea.inputValue(), "Newer draft", "a stale expansion cannot replace an edited draft")
  await page.evaluate(() => { globalThis.__slashDeliveryWrongBinding = true; globalThis.__fastSubmitHarness.select("codex:gpt-b") })
  assert.equal(await page.evaluate(() => globalThis.__slashDeliveryCatalogModels.includes("account-b")), false, "model selection does not discover commands")
  await textarea.fill("/model")
  await page.waitForFunction(() => globalThis.__slashDeliveryCatalogModels.includes("account-b"))
  const errorsBefore = (await page.evaluate(() => globalThis.__slashDeliveryErrors)).length
  await textarea.fill("/prompts:check secret")
  await textarea.press("Enter")
  await page.waitForFunction((count) => globalThis.__slashDeliveryErrors.length > count, errorsBefore, { timeout: 3_000 })
  assert.equal(await page.evaluate(() => globalThis.__fastSubmitHarness.isModelPickerOpen()), false)
  assert.equal(await textarea.inputValue(), "/prompts:check secret")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "an invalid Codex catalog never turns a typed command into model text")
  await textarea.fill("/usr/bin/example")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length === 1, undefined, { timeout: 3_000 })
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [{ modelId: "codex:gpt-b", prompt: "/usr/bin/example" }], "an absolute path remains ordinary input")
  assert.deepEqual(errors, [])
})

test("typed /model, /effort and /fast with a value on Claude Code drive Codevalanche's own controls instead of being refused", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("http://127.0.0.1/slash-claude-values", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/slash-claude-values")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addScriptTag({ content: await buildBrowserBundle(true, true, true) })
  const textarea = page.locator("textarea")
  await textarea.waitFor()
  await page.evaluate(() => globalThis.__fastSubmitHarness.select("claude:gpt-c"))
  const selections = () => page.evaluate(() => globalThis.__fastSubmitHarness.selections())
  const errorCount = async () => (await page.evaluate(() => globalThis.__slashDeliveryErrors)).length
  // Claude Code reads "/model sonnet" itself; Codevalanche owns that control, so the
  // value goes to the picker's own selection on the same connection.
  await textarea.fill("/model claude-sonnet-9")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.selections().models.length === 1, undefined, { timeout: 3_000 })
  assert.deepEqual((await selections()).models, ["claude:claude-sonnet-9"])
  assert.equal(await textarea.inputValue(), "", "an applied control clears the typed command")
  await textarea.fill("/model gpt-c")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.selections().models.length === 2, undefined, { timeout: 3_000 })
  await textarea.fill("/model Sonnet")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.selections().models.length === 3, undefined, { timeout: 3_000 })
  assert.deepEqual((await selections()).models, ["claude:claude-sonnet-9", "claude:gpt-c", "claude:claude-sonnet-9"], "a unique word of the label finds the model")
  await textarea.fill("/effort high")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.selections().efforts.length === 1, undefined, { timeout: 3_000 })
  assert.deepEqual((await selections()).efforts, ["high"])
  // A value Codevalanche cannot match opens the control rather than guessing.
  await textarea.fill("/model gpt-a")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.isModelPickerOpen(), undefined, { timeout: 3_000 })
  assert.equal((await selections()).models.length, 3, "another harness's model is never selected from a Claude command")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setModelPickerOpen(false))
  await textarea.fill("/effort extreme")
  await textarea.press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.selections().effortPickerOpens === 1, undefined, { timeout: 3_000 })
  assert.deepEqual((await selections()).efforts, ["high"])
  const before = await errorCount()
  await textarea.fill("/fast on")
  await textarea.press("Enter")
  await page.waitForFunction((count) => globalThis.__slashDeliveryErrors.length > count, before, { timeout: 3_000 })
  assert.equal((await page.evaluate(() => globalThis.__slashDeliveryErrors)).at(-1), "Fast mode is unavailable for the selected model.")
  assert.equal((await page.evaluate(() => globalThis.__slashDeliveryErrors)).some((message) => /without arguments/iu.test(message)), false,
    "no Claude control command is refused for carrying a value")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "none of these reach the model")
  // Codex's own /model takes no value, so the same words stay refused there.
  await page.evaluate(() => globalThis.__fastSubmitHarness.select("codex:gpt-a"))
  await page.waitForFunction(() => document.querySelector("textarea") !== null)
  const codexBefore = await errorCount()
  await textarea.fill("/model gpt-b")
  await textarea.press("Enter")
  await page.waitForFunction((count) => globalThis.__slashDeliveryErrors.length > count, codexBefore, { timeout: 3_000 })
  assert.match((await page.evaluate(() => globalThis.__slashDeliveryErrors)).at(-1) ?? "", /without arguments/iu)
  assert.equal((await selections()).models.length, 3)
  assert.deepEqual(errors, [])
})

test("the slash menu says who runs each command: the harness itself or Codevalanche", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  await page.route("http://127.0.0.1/slash-owner", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>' }))
  await page.goto("http://127.0.0.1/slash-owner")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addScriptTag({ content: await buildBrowserBundle(true, true, true) })
  await page.locator("textarea").waitFor()
  await page.evaluate(() => {
    globalThis.__slashProbeCommands = [
      { name: "compact", description: "Compact", delivery: { kind: "native" }, provenance: "codex-pinned" },
      { name: "mcp", description: "Open settings", delivery: { kind: "ui", target: "settings" }, provenance: "codex-pinned" },
      { name: "status", description: "Status", delivery: { kind: "unsupported", reason: "native-tui-only" }, provenance: "codex-pinned" },
      { name: "prompts:check", description: "Custom prompt", delivery: { kind: "prompt", sourceId: "a".repeat(64) }, provenance: "codex-custom-prompt" },
    ]
  })
  await page.locator("textarea").fill("/")
  await page.waitForFunction(() => document.querySelector('[id="slash-menu-compact"]') !== null, undefined, { timeout: 3_000 })
  const owners = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[role="option"]')].map((option) => [
    option.id.replace(/^slash-menu-/u, ""), option.querySelector('[data-testid="codevalanche-slash-command-owner"]')?.textContent ?? null,
  ])))
  assert.deepEqual({ compact: owners.compact, status: owners.status, mcp: owners.mcp, "prompts:check": owners["prompts:check"], model: owners.model, settings: owners.settings }, {
    compact: "Codex", status: "Codex", mcp: "Codevalanche", "prompts:check": "Codevalanche", model: "Codevalanche", settings: "Codevalanche",
  }, "a command Codevalanche runs (a control, Settings, a prompt template) never wears the harness's name")
  assert.deepEqual(errors, [])
})

test("native Compact invalidates synchronously on model switch and rejects stale callbacks while the new catalog is held", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} } }))
  await page.addScriptTag({ content: await buildBrowserBundle(true, false, false, true) })
  await page.getByTestId("mounted-compact-open").waitFor()
  await page.getByTestId("mounted-compact-open").click()
  await page.waitForFunction(() => globalThis.__compactProperties.available)
  assert.equal(await page.getByTestId("mounted-compact").isEnabled(), true)

  await page.evaluate(() => { globalThis.__compactGuardCallback = globalThis.__compactProperties.onCompact })
  await page.locator("textarea").fill("Keep this draft.")
  await page.waitForFunction(() => (document.querySelector('[data-testid="mounted-compact"]') as HTMLButtonElement).disabled)
  assert.equal(await page.getByTestId("mounted-compact").isDisabled(), true, "manual Compact refuses a nonempty draft")
  await page.evaluate(() => globalThis.__compactGuardCallback())
  await page.waitForTimeout(50)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "even the previously eligible callback cannot submit over a draft")
  assert.equal(await page.locator("textarea").inputValue(), "Keep this draft.", "Compact preserves the draft bytes")
  await page.locator("textarea").fill("")
  await page.waitForFunction(() => !(document.querySelector('[data-testid="mounted-compact"]') as HTMLButtonElement).disabled)
  assert.equal(await page.getByTestId("mounted-compact").isEnabled(), true, "the same native session becomes eligible when the draft is empty")

  // UPDATED 11 Oct 2026 (owner: "NU este normal să fiu blocat dacă rulează un
  // agent"): a live writer no longer greys manual Compact out. Pressed, it
  // sends /compact through the send door, whose plan queues it for after the
  // live turn (tests/codevalanche-composer-live-run-open-controls.test.mts).
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await page.waitForTimeout(50)
  assert.equal(await page.getByTestId("mounted-compact").isEnabled(), true, "manual Compact stays live while the agent writes")
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [], "nothing is sent until it is pressed")
  assert.equal(await page.locator("textarea").inputValue(), "")
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  await page.waitForFunction(() => !(document.querySelector('[data-testid="mounted-compact"]') as HTMLButtonElement).disabled)

  const immediate = await page.evaluate(async () => {
    const oldCompact = globalThis.__compactProperties.onCompact
    globalThis.__compactHoldCatalog = true
    globalThis.__fastSubmitHarness.selectSync("codex:gpt-b")
    const disabled = (document.querySelector('[data-testid="mounted-compact"]') as HTMLButtonElement).disabled
    oldCompact()
    await Promise.resolve()
    return { disabled, requests: globalThis.__fastSubmitHarness.requests(), catalogs: globalThis.__slashDeliveryCatalogModels }
  })
  assert.equal(immediate.disabled, true, "the old capability disappears in the model-change commit, before any catalog response")
  assert.deepEqual(immediate.requests, [], "an old onCompact cannot dispatch on the new binding")
  assert.deepEqual(immediate.catalogs, ["account-a"], "the stale callback does not request another binding's catalog")

  await page.getByTestId("mounted-compact-open").click()
  await page.waitForFunction(() => Boolean(globalThis.__compactReleaseCatalog))
  assert.equal(await page.getByTestId("mounted-compact").isDisabled(), true, "held discovery cannot inherit the preceding model's capability")
  await page.evaluate(() => globalThis.__compactProperties.onCompact())
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  await page.evaluate(() => { globalThis.__compactHoldCatalog = false; globalThis.__compactReleaseCatalog!() })
  await page.waitForFunction(() => globalThis.__compactProperties.available)
  await page.getByTestId("mounted-compact").click()
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length === 1)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [{ modelId: "codex:gpt-b", prompt: "/compact" }])
  assert.deepEqual(errors, [])
})

test("the qualified0.160 local Compact adapter remains available without the old TUI catalog, keeps the draft guard and stays live during a run", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } }))
  await page.addScriptTag({ content: await buildBrowserBundle(true, false, false, true) })
  await page.evaluate(() => { (globalThis as any).__compactLocalAdapter = true })
  await page.getByTestId("mounted-compact-open").click()
  await page.waitForFunction(() => globalThis.__compactProperties.available)
  assert.equal(await page.getByTestId("mounted-compact").isEnabled(), true)
  await page.locator("textarea").fill("Retain this draft")
  await page.waitForFunction(() => !globalThis.__compactProperties.available)
  assert.equal(await page.getByTestId("mounted-compact").isDisabled(), true)
  assert.equal(await page.locator("textarea").inputValue(), "Retain this draft")
  await page.locator("textarea").fill("")
  await page.waitForFunction(() => globalThis.__compactProperties.available)
  // UPDATED 11 Oct 2026 (owner): a live run no longer refuses Compact. Pressed
  // during the run, /compact goes to the send door, which queues it for after
  // the live turn (tests/codevalanche-composer-live-run-open-controls.test.mts).
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(true))
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate(() => globalThis.__compactProperties.available), true)
  assert.equal(await page.getByTestId("mounted-compact").isEnabled(), true)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [])
  await page.getByTestId("mounted-compact").click()
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length === 1)
  assert.deepEqual(await page.evaluate(() => globalThis.__fastSubmitHarness.requests()), [{ modelId: "codex:gpt-a", prompt: "/compact" }])
  await page.evaluate(() => globalThis.__fastSubmitHarness.setRunning(false))
  assert.deepEqual(errors, [])
})

// Maintainer, 7 Dec 2026 (capture on 1.1.80.4): a long conversation put a wide "Long conversation...
// Send anyway / New conversation with summary" band over the composer, and the composer's own Send
// did nothing: only "Send anyway" sent. Like Codex and Claude, Send always sends and the harness
// compacts on its own; the context meter in the composer stays the only, quiet, indicator.
test("a long conversation (84% of the context) sends on Enter at once, with no band over the composer", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, String(value)), removeItem: (key: string) => values.delete(key),
    } })
  })
  await page.addScriptTag({ content: await buildBrowserBundle(true, false, false, false, true) })
  await page.locator("textarea").waitFor({ timeout: 3000 }).catch(async () => { assert.fail(JSON.stringify({ errors, body: await page.locator("body").innerText() })) })
  await page.locator("textarea").press("Enter")
  await page.waitForFunction(() => globalThis.__fastSubmitHarness.requests().length === 1, undefined, { timeout: 3000 })
    .catch(() => assert.fail("Enter in a long conversation sent nothing"))
  assert.equal(await page.getByTestId("conversation-context-advisory").count(), 0, "no band over the composer")
  assert.equal(await page.getByRole("button", { name: "Send anyway", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "New conversation with summary", exact: true }).count(), 0)
  assert.deepEqual(errors, [])
})

async function buildBrowserBundle(permissionReady = true, slashProbe = false, deliveryProbe = false, compactProbe = false, advisoryProbe = false): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler, panel, binding, capability, adapters] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
    compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatPanel.tsx")),
    compile(path.join(ROOT, "app/studio/_components/codevalancheComposerFastModeBinding.ts")),
    compile(path.join(ROOT, "lib/ai/codevalancheComposerFastModeCapability.ts")),
    compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapters.ts")),
  ])
  const emptyComponent = `const React = require("react"); const Empty = () => null;`
  const empty = (names: string[]) => `${emptyComponent} ${names.map((name) => `exports.${name} = Empty;`).join(" ")}`
  const admissionSources = await Promise.all([
    readFunctionDeclaration("lib/ai/codevalancheProviderContracts.ts", "isCodevalancheAgentDefaultRunChoice"),
    ...["openSubmissionSlot", "releaseSubmissionSlotIfIdle", "prepareExistingConversationSubmission", "submitDraftAfterPermission"]
      .map(name => readFunctionDeclaration("app/studio/_components/containers/agentChatSubmitAdmissionActions.ts", name)),
  ])
  const modules: Record<string, string> = {
    ...await buildCodevalancheSharedBrowserModules(),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    panel,
    "./codevalancheStudioComposerQuoteSources": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerQuoteSources.ts")),
    "./codevalancheVoiceModeComposerDraft": await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeComposerDraft.ts")),
    "./useCodevalancheStudioVoiceReply": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioVoiceReply.ts")),
    "./codevalancheStudioRequestDrafts": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioRequestDrafts.ts")),
    "@/lib/agent/codevalancheAgentStudioPendingApproval": `exports.listCodevalancheAgentStudioPendingApprovals = projection => projection?.pendingApproval ? [...(projection.olderPendingApprovals ?? []), projection.pendingApproval] : [];`,
    "./CodevalancheStudioChatTranscriptView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTranscriptView.tsx")),
    "./useCodevalancheStudioNewTaskScreen": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioNewTaskScreen.ts")),
    "./CodevalancheStudioChatComposerView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatComposerView.tsx")),
    "./connectedBrowserBridge.ts": await compile(path.join(ROOT, "app/studio/_components/connectedBrowserBridge.ts")),
    "./CodevalancheConnectedBrowser": await compile(path.join(ROOT, "app/studio/_components/CodevalancheConnectedBrowser.tsx")),
    "./InlineChip": empty(["InlineChip"]),
    "./containers/studioChatAttachmentModel": "module.exports = require('@/app/studio/_components/containers/studioChatAttachmentModel');",
    "./CodevalancheStudioNativePermissionPicker": "module.exports = require('@/app/studio/_components/CodevalancheStudioNativePermissionPicker');",
    "./CodevalancheStudioSlashCommandMenu": "module.exports = require('@/app/studio/_components/CodevalancheStudioSlashCommandMenu');",
    "./CodevalancheStudioGoalObjectiveDialog": "module.exports = require('@/app/studio/_components/CodevalancheStudioGoalObjectiveDialog');",
    "./CodevalancheStudioSkillsPicker": "module.exports = require('@/app/studio/_components/CodevalancheStudioSkillsPicker');",
    "./codevalancheStudioQueuedSteerAvailability": "module.exports = require('@/app/studio/_components/codevalancheStudioQueuedSteerAvailability');",
    "./codevalancheChatModelPolicy": "module.exports = require('@/app/studio/_components/codevalancheChatModelPolicy');",
    "./codevalancheStudioGoalObjectiveModel": "module.exports = require('@/app/studio/_components/codevalancheStudioGoalObjectiveModel');",
    // 1.1.73.4 (34f48fc2b0) moved the Coordinator's effort lift into its own module; type-only imports.
    "./codevalancheCoordinatorEffort.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheCoordinatorEffort.ts")),
    // 8 Dec 2026: whose conversation this is in a Coordinator project (no level chip there) reads the agent window below.
    "./useCodevalancheStudioCoordinatorConversationRole.ts": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioCoordinatorConversationRole.ts")),
    // An agent window opened by the Coordinator; none in this mount.
    // Conversation export and import menus; none is opened in this mount.
    "./CodevalancheConversationTransfer": "exports.translateConversationTransfer = (key) => key; exports.downloadConversationTransfer = async () => null; exports.downloadConversationMarkdown = async () => null; exports.CodevalancheConversationImportDialog = () => null;",
    "./CodevalancheStudioAgentWindowCoordinator.tsx": "exports.useCodevalancheStudioAgentWindowCoordinator = () => null; exports.CodevalancheStudioAgentWindowCoordinatorProvider = (props) => props.children;",
    "./codevalancheStudioProjectSwitchStatus": "module.exports = require('@/app/studio/_components/codevalancheStudioProjectSwitchStatus');",
    "./codevalancheStudioNavigationEvents": "module.exports = require('@/app/studio/_components/codevalancheStudioNavigationEvents');",
    "./CodevalancheStudioComposerEditorRow": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerEditorRow.tsx")),
    "./CodevalancheStudioComposerTextarea": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerTextarea.tsx")),
    "./useCodevalancheStudioComposerBootMilestones": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerBootMilestones.ts")),
    "./codevalancheStudioComposerReferenceActions": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerReferenceActions.ts")),
    "./useCodevalancheComposerVoiceSubmit": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerVoiceSubmit.ts")),
    "./codevalancheComposerVoiceModel.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheComposerVoiceModel.ts")),
    "./useCodevalancheStudioComposerSubmitActions": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts")),
    // The composer's editor sizing, extracted from the submit actions (7 Oct 2026); one row beside Send since 10 Oct 2026.
    "./useCodevalancheStudioComposerEditorLayout": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerEditorLayout.ts")),
    "./smartLargePaste": "module.exports = require('@/app/studio/_components/smartLargePaste');",
    "./codevalancheStudioComposerPasteModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerPasteModel');",
    "./codevalancheDesktopComposerShortcuts": "module.exports = require('@/app/studio/_components/codevalancheDesktopComposerShortcuts');",
    "./codevalancheStudioComposerFirstRun": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerFirstRun');",
    "./codevalancheComposerFastModeBinding": "module.exports = require('binding');",
    "./codevalancheStudioTasksHome": "module.exports = require('@/app/studio/_components/codevalancheStudioTasksHome');",
    "./codevalancheStudioSidebarOrganizerModel": "module.exports = require('@/app/studio/_components/codevalancheStudioSidebarOrganizerModel');",
    "./codevalancheStudioComposerTriggerModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerTriggerModel');",
    "./codevalancheStudioComposerQuoteModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerQuoteModel');",
    "./boot/CodevalancheStudioFirstSurfaceReadiness.tsx": "module.exports = require('@/app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness.tsx');",
    "./boot/codevalancheStudioComposerBootFocus.ts": "module.exports = require('@/app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts');",
    "./CodevalancheStudioChatTimeline": "module.exports = require('@/app/studio/_components/CodevalancheStudioChatTimeline');",
    "./transcript/CodevalancheStudioTranscriptCollapsedHistory": "module.exports = require('@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory');",
    "./transcript/useCodevalancheTranscriptWindow.ts": "module.exports = require('@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts');",
    "./transcript/timelineRowModel": "module.exports = require('@/app/studio/_components/transcript/timelineRowModel');",
    "./CodevalancheStudioDeferredChatTranscriptMount": "module.exports = require('@/app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount');",
    "./codevalancheStudioModelPickerGroups": "module.exports = require('@/app/studio/_components/codevalancheStudioModelPickerGroups');",
    "./codevalancheStudioComposerReferenceModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerReferenceModel');",
    binding,
    capability,
    adapters,
    "./codevalancheHarnessRuntimeAdapterObserver.ts": await compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts")),
    "./codevalancheHarnessRuntimeAdapterMetadata.ts": await compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapterMetadata.ts")),
    "../desktop/codevalancheCliLiveInputObserver.ts": await compile(path.join(ROOT, "lib/desktop/codevalancheCliLiveInputObserver.ts")),
    "@/app/studio/_components/codevalancheComposerFastModeBinding": "module.exports = require('binding');",
    "@/lib/ai/codevalancheComposerFastModeCapability": "module.exports = require('capability');",
    "../../../lib/ai/codevalancheComposerFastModeCapability.ts": "module.exports = require('capability');",
    "../../../lib/ai/codevalancheHarnessRuntimeAdapters.ts": "module.exports = require('adapters');",
    "../../../lib/ai/codevalancheHarnessRegistry.ts": `
      exports.findCodevalancheHarness = (id) => id === "codex" || id === "claude-code" ? { id } : null;
    `,
    "@/lib/localization/codevalancheStudioLocalization": `
      const composerCopy = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)};
      exports.translateCodevalancheStudio = (key, values) => {
        if (!key.startsWith("studio.composer.") && !key.startsWith("studio.conversationAdvisory.")) return key;
        let text = composerCopy[key];
        if (typeof text !== "string") return key;
        for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
        return text;
      };
      // The panel calls this hook unconditionally to localize transcript
      // bodies at render. A translator that has nothing makes every
      // localized lookup fall back to the English literal, which is what
      // this harness asserts against.
      exports.useCodevalancheStudioLocalization = () => ({ t: exports.translateCodevalancheStudio, translator: { has: () => false, t: exports.translateCodevalancheStudio, formattingLocale: "en-US" } });
      exports.translateCodevalancheStudioMessage = (message) => message.key; // Lot G — G1 (UI-14)
    `,
    "@/lib/localization/codevalancheRunStatusCopy": "exports.localizeCodevalancheRunStatusBody = (body) => body;",
    "next/navigation": "exports.useRouter = () => ({ push() {} });",
    "next/dynamic": `
      const React = require("react");
      module.exports = () => () => null;
    `,
    "lucide-react": `
      const React = require("react"); const Icon = (props) => React.createElement("span", props);
      for (const name of ["ArrowDown", "CornerDownLeft", "Sparkles", "Square"]) exports[name] = Icon;
    `,
    "@/app/_components/Spinner": empty(["Spinner"]),
    "@/components/ui/input": "exports.Input = 'input';",
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = React.forwardRef((props, ref) => React.createElement("button", {
        ref, type: props.type || "button", disabled: props.disabled, onClick: props.onClick,
        "aria-label": props["aria-label"], "data-follow-up-outcome": props["data-follow-up-outcome"],
      }, props.children));
    `,
    "@/components/ui/tooltip": `
      exports.SimpleTooltip = (props) => props.children;
    `,
    "@/components/ui/textarea": `
      const React = require("react");
      exports.Textarea = React.forwardRef((props, ref) => {
        globalThis.__fastTextareaRenders = (globalThis.__fastTextareaRenders || 0) + 1;
        return React.createElement("textarea", { ...props, ref });
      });
    `,
    "@/app/studio/_components/chatTimelineModel": "exports.isAgentRunRepresentedInConversation = () => false;",
    // Lot G — G1 (UI-14): the project switch status; no switch in this harness.
    "@/app/studio/_components/codevalancheStudioProjectSwitchStatus": "exports.describeCodevalancheStudioProjectSwitch = () => null;",
    // Lot G — G1 (UI-14 part 2): the failure sentence module (not reached here).
    "@/app/studio/_components/codevalancheStudioFailureMessage": "exports.formatCodevalancheStudioFailure = (key) => key; exports.readCodevalancheStudioFailureReason = () => null;",
    "@/app/studio/_components/smartLargePaste": "exports.buildStudioLargePasteFileIdentity = () => ({ fileName: 'paste.txt' });",
    "@/app/studio/_components/codevalancheStudioComposerPasteModel": `
      exports.buildStudioComposerPasteHandle = () => null; exports.decideStudioComposerPaste = () => ({ kind: "inline" });
    `,
    "@/app/studio/_components/codevalancheStudioComposerTriggerModel": `
      exports.buildStudioComposerTriggerTokenKey = () => ""; exports.insertStudioComposerTrigger = () => ({ value: "", cursor: 0 });
      exports.replaceStudioComposerTriggerToken = () => ({ value: "", cursor: 0 }); exports.resolveStudioComposerReferenceTriggerAt = () => null;
    `,
    "@/app/studio/_components/codevalancheStudioComposerReferenceModel": `
      exports.formatStudioComposerReference = () => ""; exports.formatStudioComposerReferenceRefusalNotice = () => "";
      exports.parseStudioComposerReference = () => ({ ok: false, refusal: { kind: "invalid" } });
    `,
    "@/app/studio/_components/codevalancheStudioComposerQuoteModel": "exports.revalidateStudioComposerQuoteReferences = () => ({ valid: [], stale: [] });",
    // The composer's one submit rule, and the two readiness answers it is
    // handed (audit 2026-09-11 #2/#14/#20). This mount is about Fast mode, so
    // each stands in with the permissive answer: a runnable model, a harness
    // with no reference-delivery claim, and the real list of conditions.
    "@/app/studio/_components/codevalancheStudioComposerSubmitGate":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerSubmitGate.ts")),
    // Lane B1 (R3 F4/F7): the one-press-send token and the no-model notice rule.
    // Dependency-free, so it compiles in real; neither fires in this mount (a
    // model is selected and no token is armed).
    "@/app/studio/_components/codevalancheStudioComposerFirstRun":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerFirstRun.ts")),
    "@/app/studio/_components/codevalancheStudioNavigationEvents":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNavigationEvents.ts")),
    "./codevalancheStudioNavigationEvents.ts":
      "module.exports = require('@/app/studio/_components/codevalancheStudioNavigationEvents');",
    "@/lib/ai/codevalancheNativePermission.ts":
      await compile(path.join(ROOT, "lib/ai/codevalancheNativePermission.ts")),
    // bffe39e55 made the submit gate reach the same module by RELATIVE specifier.
    // The bundle resolves ids by exact string, so it needs both spellings — and
    // both must be the one instance, or the gate would read a second copy.
    "../../../lib/ai/codevalancheNativePermission.ts":
      "module.exports = require('@/lib/ai/codevalancheNativePermission.ts');",
    // Catalog discovery is not performed in this mount; the real profile
    // normalizer and shared admission/readiness rule above still execute.
    "./codevalancheHarnessRegistry.ts": "module.exports = {};",
    "./codevalancheProviderContracts.ts": "module.exports = {};",
    "./providers/zcodeNativeModeContract.ts": "exports.CODEVALANCHE_ZCODE_NATIVE_MODES = [];",
    "@/app/studio/_components/codevalancheStudioComposerModelReadiness": `
      exports.resolveCodevalancheStudioComposerModelReadiness = ({ option }) =>
        ({ runnable: Boolean(option), reason: null });
    `,
    // A model is selected in this mount, so the no-model notice never fires.
    // Connections: the same module now also owns the panel's composer-model state (the captured harness that
    // feeds the permission picker and the Send refusal). That rule runs in real, so the cold-permission
    // refusal below is still the product's own answer; only the notice keeps its permissive stand-in.
    "./codevalancheStudioNoAiSignal": "exports.usePublishCodevalancheStudioNoAi = () => {};",
    "./codevalancheStudioComposerNoModelNotice": `
      const real = require('@/app/studio/_components/codevalancheStudioComposerNoModelNotice');
      module.exports = { ...real, resolveCodevalancheStudioPanelNoModelNotice: () => null };
    `,
    "@/app/studio/_components/codevalancheStudioComposerNoModelNotice":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerNoModelNotice.ts")),
    "./codevalancheStudioComposerSubmitGate": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerSubmitGate');",
    "./codevalancheStudioComposerSubmitGate.ts": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerSubmitGate');",
    "./codevalancheStudioResolvedModelSelection": "module.exports = require('@/app/studio/_components/codevalancheStudioResolvedModelSelection');",
    // Lot 4 (4B.3): the panel resolves ONE selection through this instead of
    // calling the readiness rule itself; the permissive answer is the same.
    "@/app/studio/_components/codevalancheStudioResolvedModelSelection": `
      exports.resolveCodevalancheStudioModelSelection = ({ requestedModelId, options }) => {
        const option = options.find((candidate) => candidate.id === requestedModelId) ?? null;
        return { runnable: Boolean(option), reason: null, option, modelId: option ? option.id : null, harnessId: null, connectionId: null };
      };
    `,
    // Lot 3b: the transcript window. Nothing here is long enough to window, so
    // the split renders every turn and the collapsed-history strip stays empty.
    "@/app/studio/_components/transcript/visibleWindow.ts": `
      exports.splitCodevalancheTranscriptTurns = (turns, window) => ({ collapsed: [], rendered: [...turns] });
    `,
    "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts": `
      exports.useCodevalancheTranscriptWindow = () => ({ window: { windowed: false, renderedFrom: 0 }, showEarlier: () => {}, showAll: () => {} });
    `,
    "@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory":
      "exports.CodevalancheStudioTranscriptCollapsedHistory = () => null;",
    "@/app/studio/_components/codevalancheStudioComposerReferenceDelivery": `
      exports.CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL = "references are not deliverable";
      exports.harnessDeclaresNativeComposerReferenceDelivery = () => false;
    `,
    "@/app/studio/_components/containers/studioChatAttachmentModel": "exports.buildStudioLargePasteRecoveryPrompt = (left, right) => left + right;",
    "@/app/studio/_components/codevalancheDesktopComposerShortcuts": await compile(path.join(ROOT, "app/studio/_components/codevalancheDesktopComposerShortcuts.ts")),
    "../../../lib/ui/keyboard-keymap.ts": await compile(path.join(ROOT, "lib/ui/keyboard-keymap.ts")),
    "../../../lib/ui/keyboard-shortcuts.ts": await compile(path.join(ROOT, "lib/ui/keyboard-shortcuts.ts")),
    "./keyboard-shortcut-catalog.ts": await compile(path.join(ROOT, "lib/ui/keyboard-shortcut-catalog.ts")),
    "@/lib/ui/keyboard-surface-context.ts": await compile(path.join(ROOT, "lib/ui/keyboard-surface-context.ts")),
    "./keyboard-keymap.ts": "module.exports = require('../../../lib/ui/keyboard-keymap.ts');",
    "./codevalancheComposerLiveDictationOverlay.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheComposerLiveDictationOverlay.ts")),
    "./keyboard-shortcuts.ts": "module.exports = require('../../../lib/ui/keyboard-shortcuts.ts');",
    "@/app/studio/_components/CodevalancheStudioModelPicker": empty(["CodevalancheStudioModelPicker"]),
    "./CodevalancheStudioRunOnPicker": `${empty(["CodevalancheStudioRunOnPicker"])} exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: "thisPc", pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = (input) => input.submitHere;`,
    "@/app/studio/_components/CodevalancheStudioEffortPicker": `
      const React = require("react");
      exports.CodevalancheStudioEffortPicker = (props) => React.createElement(React.Fragment, null,
        React.createElement("button", { type: "button", "data-testid": "codevalanche-effort-picker", onClick: () => { globalThis.__effortPickerOpens = (globalThis.__effortPickerOpens || 0) + 1; } }, "Effort"),
        props.fastMode?.available
          ? React.createElement("button", { type: "button", "data-testid": "mounted-fast-toggle", onClick: () => props.onFastModeChange(!props.fastModeEnabled) }, props.fastModeEnabled ? "Fast on" : "Fast off")
          : null);
    `,
    "@/app/studio/_components/CodevalancheStudioNativePermissionPicker": empty(["CodevalancheStudioNativePermissionPicker"]),
    "@/app/studio/_components/codevalancheChatModelPolicy": `
      exports.toCodevalancheChatModelPolicyOption = (model) => ({ ...model, defaultReasoningEffort: "medium" });
      exports.getChatModelAvailableIntelligence = () => ["low", "medium", "high"];
    `,
    "@/app/studio/_components/codevalancheStudioModelPickerGroups": "exports.getCodevalancheStudioModelDriverId = (model) => model.provider; exports.getCodevalancheStudioShownModelBrandDriverId = (input) => input.selectedModel?.provider ?? input.choice?.driverId ?? null;",
    "@/app/studio/_components/CodevalancheStudioSlashCommandMenu": empty(["CodevalancheStudioSlashCommandMenu"]),
    "@/app/studio/_components/CodevalancheStudioGoalCard": empty(["CodevalancheStudioGoalCard"]),
    // Lane L2-C: the goal dialog the + menu opens, and its mode rule.
    "@/app/studio/_components/CodevalancheStudioGoalObjectiveDialog": empty(["CodevalancheStudioGoalObjectiveDialog"]),
    "@/app/studio/_components/codevalancheStudioGoalObjectiveModel":
      "exports.resolveCodevalancheStudioGoalDialogMode = (goal) => goal && goal.status === 'active' ? 'change' : 'set';",
    "@/app/studio/_components/CodevalancheStudioUsageLimitBanner": empty(["CodevalancheStudioUsageLimitBanner"]),
    "@/app/studio/_components/CodevalancheStudioChatTimeline": empty(["ChatMessage"]),
    // This fixture has no transcript turns; its Fast request still imports the
    // pure row adapter, so keep the unrelated row surface inert here.
    "./transcript/CodevalancheStudioTranscriptTurnRows": "exports.CodevalancheStudioTranscriptTurnRows = () => null;",
    "./CodevalancheStudioComposerBannerStack": empty(["CodevalancheStudioComposerBannerStack"]),
    "./CodevalancheStudioComposerModelControls":
      await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerModelControls.tsx")),
    "./useCodevalancheComposerProjectContext":
      await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerProjectContext.ts")),
    "./useCodevalancheChatAttachmentPreview":
      await compile(path.join(ROOT, "app/studio/_components/useCodevalancheChatAttachmentPreview.ts")),
    "./codevalancheStudioFailureMessage":
      "module.exports = require('@/app/studio/_components/codevalancheStudioFailureMessage');",
    "@/app/studio/_components/transcript/timelineRowModel": "exports.deriveTranscriptRows = () => []; exports.planTranscriptForkPresentation = () => ({ dividers: new Map(), labels: new Map() });",
    "@/app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount": empty(["CodevalancheStudioDeferredChatTranscriptMount"]),
    "@/app/studio/_components/ContextWindowMeter": compactProbe ? `
      const React = require("react");
      exports.ContextWindowMeter = (props) => {
        globalThis.__compactProperties = props.compaction;
        return React.createElement(React.Fragment, null,
          React.createElement("button", { type: "button", "data-testid": "mounted-compact-open", onClick: props.compaction.onOpen }, "Context"),
          React.createElement("button", { type: "button", "data-testid": "mounted-compact", disabled: !props.compaction.available, onClick: props.compaction.onCompact }, "Compact"));
      };` : empty(["ContextWindowMeter"]),
    "@/lib/ui/interaction-styles": "exports.PLATFORM_ICON_MD_CLASS = '';",
    // The conversation's class constants (16 Nov 2026), compiled from the real file: they import nothing of their own.
    "@/lib/ui/conversation-styles": await compile(path.join(ROOT, "lib/ui/conversation-styles.ts")),
    "@/lib/ui/codevalanche-appearance-density.ts": "exports.codevalancheDensityScale = () => 1;",
    "@/lib/ui/codevalancheAppearanceRuntime.ts": "exports.useCodevalancheAppearance = () => ({ state: { uiDensity: 'comfortable' } });",
    "@/lib/ui/codevalancheKeymapRuntime.ts": "exports.useCodevalancheKeymap = () => ({});",
    "@/lib/ui/keyboard-keymap.ts": "module.exports = require('../../../lib/ui/keyboard-keymap.ts');",
    "@/lib/codevalanche/workspace/workspaceConversationTypes.ts": `
      exports.DRAFT_WORKSPACE_CONVERSATION_ID = "draft"; exports.isDraftWorkspaceConversationId = (id) => id === "draft";
    `,
    "@/app/studio/_components/codevalancheStudioSidebarOrganizerModel": `
      exports.readCodevalancheStudioSidebarOrganizerState = () => ({ tasksHomeWorkspaceId: null }); exports.resolveTasksHomeWorkspace = () => null;
    `,
    "@/app/studio/_components/codevalancheStudioTasksHome": "exports.ensureCodevalancheStudioTasksHomeWorkspaceId = async () => 'tasks';",
    "@/lib/desktop/codevalancheDesktopModeClient": `
      exports.pickCodevalancheDesktopWorkspaceFolderFromGlobal = async () => null; exports.readCodevalancheDesktopModeFromGlobal = () => ({ enabled: true });
    `,
    // Capture the actual mounted emitter without a native shell or credentials.
    "@/lib/desktop/codevalancheDesktopBootMilestoneClient.ts":
      "globalThis.__bootSamples = []; exports.reportCodevalancheDesktopBootMilestone = (event, extra) => { globalThis.__bootSamples.push({ event, extra }); return true; };",
    "@/lib/desktop/codevalancheDesktopBootRequestTiming.ts":
      await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopBootRequestTiming.ts")),
    // VITEZA 0001: the timing module reads the in-flight registry it now shares with the boot summary.
    "./codevalancheDesktopBootRequestsInFlight.ts":
      await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopBootRequestsInFlight.ts")),
    "@/lib/desktop/codevalancheDesktopBootRequestsInFlight.ts": "module.exports = require('./codevalancheDesktopBootRequestsInFlight.ts');",
    // a58e8257f: the panel tells the SIDECAR the boot is over from the same
    // commit that reports the milestone above. The real module is dependency-free
    // and documented to swallow its own `fetch` failure, so this mount runs it.
    "@/lib/desktop/codevalancheDesktopStudioInteractiveClient.ts":
      await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopStudioInteractiveClient.ts")),
    // No layout gate is mounted here. Use the real boot predicates so new
    // diagnostics are also exercised by this mounted composer regression.
    "@/app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness.tsx":
      "exports.useCodevalancheStudioFirstSurfaceReadiness = () => ({ identityAdmitted: true, interactive: true, revealed: true });",
    "@/app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts":
      await compile(path.join(ROOT, "app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts")),
    "@/app/studio/_components/CodevalancheStudioSkillsPicker": empty(["CodevalancheStudioSelectedSkillChips"]),
    "@/app/studio/_components/CodevalancheStudioSkillsPickerModel": `
      exports.EMPTY_CODEVALANCHE_STUDIO_SKILL_CATALOG = { providerId: null, harnessId: null, skills: [] };
      exports.fetchCodevalancheStudioSkillCatalog = async () => exports.EMPTY_CODEVALANCHE_STUDIO_SKILL_CATALOG;
      exports.buildCodevalancheStudioSkillSelection = () => null; exports.toggleCodevalancheStudioSkillSelection = () => [];
    `,
    "./codevalancheStudioChatClipboard": "exports.extractClipboardAttachmentFiles = () => []; exports.normalizeClipboardAttachmentFiles = (files) => files;",
    // sidebar-ux (D24): the legacy Romanian failure lines are mapped at render time; the Fast
    // request path never reads them, so the map is stubbed like every other panel neighbour.
    "./codevalancheStudioLegacyRunStatusCopy": "exports.isCodevalancheStudioRuntimeWrittenTranscriptEntry = () => false; exports.retranslateCodevalancheStudioLegacyRunStatusCopy = (value) => value;",
    // accessibility / voice-mode / steering-queue / journal-fuzzer lanes added these panel neighbours;
    // none of them takes part in the Fast request path, so they are stubbed like the rest.
    "./CodevalancheStudioRunStatusAnnouncer": empty(["CodevalancheStudioRunStatusAnnouncer"]),
    "./CodevalancheComposerVoiceMode": empty(["CodevalancheComposerVoiceMode"]),
    "./codevalancheStudioComposerFollowUpNoticeModel": "exports.buildCodevalancheStudioComposerFollowUpNotice = () => null;",
    // #159: the panel counts the follow-up list by the list's own rule; no queue on the Fast request path.
    "./codevalancheStudioComposerFollowUpQueueModel": "exports.selectStudioComposerFollowUpListedRows = (queue) => queue.slice(); exports.selectStudioQueuedRowsNotYetInConversation = (rows) => rows.slice();",
    "./containers/studioChatModelRouting": "exports.supportsStudioChatAttachmentsModel = () => true;",
    // "Run on" another PC (18 Dec 2026): no other PC here, so the form submits as it is.
    "./CodevalancheStudioRunOnPicker": "exports.CodevalancheStudioRunOnPicker = () => null; exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: 'thisPc', pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = ({ submitHere }) => (event) => { void submitHere(event) };",
    // Emoji reactions (22 Dec 2026) have their own mounted test; here the transcript passes through.
    "./CodevalancheStudioMessageReactions": "exports.CodevalancheStudioMessageReactionsProvider = ({ children }) => children; exports.CodevalancheStudioMessageReactionButton = exports.CodevalancheStudioMessageReactionChips = () => null;",
    "./codevalancheResponseTimelineModel": "exports.hasCodevalancheTerminalVerdictInTranscript = () => false;",
    "../../../lib/agent/codevalancheAgentRunStatusTable.ts": await compile(path.join(ROOT, "lib/agent/codevalancheAgentRunStatusTable.ts")),
    // 28 Nov 2026: the transcript and the composer each sit in a panel boundary; here it only passes its children on.
    "./CodevalancheStudioPanelBoundary": "exports.CodevalancheStudioPanelBoundary = ({ children }) => children;",
    "./codevalancheStudioSlashCommands": `
      exports.detectCodevalancheStudioSlashCommandTrigger = () => null; exports.filterCodevalancheStudioSlashCommands = () => [];
      exports.moveCodevalancheStudioSlashCommandSelection = (index) => index; exports.normalizeCodevalancheStudioHarnessSlashCommands = () => [];
      exports.replaceCodevalancheStudioSlashCommandToken = () => ({ value: "", cursor: 0 }); exports.appendCodevalancheRecipeCommands = (commands) => [...commands];
      // Recipes (adf48d78f) add a "/new-recipe" entry; the slash menu is off on this Fast path.
      exports.appendCodevalancheNewRecipeCommand = (commands) => [...commands];

      exports.resolveCodevalancheStudioSlashCommandAffordance = () => ({ state: "disabled", disabledReason: { key: "studio.composer.slashCommandsSelectProject" } });
      exports.resolveCodevalancheStudioNewTaskPlaceholderKey = () => "studio.core.askCodevalancheAnything";
    `,
    // Q64/Q63 (lane QA3): the composer's file picker route; not on the Fast request path.
    "./codevalancheStudioComposerAttachmentPicker": "exports.isCodevalancheStudioComposerAttachShortcut = () => false; exports.openCodevalancheStudioComposerAttachmentPicker = async () => 'html-input';",
    "@/lib/desktop/chat/codevalancheDesktopAttachmentPickerClient": "exports.readCodevalancheDesktopAttachmentPickerBridge = () => null;",
    "./codevalancheStudioChatPanelShared": `
      exports.STUDIO_ROUND_ICON_BUTTON_CLASS = ""; exports.CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS = "";
      exports.CHAT_INPUT_MIN_ROWS = 1; exports.CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID = "slash-menu";
      exports.formatComposerWorkspaceNameFromPath = () => "Workspace";
    `,
    // The companion is decoration mounted inside the composer form; this
    // bundle is about the Fast parameter, so it renders nothing here.
    "./CodevalancheStudioCompanionMount": empty(["CodevalancheStudioCompanionMount"]),
    // The mid-run pick note (owner, 14 Oct 2026): not on the Fast request path; mounted in its own suite.
    "./CodevalancheStudioComposerLiveSettingNote": empty(["CodevalancheStudioComposerLiveSettingNote"]),
    "./CodevalancheStudioChatAttachmentPreviewDialog": empty(["CodevalancheStudioChatAttachmentPreviewDialog"]),
    // Connections: a native profile still being discovered is now a visible Send refusal, so the cold mount
    // renders the model notice too (the refusal itself is asserted on the disabled Send and the refused Enter).
    "./CodevalancheStudioChatComposerAttachments": empty(["CodevalancheStudioChatPendingAttachments", "CodevalancheStudioComposerAddMenu", "CodevalancheStudioComposerReferenceChips", "CodevalancheStudioComposerReferenceMenu", "CodevalancheStudioComposerModelNotice"]),
    "./CodevalancheStudioChatProjectContextPicker": empty(["CodevalancheStudioChatProjectContextPicker"]),
    "./CodevalancheStudioComposerEnvironmentPicker": empty(["CodevalancheStudioComposerEnvironmentPicker"]),
    "./CodevalancheStudioRunOnPicker": `${empty(["CodevalancheStudioRunOnPicker"])} exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: "thisPc", pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = (_input, submitHere) => (event) => { void submitHere(event); };`,
    "./codevalancheStudioProjectPickerModel": "exports.codevalancheProjectNameFromPath = () => 'Project'; exports.normalizeCodevalancheProjectPath = (value) => value;",
    "./CodevalancheComposerVoiceRecorder": empty(["CodevalancheComposerVoiceRecorder"]),
    // The hook's contract includes the voice-mode preferences the composer reads
    // (voice dialogue gate); the stub returns the product defaults: off.
    // Favorites read Settings over HTTP; this suite has none, so the picker opens on the native catalog.
    "./useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
    "./useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
    "./useCodevalancheComposerVoiceDictation": "exports.useCodevalancheComposerVoiceDictation = () => ({ engine: null, transcribe: async () => '', voiceModePreferences: { voiceURI: null, rate: 1, turnEndSilenceMs: 900, muted: false, bargeIn: true } });",
    "./useCodevalancheStudioComposerFooterLayout": `
      const React = require("react"); exports.useCodevalancheStudioComposerFooterLayout = () => ({ composerFormRef: React.useRef(null), composerFooterLayout: "wide" });
    `,
    "./codevalancheStudioComposerBannerStackModel": "exports.buildCodevalancheStudioComposerBannerStack = () => [];",
    // Queued-row Steer availability (lane MB, 24 Sep 2026): not on the Fast request path.
    "@/app/studio/_components/codevalancheStudioQueuedSteerAvailability": "exports.buildCodevalancheStudioQueuedSteerPanelProps = () => ({ canSteerQueuedPrompt: false, queuedSteerDisabledReason: null });",
    "./CodevalancheStudioRunPlanHud": empty(["CodevalancheStudioRunPlanHud"]),
    "./codevalancheStudioRunPlanHudModel": "exports.buildCodevalancheStudioRunPlanHud = () => ({ visible: false });",
    "@/lib/agent/codevalancheConversationTasks.ts": "exports.selectShownCodevalancheConversationTasks = () => null;",
    "./codevalancheStudioChatPanelModel": `
      exports.ATTACHMENT_PREVIEW_MAX_ZOOM = 3; exports.ATTACHMENT_PREVIEW_MIN_ZOOM = 0.5; exports.ATTACHMENT_PREVIEW_ZOOM_STEP = 0.25;
      exports.buildChatMessageAttachments = () => []; exports.formatLatestAgentRunChatBody = () => "";
      exports.isReadableCodevalancheDesktopAssistantConversationEntry = () => false; exports.isVisibleChatConversationEntry = () => true;
      exports.isVisibleStudioChatLocalEntry = () => true; exports.projectCodevalancheStudioChangedFileEvidence = () => null;
      exports.resolveCodevalancheStudioComposerAttachmentAffordance = () => ({ disabledReason: null });
    `,
    "./containers/studioChatModelRouting.ts": "exports.supportsStudioChatAttachmentsModel = () => false;",
    // Retain the real conversation-key owner without loading the unrelated reducer.
    "./containers/studioConversationChatState": await compile(path.join(ROOT, "app/studio/_components/containers/studioConversationChatState.ts"), "buildStudioChatConversationKey"),
    "./containers/codevalancheStudioConversationProjection": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioConversationProjection.ts")),
    "./useCodevalancheStudioStablePendingPromptEntry": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioStablePendingPromptEntry.ts")),
    "@/app/studio/_components/transcript/useCodevalancheStudioTranscriptTurnSplit.ts": await compile(path.join(ROOT, "app/studio/_components/transcript/useCodevalancheStudioTranscriptTurnSplit.ts")),
    "./codevalancheDesktopAgentRunStorage.ts": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts")),
    // Item 2: the projection and the panel read the steer pieces of an answer.
    "./codevalancheStudioSteerSegments.ts": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioSteerSegments.ts")),
    "./containers/codevalancheStudioSteerSegments": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioSteerSegments.ts")),
    "./containers/agentChatComposerAdmission": await compile(path.join(ROOT, "app/studio/_components/containers/agentChatComposerAdmission.ts")),
    "./containers/agentChatStopRunActions": "exports.AgentChatComposerStopContext = require('react').createContext(null);",
    "./containers/agentChatBlockingSlot": await compile(path.join(ROOT, "app/studio/_components/containers/agentChatBlockingSlot.tsx")),
    "./onboarding/useCodevalancheFirstRunComposerBinding.ts": "exports.useCodevalancheFirstRunAuthorityGeneration = () => null; exports.readCodevalancheFirstRunComposerToken = () => null; exports.useCodevalancheFirstRunComposerBinding = () => undefined;",
    "../../../../lib/ui/codevalancheRenamedWebStorage.ts": await compile(path.join(ROOT, "lib/ui/codevalancheRenamedWebStorage.ts")),
    "../../../lib/ui/codevalancheRendererRowsForWrite.ts": await compile(path.join(ROOT, "lib/ui/codevalancheRendererRowsForWrite.ts")),
    // The one run status table the run storage reads (pure data, type-only imports).
    "../../../../lib/agent/codevalancheAgentRunStatusTable.ts": await compile(path.join(ROOT, "lib/agent/codevalancheAgentRunStatusTable.ts")),
    "./CodevalancheStudioChatCoordinationPanels": `
      exports.COMPOSER_SURFACE_BOTTOM_RADIUS_CLASS = "rounded-bottom"; exports.COMPOSER_SURFACE_RADIUS_CLASS = "rounded";
    `,
    "./codevalancheStudioAgentActivityVisibility": "exports.hasCodevalancheStudioAgentActivityToShow = () => false;",
    // The panel opens the boot's request budget when it reports
    // `studio.interactive`. Nothing in this suite boots, so the barrier is a
    // no-op here; it is listed because an unmapped require takes the page down.
    "@/lib/ui/codevalancheStudioBackgroundReads": "exports.admitCodevalancheStudioBootBackgroundReads = () => {};",
    entry: compileEntry(permissionReady,
      await readFunctionDeclaration("app/studio/_components/containers/agentChatStopRunActions.ts", "createAgentChatAdmissionCancelLatch"),
      admissionSources.join("\n"), slashProbe, deliveryProbe, compactProbe, advisoryProbe),
  }
  modules["@/lib/codevalanche/workspace/workspaceExecutionContext"] = await compile(path.join(ROOT, "lib/codevalanche/workspace/workspaceExecutionContext.ts"))
  modules["@/lib/desktop/codevalancheNativeCompactionCapability"] = await compile(path.join(ROOT, "lib/desktop/codevalancheNativeCompactionCapability.ts"))
  modules["./useCodevalancheStudioCompaction"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioCompaction.ts"))
  modules["./contextWindowUsage"] = await compile(path.join(ROOT, "app/studio/_components/contextWindowUsage.ts"))
  // Steering stage 4: the transcript paints queued and lost follow-ups as the person's own bubbles, and
  // Stop with words in the box asks the real stop-and-redirect rule (live-input table from the real registry).
  modules["./CodevalancheStudioMidRunMessage"] ??= await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioMidRunMessage.tsx"))
  modules["./codevalancheStudioMidRunMessageModel"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioMidRunMessageModel.ts"))
  modules["./codevalancheStudioFloatingMenuGeometry"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts"))
  modules["./containers/agentChatLostFollowUps"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatLostFollowUps.ts"))
  // n10-S5.7: the lost-message module reads the refused start's own files through these two.
  modules["./agentChatFollowUpAttachments.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatFollowUpAttachments.ts"))
  modules["./agentChatAttachmentSnapshot.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatAttachmentSnapshot.ts"))
  modules["./containers/agentChatSteerFiles"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatSteerFiles.ts"))
  modules["./agentChatFollowUpSubmitPlan.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"))
  modules["../../../../lib/ai/codevalancheComposerFollowUpContract.ts"] ??= await compile(path.join(ROOT, "lib/ai/codevalancheComposerFollowUpContract.ts"))
  modules["../generated/contracts/wire-constants/wire-constants.ts"] ??= await compile(path.join(ROOT, "lib/generated/contracts/wire-constants/wire-constants.ts"))
  // Drumul zilei (28 Nov 2026): the running placeholder names the other send key (Ctrl+Enter) from the real contract and registry.
  modules["../../../lib/ai/codevalancheComposerFollowUpContract.ts"] ??= "module.exports = require('../../../../lib/ai/codevalancheComposerFollowUpContract.ts');"
  modules["@/lib/ai/codevalancheComposerFollowUpContract"] ??= "module.exports = require('../../../../lib/ai/codevalancheComposerFollowUpContract.ts');"
  modules["./containers/agentChatFollowUpSubmitPlan.ts"] ??= modules["./agentChatFollowUpSubmitPlan.ts"]
  modules["./codevalancheStudioComposerRunningPlaceholder"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerRunningPlaceholder.ts"))
  if (!modules["../../../../lib/ai/codevalancheHarnessRegistry.ts"]) {
    const registry = await import(path.join(ROOT, "lib/ai/codevalancheHarnessRegistry.ts"))
    const liveInput = Object.fromEntries(registry.CODEVALANCHE_HARNESS_IDS.map((id: string) => [id, registry.resolveCodevalancheHarnessLiveInputCapability(id)]))
    const none = registry.resolveCodevalancheHarnessLiveInputCapability(null)
    modules["../../../../lib/ai/codevalancheHarnessRegistry.ts"] = `const table = ${JSON.stringify(liveInput)}; const none = ${JSON.stringify(none)};
      exports.resolveCodevalancheHarnessLiveInputCapability = (id) => (id && Object.hasOwn(table, id) ? table[id] : none);`
  }
  // QSV-03a: the slash catalog's owner and its pure freshness policy run for real (the clock is the page's own Date).
  modules["./useCodevalancheStudioSlashCatalog"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioSlashCatalog.ts"))
  // 28 Nov 2026 (Ș3): the slash catalog asks through the door; here it passes straight to this test's fetch.
  modules["../../../lib/client-runtime/codevalancheRouteRequest.ts"] = "exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);"
  modules["./codevalancheStudioSlashCatalogFreshness"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioSlashCatalogFreshness.ts"))
  // QSV-04: the decisions for the eleven UI commands and the adapters behind them run for real.
  modules["./codevalancheStudioUiCommandDecisions"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioUiCommandDecisions.ts"))
  modules["./codevalancheStudioUiCommandAdapters"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioUiCommandAdapters.ts"))
  // The panel's UI slash commands live in their own hook since the 800-line cap on the panel (Astra 104).
  modules["./useCodevalancheStudioHarnessUiCommands"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioHarnessUiCommands.ts"))
  // QSV-04 /copy: the transcript rule for the last finished answer runs for real.
  modules["./codevalancheStudioCopyableAnswer"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioCopyableAnswer.ts"))
  modules["./codevalancheStudioPeerMessagePresentation"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"))
  // 9 Nov 2026 (1.1.43 Coordinator projects): the composer reads each project's other folders.
  modules["./codevalancheStudioProjectFolders.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectFolders.ts"))
  // 28 Nov 2026 (Ș3): a new project from the picker goes through a time-limited request; these fixtures make none.
  modules["./codevalancheStudioWorkspaceCreateOnce.ts"] = "exports.createCodevalancheStudioWorkspaceOnce = (body) => fetch('/api/codevalanche/workspaces', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });"
  // Modules the panel gained after this map was written (97a76382a, 61a93ba8d and the first-run authority):
  // the unmapped ones threw "Unexpected mounted Fast dependency" before the textarea existed, so every test timed out.
  // The shared views the web remote also renders (extracted from the panel, transcript, composer and editor row).
  modules["./CodevalancheStudioChatMessageView"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatMessageView.tsx"))
  modules["./CodevalancheStudioComposerSurface"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerSurface.tsx"))
  modules["./CodevalancheStudioComposerEditorRowView"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerEditorRowView.tsx"))
  modules["./containers/agentChatComposerAdmission"] = await compile(path.join(ROOT, "app/studio/_components/containers/agentChatComposerAdmission.ts"))
  modules["./containers/agentChatBlockingSlot"] = await compile(path.join(ROOT, "app/studio/_components/containers/agentChatBlockingSlot.tsx"))
  modules["./containers/agentChatWatchedAnswer"] = await compile(path.join(ROOT, "app/studio/_components/containers/agentChatWatchedAnswer.ts"))
  // 24 Nov 2026 (NEWPROJ-24n): the shelf leaves out archived projects; none are archived here.
  modules["./project-settings/useCodevalancheStudioArchivedProjects.ts"] = "exports.useCodevalancheStudioArchivedProjects = () => ({});"
  modules["./onboarding/useCodevalancheFirstRunComposerBinding.ts"] = "exports.useCodevalancheFirstRunAuthorityGeneration = () => null;"
  // The editor row reads the Coordinator surface; this composer is not inside a Coordinator.
  modules["./codevalancheStudioCoordinatorContext.tsx"] = "exports.useCodevalancheStudioCoordinator = () => null;"
  // With no Coordinator surface the transcript never renders its Coordinator notices or activity.
  modules["./CodevalancheStudioAgentBands.tsx"] = "exports.CodevalancheStudioAgentBands = () => null;"
  modules["./CodevalancheStudioCoordinatorNotices.tsx"] = "exports.CodevalancheStudioCoordinatorEmpty = () => null; exports.CodevalancheStudioCoordinatorFirstGoalNotice = () => null; exports.CodevalancheStudioCoordinatorFinishedBar = () => null; exports.CodevalancheStudioCoordinatorNoAi = () => null; exports.CodevalancheStudioMissionWorkingIn = () => null; exports.CodevalancheStudioCoordinatorWatchLine = () => null; exports.shouldShowCoordinatorGreeting = () => false;"
  // The folder-trust card only renders for a pending Claude folder-trust question, which these fixtures never raise.
  // F1: the folder-trust gate before a Claude run runs for real (it only imports React).
  modules["./useCodevalancheStudioClaudeSettingsTrust"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioClaudeSettingsTrust.ts"))
  modules["./CodevalancheStudioCoordinatorActivity.tsx"] = "exports.CodevalancheStudioCoordinatorActivity = () => null;"
  modules["./CodevalancheStudioCoordinatorWorkedLine.tsx"] = "exports.CodevalancheStudioCoordinatorWorkedLine = () => null;"
  modules["./codevalancheStudioProjectKind.ts"] = "exports.useCodevalancheStudioProjectSetup = () => null;"
  modules["./CodevalancheStudioComposerStartPage"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerStartPage.tsx"))
  modules["./studioCreativeDock"] = await compile(path.join(ROOT, "app/studio/_components/studioCreativeDock.ts"))
  modules["./CodevalancheStudioConversationVideo"] = "exports.CodevalancheStudioConversationVideos = input => input.children ?? null;"
  modules["./CodevalancheStudioThreadNotStarted.tsx"] = "exports.CodevalancheStudioThreadNotStarted = input => input.children;"
  // Hands-free voice mode (sol/voce-hands-free): the transcript reads the voice-mode live store and renders its
  // live bubbles; both run for real (only React), and with voice mode off they show nothing.
  modules["./codevalancheVoiceModeLive.ts"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeLive.ts"))
  modules["./CodevalancheVoiceModeChat"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheVoiceModeChat.tsx"))
  modules["./codevalancheVoiceModeLive"] = "module.exports = require('./codevalancheVoiceModeLive.ts');"
  // The editor row offers hands-free only for a model that can take a turn; the pure rule runs for real.
  modules["@/lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts"] = await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts"))
  // Connections: the panel checks a captured run choice against the configured inventory. These fixtures never
  // capture one (selectedChatRunModelChoice stays unset), so the check must never run here.
  modules["./containers/agentChatNativeDefaultSelection.ts"] = "exports.isAgentChatRunChoiceAvailable = () => { throw new Error('captured run choices are not exercised here'); };"
  modules["../../../core/readExactSerializableRecord.ts"] = await compile(path.join(ROOT, "lib/core/readExactSerializableRecord.ts"))
  modules["@/lib/desktop/codevalancheDesktopHarnessCommandsClient"] = await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopHarnessCommandsClient.ts"))
  modules["./transcript/codevalancheTranscriptChangedFilesPlacement.ts"] = await compile(path.join(ROOT, "app/studio/_components/transcript/codevalancheTranscriptChangedFilesPlacement.ts"))
  modules["./codevalancheStudioProjectSidebarGroupsModel.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"))
  modules["./codevalancheStudioAppOwnFolder.ts"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioAppOwnFolder.ts"))
  modules["./codevalancheStudioProjectSidebarGroupsModel.ts"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"))
  modules["./codevalancheStudioPageHeartbeatModel.ts"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioPageHeartbeatModel.ts"))
  modules["@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"] = await compile(path.join(ROOT, "lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"))
  // P07 (5e0756e076): the client builds its route addresses from the generated catalog (pure, no imports).
  modules["../generated/contracts/workspace-routes/index.ts"] = await compile(path.join(ROOT, "lib/generated/contracts/workspace-routes/index.ts"))
  // 17ddd0228: the panel paints the conversation's chosen backdrop behind the transcript. It is decoration
  // with its own store and tests; these fixtures choose none, so it renders nothing here.
  modules["./CodevalancheStudioVisualPicker"] = "exports.ConversationBackdrop = () => null;"
  // d21a3e5877: the composer's New task folder actions moved to their own module; they run for real.
  modules["./codevalancheStudioNewTaskFolderActions"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNewTaskFolderActions.ts"))
  // d2b9b0219: the transcript publishes the files this conversation touched (for the Changes panel). Real module, React only.
  modules["./codevalancheStudioConversationTouchedFiles.ts"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioConversationTouchedFiles.ts"))
  // 483a1ad83 (stable shared UI hooks): the message view reads shared test ids. Real module, plain data.
  modules["@/components/ui/test-ids"] ??= await compile(path.join(ROOT, "components/ui/test-ids.ts"))
  // Imports the panel gained since (07b5fa551 conversation links, 67aab6431 handoff divider, 1.1.36 new task place,
  // voice progress cues). Pure modules run for real; views these fixtures never show render nothing.
  modules["@/lib/codevalanche/workspace/codevalancheConversationLink.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/workspace/codevalancheConversationLink.ts"))
  modules["./useCodevalancheComposerConversationLinks"] ??= await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerConversationLinks.ts"))
  // Message text keeps its words: the real link splitter, a plain element for a linked conversation.
  modules["./CodevalancheConversationLinkChip"] ??= `const React=require('react');const {splitCodevalancheConversationLinks}=require('@/lib/codevalanche/workspace/codevalancheConversationLink.ts');
    exports.CodevalancheConversationLinkedText=({text})=>React.createElement(React.Fragment,null,splitCodevalancheConversationLinks(text).map((part,index)=>typeof part==='string'?part:React.createElement('a',{key:index},part.title)));
    exports.CodevalancheComposerConversationLinks=()=>null;exports.CodevalancheConversationLinkChip=()=>null;`
  modules["./CodevalancheStudioHandoffDivider"] ??= "exports.CodevalancheStudioHandoffDivider = () => null;"
  modules["./CodevalancheStudioNewTaskPlace"] ??= "exports.CodevalancheStudioNewTaskPlace = () => null;"
  modules["./codevalancheStudioNewTaskPlaceModel"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNewTaskPlaceModel.ts"))
  // The editor row reads only the pure progress classifier (the cue player loads every locale's spoken phrases).
  // The composer's send slot (voice-mode redesign, 9 Nov 2026): its per-window store and the slot run for real;
  // voice mode itself is stubbed here, so the slot shows the ordinary Send. The live voice pieces render nothing.
  modules["./codevalancheVoiceModeSlot.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeSlot.ts"))
  modules["./CodevalancheComposerVoiceSendSlot"] ??= await compile(path.join(ROOT, "app/studio/_components/CodevalancheComposerVoiceSendSlot.tsx"))
  modules["@/components/ui/voice-live"] ??= "exports.VoiceLiveControl = () => null; exports.VoiceStartButton = () => null; exports.VoiceLiveGlow = () => null;"
  modules["./codevalancheVoiceModeCues"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeCues.ts"), "classifyCodevalancheVoiceProgress")
  // Use the reply projection's real rules for splitting spoken parts and tracking interruptions.
  modules["../../../lib/codevalanche/voice/codevalancheVoiceInterruption.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceInterruption.ts"))
  modules["../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"))
  modules["../../../lib/codevalanche/voice/codevalancheVoiceInterruption.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceInterruption.ts"))
  modules["./codevalancheVoiceModeOneAtATime.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeOneAtATime.ts"))
  modules["../../../lib/agent/codevalanchePeerMessageTurn.ts"] ??= await compile(path.join(ROOT, "lib/agent/codevalanchePeerMessageTurn.ts"))
  modules["../../../lib/projects/codevalancheProjectsContextBlock.ts"] ??= await compile(path.join(ROOT, "lib/projects/codevalancheProjectsContextBlock.ts"))
  modules["./codevalancheStudioNewTaskDraftCarry"] ??= "exports.carryCodevalancheStudioNewTaskDraft = () => { throw new Error('a new task draft carry is not exercised here'); };"
  // Surfaces beside the composer that this Fast/submit bundle does not exercise (each has its own tests).
  modules["./CodevalancheStudioProjectsAgentLinks.tsx"] ??= "exports.CodevalancheStudioProjectsAgentLinks = () => null;"
  modules["./codevalancheVoiceModeContract.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeContract.ts"))
  // f63: the "plan ready" row has its own tests; here no plan is ever finished, so it offers nothing.
  modules["./CodevalanchePlanReadyRow"] ??= "exports.CodevalanchePlanReadyRow = () => null;"
  modules["./codevalancheStudioPlanImplementation.ts"] ??= "exports.resolveCodevalancheStudioPlanImplementationOffer = () => null; exports.buildCodevalancheStudioPlanImplementationMessage = () => { throw new Error('a plan implementation is not exercised here'); };"
  modules["./CodevalancheStudioAgentActivityLedger"] ??="exports.AgentActivityLedger = () => null;"
  modules["./CodevalancheResponseTimeline"] ??= "exports.CodevalancheResponseTimeline = () => null;"
  modules["./CodevalancheStudioLiveTurnImages"] ??= "exports.CodevalancheStudioLiveTurnImages = () => null; exports.presentLiveGeneratedImage = (image) => image;"
  if (slashProbe) {
    for (const name of ["@radix-ui/react-slot", "@radix-ui/react-compose-refs", "class-variance-authority", "clsx", "tailwind-merge"]) modules[name] = await fs.readFile(runtimeRequire.resolve(name), "utf8")
    modules["@/components/ui/button"] = await compile(path.join(ROOT, "components/ui/button.tsx"))
    modules["@/components/ui/input"] = await compile(path.join(ROOT, "components/ui/input.tsx"))
    modules["@/components/ui/textarea"] = await compile(path.join(ROOT, "components/ui/textarea.tsx"))
    modules["@/lib/utils"] = await compile(path.join(ROOT, "lib/utils.ts"))
    modules["@/lib/ui/interaction-styles"] = await compile(path.join(ROOT, "lib/ui/interaction-styles.ts"))
    modules["./codevalancheStudioSlashCommands"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioSlashCommands.ts"))
    modules["@/app/studio/_components/CodevalancheStudioSlashCommandMenu"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioSlashCommandMenu.tsx"))
    modules["./codevalancheStudioComposerTriggerModel"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerTriggerModel.ts"))
    // The menu sits in the shared transient panel and shows the shared empty state (Astra 77).
    modules["@/components/ui/transient-panel"] = "exports.TransientPanel = (props) => props.children; exports.DetailsPopover = (props) => require('react').createElement('details', props);"
    for (const [id, code] of Object.entries(await screenStateBrowserModules())) modules[id] ??= code
    modules["./CodevalancheStudioChatComposerAttachments"] = `const React=require('react'); const {Button}=require('@/components/ui/button');
      exports.CodevalancheStudioComposerAddMenu=(props)=>React.createElement(Button,{variant:'unstyled',size:'unstyled',type:'button','aria-label':'studio.core.openAddMenu',onClick:props.onOpenSlashCommandMenu},'+');
      for(const name of ['CodevalancheStudioChatPendingAttachments','CodevalancheStudioComposerReferenceChips','CodevalancheStudioComposerReferenceMenu','CodevalancheStudioComposerModelNotice']) exports[name]=()=>null;`
    modules["lucide-react"] = "const React=require('react');module.exports=new Proxy({}, {get:()=>props=>React.createElement('span',props)});"
  }
  modules["@/lib/localization/codevalancheStudioLocalization.ts"] = "module.exports = require('@/lib/localization/codevalancheStudioLocalization');"
  modules["../../../lib/localization/codevalancheStudioLocalization.ts"] = "module.exports = require('@/lib/localization/codevalancheStudioLocalization');"
  // UI icons proxy: returns a lightweight span component for any imported icon name.
  modules["@/components/ui/icons"] ??= "const React = require('react'); module.exports = new Proxy({}, { get: (_, name) => name === '__esModule' ? true : (props) => React.createElement('span', props) });"
  // Visual dock stand-in: transcript wraps children in the dock provider, while no visual is docked here.
  modules["./CodevalancheStudioVisualDock"] ??= "exports.StudioVisualDockProvider = ({ children }) => children; exports.useStudioVisualDock = () => null; exports.CodevalancheStudioVisualDockPanel = () => null;"
  // Read-aloud stand-in: transcript provides a React context for voice preferences; speech playback is unused here.
  modules["./CodevalancheStudioReadAloud.tsx"] ??= "const React = require('react'); exports.CodevalancheStudioReadAloudPreferences = React.createContext(null); exports.CodevalancheStudioReadAloud = () => null;"
  // Account session hook stand-in: mid-run message checks session status; fixtures stay authenticated without sign-in prompts.
  modules["@/lib/codevalanche/session/useCodevalancheSession.ts"] ??= "const snapshot = { status: 'authenticated', session: null, isLoading: false }; exports.useCodevalancheSession = () => snapshot; exports.useCodevalancheSessionSelector = (selector) => selector(snapshot);"
  // Account entry client stand-in: sign-in entry is never triggered in these Fast composer fixtures.
  modules["@/lib/codevalanche/session/codevalancheAccountEntryClient"] ??= "exports.requestCodevalancheAccountEntry = async () => ({ ok: false });"
  // Bootstrap read-recovery module compiled from real source; aliases its single already-compiled timing dependency.
  modules["../../../../lib/desktop/codevalancheDesktopBootRequestTiming.ts"] ??= "module.exports = require('@/lib/desktop/codevalancheDesktopBootRequestTiming.ts');"
  modules["./boot/codevalancheStudioReadRecovery.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/boot/codevalancheStudioReadRecovery.ts"))
  // F01 (23 Dec 2026): these conversations belong to no Coordinator's team, so the box keeps its own words and no link asks for old history.
  modules["./useCodevalancheStudioComposerRecipient"] ??= "exports.useCodevalancheStudioComposerRecipient = () => null;"
  // What New task shows (N48, 23 Dec 2026) runs for real.
  modules["./useCodevalancheStudioNewTaskScreen"] ??= await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioNewTaskScreen.ts"))
  // The held Send reads the person's Stops from the real count.
  modules["./containers/agentChatReturnedFollowUp.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatReturnedFollowUp.ts"))
  modules["./agentChatLostFollowUps.ts"] ??= "module.exports = require('./containers/agentChatLostFollowUps');"
  await addMergedComposerModules(modules, file => compile(path.join(ROOT, file)))
  modules["./codevalancheStudioMessageReach"] ??= "exports.useCodevalancheStudioMessageReader = () => {};"
  await buildCodevalancheChromiumBundle({
    entry: 'require("zod")',
    serverPackageExports: new Set(["zod"]),
  }, modules)
  modules.zod = `module.exports=require(${JSON.stringify(runtimeRequire.resolve("zod"))})`
  await addGeneratedContracts(modules)
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected mounted Fast dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
}

/** The generated readers run for real, with whatever they import. A stand-in this fixture already has wins over the file. */
async function addGeneratedContracts(modules: Record<string, string>) {
  const load = async (file: string): Promise<string> => {
    const id = path.relative(ROOT, file).replaceAll("\\", "/")
    if (Object.hasOwn(modules, id)) return id
    const standIn = id.startsWith("lib/generated/") ? undefined
      : Object.keys(modules).find(key => /^(?:@|\.\.?)\//u.test(key) && [id, id.replace(/\.ts$/u, "")].some(name => key.endsWith("/" + name)))
    if (standIn) return standIn
    modules[id] = ""
    const code = await compile(file)
    const targets = new Map<string, string>()
    for (const { specifier } of commonJsModuleRequests(code)) {
      if (specifier.startsWith(".")) targets.set(specifier, await load(path.resolve(path.dirname(file), specifier)))
    }
    modules[id] = rewriteCommonJsModuleRequests(code, specifier => targets.get(specifier) ?? specifier)
    return id
  }
  for (const code of Object.values(modules)) for (const { specifier } of commonJsModuleRequests(code)) {
    const contract = /(?:^|\/)(generated\/contracts\/.+)$/u.exec(specifier)?.[1]
    if (contract && !Object.hasOwn(modules, specifier)) {
      modules[specifier] = `module.exports = require(${JSON.stringify(await load(path.join(ROOT, "lib", /\.ts$/u.test(contract) ? contract : contract + ".ts")))});`
    }
  }
}

async function compile(file: string, pureFunctionName?: string): Promise<string> {
  const source = pureFunctionName
    ? `export ${await readFunctionDeclaration(path.relative(ROOT, file), pureFunctionName)}`
    : await fs.readFile(file, "utf8")
  return ts.transpileModule(source, {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText
}

async function readFunctionDeclaration(relativePath: string, name: string): Promise<string> {
  const sourceFile = ts.createSourceFile(relativePath, await fs.readFile(path.join(ROOT, relativePath), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node.getText(sourceFile)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  assert.ok(declaration, `${name} must come from the production owner`)
  return declaration.replace(/^export\s+/, "")
}

function compileEntry(permissionReady: boolean, latchSource: string, admissionSource: string, slashProbe = false, deliveryProbe = false, compactProbe = false, advisoryProbe = false): string {
  return ts.transpileModule(`
    import React, { createRef, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { CodevalancheStudioChatPanel } from "panel";
    import { buildStudioChatConversationKey } from "./containers/studioConversationChatState";
    ${latchSource}
    const models = {
      "codex:gpt-a": { id: "codex:gpt-a", provider: "codex", source: "live-discovery", nativeFastMode: { parameterName: "serviceTierForTurn", parameterValue: "fast", supportedEffortsWhenEnabled: ["low", "medium"], defaultEffortWhenEnabled: "low" }, modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-a", harnessId: "codex" } },
      "codex:gpt-b": { id: "codex:gpt-b", provider: "codex", source: "live-discovery", nativeFastMode: { parameterName: "serviceTierForTurn", parameterValue: "fast" }, modelChoice: { connectionId: "account-b", driverId: "codex", modelId: "gpt-b", harnessId: "codex" } },
      "claude:gpt-c": { id: "claude:gpt-c", provider: "anthropic-cli", source: "live-discovery", nativeFastMode: { parameterName: "fast", parameterValue: "true" }, modelChoice: { connectionId: "account-c", driverId: "anthropic-cli", modelId: "gpt-c", harnessId: "claude-code" } },
      "claude:claude-sonnet-9": { id: "claude:claude-sonnet-9", label: "Claude Sonnet 9", provider: "anthropic-cli", source: "live-discovery", modelChoice: { connectionId: "account-c", driverId: "anthropic-cli", modelId: "claude-sonnet-9", harnessId: "claude-code" } },
    };
    globalThis.__slashProbeCommands = Array.from({length:40},(_,index)=>({name:'review'+String(index).padStart(2,'0'),description:'Review command '+index,delivery:{kind:'native'},provenance:'codex-pinned'}));
    if (${JSON.stringify(deliveryProbe)}) globalThis.__slashProbeCommands = [
      {name:'model',description:'Choose model',delivery:{kind:'ui',target:'model'}},
      {name:'diff',description:'Review changes',delivery:{kind:'ui',target:'diff'}},
      {name:'restart',description:'Restart',delivery:{kind:'unsupported',reason:'Restart is unavailable.'}},
      {name:'prompts:check',description:'Custom prompt',delivery:{kind:'prompt',sourceId:'a'.repeat(64)}},
    ];
    if (${JSON.stringify(deliveryProbe)}) for(const command of globalThis.__slashProbeCommands) command.provenance='codex-pinned';
    if (${JSON.stringify(compactProbe)}) globalThis.__slashProbeCommands = [{ name: 'compact', description: 'Compact session', delivery: { kind: 'native' }, provenance: 'codex-pinned' }];
    globalThis.__slashDeliveryErrors=[];
    globalThis.__slashDeliveryExpansionCalls=[];globalThis.__slashDeliveryCatalogModels=[];
    const commandClient=require('@/lib/desktop/codevalancheDesktopHarnessCommandsClient');
    globalThis.fetch=((original)=>async(url,init)=>{
      // F1: these fixtures' folders were already trusted for Claude; the trust question has its own tests.
      if(String(url).startsWith('/api/codevalanche/workspaces/')&&String(url).endsWith('/claude-settings-trust')) return new Response(JSON.stringify({ok:true,state:'trusted'}));
      if(String(url).startsWith('/api/codevalanche-desktop/harness-commands')) {
        if(init?.method==='POST') {
          const request=JSON.parse(init.body);globalThis.__slashDeliveryExpansionCalls.push(request);
          if(globalThis.__slashDeliveryHoldExpansion) await new Promise(resolve=>{globalThis.__slashDeliveryReleaseExpansion=resolve});
          return new Response(JSON.stringify({kind:'prompt',text:'Expanded '+request.arguments,identity:commandClient.codevalancheHarnessCommandIdentity(request)}));
        }
        const values=Object.fromEntries(new URL(String(url),'http://127.0.0.1').searchParams);
        globalThis.__slashDeliveryCatalogModels.push(values.connectionId);
        if (globalThis.__compactHoldCatalog) await new Promise(resolve => { globalThis.__compactReleaseCatalog = resolve });
        const identity=commandClient.codevalancheHarnessCommandIdentity(values);
        if(globalThis.__compactLocalAdapter){identity.runtimeVersion='0.160.0';identity.runtimeFingerprint='a'.repeat(64)}
        if(globalThis.__slashDeliveryWrongBinding)identity.driverId='wrong-driver';
        return new Response(JSON.stringify({schema:'codevalanche.harness-commands@2',status:'partial',harnessId:values.harnessId,connectionId:values.connectionId,
          identity,commands:globalThis.__slashProbeCommands.map(row=>globalThis.__compactLocalAdapter?{...row,provenance:'codevalanche-local'}:row),observedAt:new Date().toISOString(),limitations:globalThis.__compactLocalAdapter?['native-command-version-unreviewed','native-compaction-protocol-v1']:[],provenance:{kind:globalThis.__compactLocalAdapter?'codevalanche-local':'codex-pinned',source:globalThis.__compactLocalAdapter?null:'mounted-fixture'}}));
      }
      return original(url,init);
    })(globalThis.fetch.bind(globalThis));
    const requests = [];
    const queued = [];
    const selectedModelIds = [];
    const selectedEfforts = [];
    let stops = 0;
    let deferInitialStart = false;
    let replaceSendButton = true;
    const cancellations = [];
    let pendingSubmit = null;
    let admittedAttempt = null;
    let admissionLatch = null;
    let select;
    let setRunning;
    let setPickerOpen;
    let currentModelPickerOpen = false;
    let setPermissionReady;
    let setModelsLoading;
    let setStreamText;
    const summaryDrafts=[];
    function App() {
      const [modelId, setModelId] = useState("codex:gpt-a");
      const [running, updateRunning] = useState(false);
      const [submitting, setSubmitting] = useState(false);
      const [modelPickerOpen, updateModelPickerOpen] = useState(false);
      currentModelPickerOpen = modelPickerOpen;
      const [permissionsReady, updatePermissionsReady] = useState(${JSON.stringify(permissionReady)});
      // SOL-24n 0013: the model list reloading after a turn (the picker's spinner).
      const [modelsLoading, updateModelsLoading] = useState(false);
      globalThis.__renderedModelsLoading = modelsLoading;
      const [attachments, updateAttachments] = useState([]);
      globalThis.__renderedAttachments = attachments.map((file) => file.status).join();
      globalThis.__setAttachments = updateAttachments;
      globalThis.__noteStop = require("./containers/agentChatReturnedFollowUp.ts").noteAgentChatPersonStop;
      const [agentPrompt, updateAgentPrompt] = useState(${JSON.stringify(slashProbe || compactProbe ? "" : "Ship it")});
      const [streamText, updateStreamText] = useState("");
      const chatInputRef = React.useRef(null);
      const admissionCancelLatchRef = React.useRef(null);
      if (!admissionCancelLatchRef.current) admissionCancelLatchRef.current = createAgentChatAdmissionCancelLatch();
      admissionLatch = admissionCancelLatchRef.current;
      const isSubmittingRef = React.useRef(new Map());
      const activeConversationKeyRef = React.useRef("ws:conversation-1");
      globalThis.__fastStreamRenders = (globalThis.__fastStreamRenders || 0) + 1;
      select = setModelId;
      setRunning = updateRunning;
      setPickerOpen = updateModelPickerOpen;
      setPermissionReady = updatePermissionsReady;
      setModelsLoading = updateModelsLoading;
      setStreamText = updateStreamText;
      const model = models[modelId];
      const nativePermission = !permissionsReady ? null : model.modelChoice.harnessId === "codex"
        ? { contractId: "codex", value: "test-profile", native: { permissions: "test-profile" } }
        : { contractId: "claude-code", value: "default", native: { permissionMode: "default" } };
      const workspace = { id: "ws", name: "Workspace", rootDir: "C:/repo", gitInitialized: false };
      const input = { selectedWorkspace: workspace, setError() {} };
      const router = { push() {}, refresh() {} };
      const captureCurrentModelAuthorityTicket = () => ({ conversationKey: "ws:conversation-1", modelAuthorityIdentity: "account" });
      const isModelAuthorityTicketCurrent = () => true;
      const setSubmissionPresentation = () => {};
      const beginAgentChatSubmissionPresentation = () => null;
      const settleAgentChatSubmissionPresentation = () => null;
      const isDraftWorkspaceConversationId = () => false;

      const getActiveRunContext = () => ({ workspaceId: "ws", conversationId: "conversation-1", conversationKey: "ws:conversation-1" });
      const runWithCurrentModelAuthority = () => ({ started: true });
      const admitMaterializedChatDraft = ({ initialStartAttempt }) => ({ options: { initialStartAttempt } });
      const runCodevalancheDesktopAgentProtocolDraft = (_draft, _context, { initialStartAttempt }) => {
        admittedAttempt = initialStartAttempt;
        return Promise.resolve();
      };
      const trackPendingSend = () => {};
      const createRunPresentationScope = () => ({ setError() {} });
      const restoreSubmittedDraftToComposer = () => {};
      // a2416e0de: the sliced submit reads its optional ports (permission finalize/adopt, chat state)
      // straight from the factory's ports object; none of them is on this Fast path.
      const ports = {};
      ${admissionSource}
      return React.createElement(CodevalancheStudioChatPanel, {
        selectedWorkspace: workspace, workspaces: [workspace], conversationId: ${JSON.stringify(slashProbe && !compactProbe ? "draft" : "conversation-1")}, intakeReport: null,
        followUpHarnessLabel: model.modelChoice.harnessId === "codex" ? "Codex" : "Claude Code",
        conversation: ${advisoryProbe ? '{ id: "conversation-1", entries: [{ id: "prior", kind: "user", body: "Build a clock", createdAt: "2026-10-26T00:00:00Z" }] }' : compactProbe ? '{ id: "conversation-1", entries: [{ id: "prior", role: "assistant", body: "Previous turn" }] }' : 'null'},
        agentLoopHistory: [], sourceDecisionDiagnostics: [], activityLedger: null, latestRun: null, runPlan: {}, showInitialBrief: false,
        pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], queuedPrompts: [],
        localEntries: streamText ? [{ id: "stream", role: "assistant", title: "Assistant", status: "responding", body: streamText, createdAt: "2026-09-30T00:00:00.000Z", modelId, runId: "run-stream" }] : [],
        contextOccupancySnapshot: ${advisoryProbe ? '{status:"completed",occupancy:{kind:"retained_context",precision:"exact",source:"provider_reported",selectedModelId:"codex:gpt-a",connectionId:"account-a",activeContextTokens:168000,effectiveWindowTokens:200000}}' : 'null'},
        workspaceRevisionNotice: null, chatModelNotices: [], desktopAgentProjection: null, desktopAgentRunHistory: [], usageLimitWarning: null,
        onDismissUsageLimitWarning() {}, providerUsageLimitFlags: {}, activeGoal: null, conversationGoals: [], goalListVisible: false,
        goalNowMs: 0, goalActionPending: null, onCancelDesktopAgentRun() {}, onRecoverDesktopAgentRun() {}, onSubmitDesktopAgentUserQuestion() {},
        onApproveDesktopAgentApproval() {}, onDenyDesktopAgentApproval() {}, onPauseActiveGoal() {}, async onCompleteActiveGoal() { return true; },
        onResumeActiveGoal() {}, onStopActiveGoal() {}, desktopAgentRevertState: null, runningStatusLabel: "", runningMode: "write",
        runningElapsedMs: 0, latestReviewCompare: null, runningReviewCompare: null, copiedChatMessageId: null,
        collapsedChangedFilesByMessageId: {}, showScrollToBottom: false, chatScrollRef: createRef(), anchorSpacerRef: createRef(), chatInputRef,
        agentPrompt, composerReferences: [], onChangeComposerReferences() {}, pendingAttachments: attachments, isSubmittingPrompt: submitting,
        isRunningAgent: running, skillSelection: null, onChangeSkillSelection() {}, aiContextInspectorOpen: false, aiContextInspectorLoading: false,
        aiContextInspectorError: null, aiContextInspectorView: {}, aiContextDecisions: {}, chatModelPickerAnchor: null, chatModelPickerRef: createRef(),
        chatModelsStatus: modelsLoading ? "loading" : "ready", availableChatModelIntelligenceSet: new Set(["low", "medium", "high"]), chatModelFallbackNote: "",
        chatModelPickerOpen: modelPickerOpen, orderedChatModelOptions: modelsLoading ? [] : Object.values(models), selectedChatModel: modelsLoading ? null : model, nativePermission, nativePermissionPolicyReady: permissionsReady,
        onSelectNativePermission() {}, selectedChatModelId: modelId, selectedChatModelIntelligence: "medium", selectedChatModelIntelligenceLabel: "Medium",
        selectedChatModelShortLabel: modelId, selectedChatModelTriggerShortLabel: modelId, chatModelTriggerLabel: modelId, chatModelTriggerTitle: modelId,
        chatModelPickerView: "root", desktopModeEnabled: true, onScroll() {}, onScrollToBottom() {}, onReviewRunningChanges() {},
        followUpCapability: globalThis.__followUpCapability,
        onRunAgentLoop(event, submission, context) {
          (globalThis.__submitContexts ||= []).push(context?.followUpAlternate === true);
          event.preventDefault();
          requests.push({ modelId, prompt: chatInputRef.current?.value ?? agentPrompt, ...(submission ? { nativeParameter: submission.parameter } : {}) });
          if (deferInitialStart) {
            if (replaceSendButton) setSubmitting(true);
            pendingSubmit = submitDraftAfterPermission({
              isPermissionPolicyCurrent: () => true,
              draft: { id: "draft-1", conversationId: "conversation-1", body: "Ship it", attachments: [] },
              submittedModelId: modelId, submittedModel: model,
              modelAuthorityTicket: captureCurrentModelAuthorityTicket(),
            });
          }
        },
        onComposerValidationError(message) { (globalThis.__composerErrors ||= []).push(message); if(${JSON.stringify(deliveryProbe)})globalThis.__slashDeliveryErrors.push(message); }, onQueueAgentPrompt(submission) { queued.push(submission); }, onRemoveQueuedPrompt() {}, onMoveQueuedPrompt() {}, onMakeQueuedPromptNext() {},
        onEditQueuedPrompt() {}, onClearQueuedPrompts() {},
        onRefreshWorkspaceRevisionNotice() {}, onDismissWorkspaceRevisionNotice() {}, onChangeAgentPrompt: updateAgentPrompt,
        onAddAttachmentFiles() {}, onRemoveAttachment() {}, onDismissAttachmentFeedback() {}, onOpenAiContextInspector() {}, onCloseAiContextInspector() {},
        onRefreshAiContextInspector() {}, onSetAiContextDecision() {}, onCopyChatMessage() {}, onBranchChatMessage() {}, onToggleChangedFiles() {},
        onUndoChangedFiles() {}, onReviewFileDecision() {}, onReviewHunkDecision() {}, onApplyHunkChoices() {}, onReviewHunkComment() {},
        onReviewHunkCommentEdit() {}, onReviewHunkCommentDelete() {}, aiReviewDecisions: {}, aiReviewComments: {},
        isPendingInitialStartNow: () => admissionCancelLatchRef.current.hasPendingInitialStart("ws:conversation-1"),
        onStopAgentRun() {
          stops += 1;
          const attempt = admissionCancelLatchRef.current.attemptFor("ws:conversation-1");
          if (attempt) admissionCancelLatchRef.current.requestAttempt(attempt, async (runId) => {
            cancellations.push(runId);
            return true;
          });
        },
        onSetChatModelPickerOpen(value) { if(${JSON.stringify(deliveryProbe)})updateModelPickerOpen(value); }, onSelectChatModelIntelligence(level) { selectedEfforts.push(level); }, onSelectChatModelWithIntelligence() {}, onSelectChatModelId(id) { selectedModelIds.push(id); setModelId(id); },
        onSetChatModelPickerView() {}, onCreateConversationInWorkspace(workspaceId,summary) { summaryDrafts.push({workspaceId,summary}); },
      });
    }
    createRoot(document.getElementById("root")).render(React.createElement(App));
    globalThis.__fastSubmitHarness = {
      summaries: () => structuredClone(summaryDrafts),
      requests: () => structuredClone(requests),
      resetRequests: () => { requests.length = 0; },
      selections: () => ({ models: [...selectedModelIds], efforts: [...selectedEfforts], effortPickerOpens: globalThis.__effortPickerOpens || 0 }),
      queued: () => structuredClone(queued),
      stops: () => stops,
      deferInitialStart: (value) => { deferInitialStart = value; },
      replaceSendButton: (value) => { replaceSendButton = value; },
      pendingInitialStart: () => admissionLatch.hasPendingInitialStart("ws:conversation-1"),
      acceptInitialStart: async (runId) => {
        const accepted = await pendingSubmit;
        if (!accepted || !admittedAttempt) throw new Error("Existing Send did not reach run admission");
        await admissionLatch.consumeAttempt(admittedAttempt, runId, {
          workspaceId: "ws", conversationId: "conversation-1", conversationKey: "ws:conversation-1",
        });
        admissionLatch.clearAttempt(admittedAttempt);
      },
      cancellations: () => structuredClone(cancellations),
      select: (id) => select(id),
      selectSync: (id) => flushSync(() => select(id)),
      setRunning: (value) => setRunning(value),
      setModelPickerOpen: (value) => setPickerOpen(value),
      isModelPickerOpen: () => currentModelPickerOpen,
      setPermissionReady: (value) => setPermissionReady(value),
      setModelsLoading: (value) => setModelsLoading(value),
      composerErrors: () => [...(globalThis.__composerErrors || [])],
      stream: (value) => setStreamText(value),
      textareaRenders: () => globalThis.__fastTextareaRenders || 0,
      streamRenders: () => globalThis.__fastStreamRenders || 0,
    };
  `, {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: "fast-submit-entry.ts",
  }).outputText
}

declare global {
  var __compactProperties: { available: boolean; onOpen(): void; onCompact(): void }
  var __compactGuardCallback: () => void
  var __compactHoldCatalog: boolean
  var __compactReleaseCatalog: (() => void) | undefined
  var __slashDeliveryErrors: string[]
  var __slashDeliveryExpansionCalls: { arguments: string }[]
  var __slashDeliveryCatalogModels: string[]
  var __slashDeliveryHoldExpansion: boolean
  var __slashDeliveryWrongBinding: boolean
  var __slashDeliveryReleaseExpansion: (() => void) | undefined
  var __fastSubmitHarness: {
    summaries(): Array<{workspaceId: string; summary: string}>
    requests(): Array<{ modelId: string; prompt: string; nativeParameter?: { name: string; value: string } }>
    resetRequests(): void
    selections(): { models: string[]; efforts: string[]; effortPickerOpens: number }
    queued(): Array<{ bindingKey: string; parameter: { name: string; value: string } } | null>
    stops(): number
    cancellations(): string[]
    deferInitialStart(value: boolean): void
    replaceSendButton(value: boolean): void
    pendingInitialStart(): boolean
    acceptInitialStart(runId: string): Promise<void>
    select(modelId: string): void
    selectSync(modelId: string): void
    setRunning(value: boolean): void
    setPermissionReady(value: boolean): void
    setModelsLoading(value: boolean): void
    composerErrors(): string[]
    stream(value: string): void
    textareaRenders(): number
    streamRenders(): number
    setModelPickerOpen(value: boolean): void
    isModelPickerOpen(): boolean
  }
}
