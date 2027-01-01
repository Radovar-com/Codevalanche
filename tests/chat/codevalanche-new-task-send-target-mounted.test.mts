import assert from "node:assert/strict"
import test, { before, type TestContext } from "node:test"
import type { Page } from "@playwright/test"
import { buildFixture, mount } from "../_helpers/codevalancheNewTaskSendFixture.mts"

/**
 * A message goes to the conversation the person sees when they send it.
 *
 * Seen on 1.1.90 with three agents answering: "+", a word and Enter at once
 * either reached the previous conversation, or stayed unsent, or was drawn and
 * never answered. A pause of a few seconds hid it, so every test here types
 * with no pause and holds the answer the window would be waiting for.
 */

before(async () => { await buildFixture() }, { timeout: 300_000 })

const BOX = "#codevalanche-agent-composer textarea[aria-haspopup=listbox]"
const WORDS = "scurt"
type Send = "Enter" | "Send button"
const sends: Send[] = ["Enter", "Send button"]

const box = (page: Page) => page.locator(BOX).first()
const plus = (page: Page) => page.locator('a[href*="project-a"][href*="conversationId=draft-new"]').first()
const shown = (page: Page) => page.evaluate(() =>
  document.querySelector<HTMLElement>("[data-codevalanche-chat-conversation]")?.dataset.codevalancheChatConversation)
const waitShown = (page: Page, conversationId: string) => page.waitForFunction(id =>
  document.querySelector<HTMLElement>("[data-codevalanche-chat-conversation]")?.dataset.codevalancheChatConversation === id, conversationId)
const runs = (page: Page) => page.evaluate(() => probe.runs.map(run => [run.conversationId, run.prompt]))
const runsWith = async (page: Page, words = WORDS) => (await runs(page)).filter(([, prompt]) => prompt === words).map(([id]) => id)
const hold = (page: Page, ...kinds: string[]) => page.evaluate(kinds => { for (const kind of kinds) probe.hold[kind] = true }, kinds)
/** The page has run its timers, taken its answers and drawn them, and nothing it does next would show. */
/** The messages standing beside the box, each as its own bubble, by their words. */
const apart = (page: Page) => page.getByTestId("codevalanche-lost-message").evaluateAll(all => all.map(one => (one as HTMLElement).innerText.split("\n")[0]!.trim()))
const settled = (page: Page) => page.evaluate(() => probe.settled())
/** Lets the held answers go, and everything they still do happen. */
const release = async (page: Page, kind: string, fail = false) => {
  await page.evaluate(([kind, fail]) => { probe.hold[kind as string] = false; probe.release(kind as string, { fail: fail as boolean }) }, [kind, fail] as const)
  await settled(page)
}
const waitHeld = (page: Page, kind: string, count = 1) => page.waitForFunction(([kind, count]) => probe.held(kind as string) >= (count as number), [kind, count] as const)
/** Every request that carried the words into a conversation's queue. */
const queued = (page: Page, words = WORDS) => page.evaluate(words => probe.asks
  .filter(ask => /prompt-queue|steer/.test(ask.url) && ask.method !== "GET" && JSON.stringify(ask.body ?? "").includes(words)).map(ask => ask.url), words)
const drawn = (page: Page, words = WORDS) => page.evaluate(words => [...document.querySelectorAll("[data-codevalanche-chat-conversation] *")]
  .filter(node => !node.children.length && node.tagName !== "TEXTAREA" && node.textContent?.trim() === words).length, words)

async function submit(page: Page, how: Send) {
  if (how === "Enter") await page.keyboard.press("Enter")
  else await page.getByRole("button", { name: "Send message", exact: true }).first().click()
}

/** Three conversations started one after another, each still answering. */
async function threeBusy(page: Page, count = 3) {
  await box(page).waitFor()
  await page.waitForFunction(() => probe.asks.some(ask => ask.url.includes("/permissions") && ask.answered))
  for (const [index, word] of ["unu", "doi", "trei"].slice(0, count).entries()) {
    await plus(page).click()
    await waitShown(page, "draft-new")
    await page.waitForFunction(BOX => { const node = document.querySelector<HTMLTextAreaElement>(BOX); return node && !node.closest("[inert]") && !node.disabled && !node.readOnly }, BOX)
    await settled(page)
    await box(page).fill("RASPUNDE-INCET " + word)
    await page.keyboard.press("Enter")
    await waitShown(page, "made-" + (index + 1))
    await page.waitForFunction(count => probe.runs.length === count, index + 1)
  }
  await settled(page)
}

async function start(t: TestContext, count?: number) {
  const { page, errors } = await mount(t)
  page.setDefaultTimeout(15_000)
  await threeBusy(page, count)
  return { page, errors }
}

/** The words reached this conversation once, no other conversation, and are what the person sees there. */
async function reached(page: Page, conversationId: string, words = WORDS) {
  await waitShown(page, conversationId)
  await settled(page)
  assert.deepEqual(await runsWith(page, words), [conversationId])
  assert.equal(await page.evaluate(words => probe.asks.filter(ask => ask.method === "POST" && ask.url.endsWith("/agent/runs") && ask.body?.acceptedPrompt === words).length, words), 1, "nor does a second one wait for a connection")
  assert.deepEqual(await queued(page, words), [])
  assert.equal(await box(page).inputValue(), "")
  assert.equal(await drawn(page, words), 1)
}

for (const how of sends) for (const late of ["nothing", "route", "draft", "create", "run"]) {
  test(`"+", words and ${how} at once reach the new conversation once: ${late} answers late`, { timeout: 90_000 }, async t => {
    const { page, errors } = await start(t)
    if (late !== "nothing") await hold(page, late)
    await plus(page).click()
    await page.keyboard.type(WORDS)
    // A send this quick leaves New task before its page is ever read.
    if (late === "draft") await waitHeld(page, late)
    await submit(page, how)
    if (late !== "nothing") { await waitHeld(page, late); await settled(page) }
    assert.equal((await runsWith(page)).filter(id => id !== "made-4").length, 0)
    if (late !== "nothing") await release(page, late)
    await reached(page, "made-4")
    assert.deepEqual((await runs(page)).slice(0, 3).map(([id]) => id), ["made-1", "made-2", "made-3"])
    assert.deepEqual(errors, [])
  })
}

for (const how of sends) for (const late of ["create", "run", "conversation"]) {
  test(`"+" while the previous message is still leaving (${late} late): ${how} sends each message to its own conversation`, { timeout: 90_000 }, async t => {
    const { page } = await start(t, 2)
    await plus(page).click()
    await waitShown(page, "draft-new")
    await settled(page)
    await hold(page, late)
    await page.keyboard.type("RASPUNDE-INCET trei")
    await page.keyboard.press("Enter")
    await waitHeld(page, late)
    await plus(page).click()
    await page.keyboard.type(WORDS)
    assert.equal(await box(page).inputValue(), WORDS)
    assert.equal(await drawn(page, "RASPUNDE-INCET trei"), 0, "the previous message is not drawn in the new conversation")
    await submit(page, how)
    await settled(page)
    await release(page, late)
    await reached(page, "made-4")
    assert.deepEqual(await runsWith(page, "RASPUNDE-INCET trei"), ["made-3"])
    assert.equal(await drawn(page, "RASPUNDE-INCET trei"), 0)
  })
}

test("three new conversations sent before the first one exists each get their own message", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "create")
  for (const [index, words] of ["one", "two", "three"].entries()) {
    await plus(page).click()
    await page.keyboard.type(words)
    await page.keyboard.press("Enter")
    await waitHeld(page, "create", index + 1)
  }
  await release(page, "create")
  await reached(page, "made-3", "three")
  assert.deepEqual((await runs(page)).sort(), [["made-1", "one"], ["made-2", "two"], ["made-3", "three"]])
})

for (const late of ["route", "draft"]) test(`the late answer (${late}) does not bring New task back after the person opened another conversation`, { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await hold(page, late)
  await plus(page).click()
  await page.keyboard.type("unsent")
  await waitHeld(page, late)
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
  await release(page, late)
  assert.equal(await shown(page), "old")
  assert.equal(await box(page).inputValue(), "")
  await box(page).fill(WORDS)
  await page.keyboard.press("Enter")
  await reached(page, "old")
  assert.deepEqual(await runsWith(page, "unsent"), [])
})

test("two quick presses of \"+\" open one new conversation, and it gets the message once", { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await hold(page, "route", "draft")
  await plus(page).click()
  await plus(page).click()
  await page.keyboard.type(WORDS)
  await page.keyboard.press("Enter")
  await release(page, "route")
  await release(page, "draft")
  await reached(page, "made-4")
  assert.equal(await page.evaluate(() => probe.created.length), 4)
})

for (const how of sends) test(`a conversation that cannot be created leaves the words in the box on screen (${how}), and sending again sends once`, { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await hold(page, "create")
  await plus(page).click()
  await page.keyboard.type(WORDS)
  await submit(page, how)
  await waitHeld(page, "create")
  await release(page, "create", true)
  assert.equal(await shown(page), "draft-new")
  assert.equal(await box(page).inputValue(), WORDS)
  assert.deepEqual([await runsWith(page), await queued(page)], [[], []])
  await submit(page, how)
  await reached(page, "made-4")
})

test("a previous message that cannot get a conversation comes back beside the words typed since", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "create")
  await plus(page).click()
  await page.keyboard.type("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  await plus(page).click()
  await page.keyboard.type("second")
  await release(page, "create", true)
  assert.equal(await shown(page), "draft-new")
  assert.equal(await box(page).inputValue(), "second")
  assert.deepEqual(await apart(page), ["first"], "never joined to the words typed since")
  assert.deepEqual(await runs(page), [])
})

for (const failing of ["once", "until the window stops asking"]) test(`New task stays usable when its page cannot be read (${failing})`, { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await hold(page, "draft")
  await plus(page).click()
  await page.keyboard.type("sc")
  await waitHeld(page, "draft")
  await page.evaluate(() => probe.release("draft", { fail: true }))
  await settled(page)
  if (failing !== "once") while (await page.evaluate(() => probe.release("draft", { fail: true }))) await settled(page)
  await settled(page)
  await page.keyboard.type("urt")
  assert.equal(await box(page).inputValue(), WORDS)
  await page.keyboard.press("Enter")
  await release(page, "draft")
  await reached(page, "made-4")
})

test("words typed before \"+\" stay with the conversation they were typed in", { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await box(page).fill("for the third")
  await hold(page, "route")
  await plus(page).click()
  await page.keyboard.type(WORDS)
  assert.equal(await box(page).inputValue(), WORDS)
  await page.keyboard.press("Enter")
  await release(page, "route")
  await reached(page, "made-4")
  await page.locator('a[href*="conversationId=made-3"]').first().click()
  await waitShown(page, "made-3")
  await page.waitForFunction(BOX => document.querySelector<HTMLTextAreaElement>(BOX)?.value === "for the third", BOX)
  assert.deepEqual(await runsWith(page, "for the third"), [])
})

for (const late of ["route", "draft"]) {
  test(`the late answer (${late}) keeps the text, the cursor and the focus as they are`, { timeout: 90_000 }, async t => {
    const { page } = await start(t)
    await hold(page, late)
    await plus(page).click()
    await page.keyboard.type("before after")
    for (let step = 0; step < 6; step++) await page.keyboard.press("ArrowLeft")
    await waitHeld(page, late)
    await release(page, late)
    await page.keyboard.type(" and")
    assert.equal(await box(page).inputValue(), "before and after")
  })

  test(`Ctrl+N takes the next keys at once (${late} late)`, { timeout: 90_000 }, async t => {
    const { page } = await start(t)
    await hold(page, late)
    await page.locator("body").focus()
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press("Control+n")
    await page.keyboard.type(WORDS)
    await waitHeld(page, late)
    await page.keyboard.press("Enter")
    await release(page, late)
    await reached(page, "made-4")
  })

  test(`text pasted right after "+" lands in the new conversation (${late} late)`, { timeout: 90_000 }, async t => {
    const { page } = await start(t)
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
    await page.evaluate(words => navigator.clipboard.writeText(words), WORDS)
    await hold(page, late)
    await plus(page).click()
    await page.keyboard.press("Control+v")
    await waitHeld(page, late)
    await release(page, late)
    assert.equal(await box(page).inputValue(), WORDS)
    await page.keyboard.press("Enter")
    await reached(page, "made-4")
  })

  test(`text being composed (IME) when the answer arrives (${late} late) is neither cut nor doubled`, { timeout: 90_000 }, async t => {
    const { page } = await start(t)
    const keyboard = await page.context().newCDPSession(page)
    const compose = (text: string) => keyboard.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length })
    await hold(page, late)
    await plus(page).click()
    await compose("に")
    await compose("にほ")
    await waitHeld(page, late)
    await release(page, late)
    await compose("にほん")
    await keyboard.send("Input.insertText", { text: "日本" })
    assert.equal(await box(page).inputValue(), "日本")
    await page.keyboard.press("Enter")
    await reached(page, "made-4", "日本")
  })
}

/** "first" is on its way from New task, still without a conversation, and "+" has just opened the next one. */
async function firstLeavingNextOpen(t: TestContext) {
  const { page } = await start(t, 0)
  await hold(page, "create")
  await plus(page).click()
  await page.keyboard.type("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  return page
}
const permissions = (page: Page) => page.evaluate(() => Object.fromEntries(probe.runs.map(run => [run.prompt, run.body.nativePermission?.value])))
const FULL = ":danger-full-access"
async function pickFullAccess(page: Page) {
  await page.getByRole("button", { name: /AI app permissions/ }).first().click()
  await page.getByRole("menuitemradio", { name: /Full access/ }).click()
  await settled(page)
}

test("Full access chosen for the next task never reaches the message sent before it", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await pickFullAccess(page)
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  await box(page).fill("second")
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => probe.runs.length === 2)
  const sent = await permissions(page)
  assert.notEqual(sent.first, FULL)
  assert.equal(sent.second, FULL)
  assert.deepEqual(await page.evaluate(() => probe.asks.filter(ask => ask.method === "PATCH" && ask.url.includes("made-1") && ask.body?.permissionMode === ":danger-full-access").length), 0)
})

test("Full access chosen for a message stays with it, and the next task starts without it", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await pickFullAccess(page)
  await hold(page, "create")
  await box(page).fill("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  await plus(page).click()
  await page.keyboard.type("second")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create", 2)
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 2)
  const sent = await permissions(page)
  assert.equal(sent.first, FULL)
  assert.notEqual(sent.second, FULL)
})

test("another model chosen for the next task neither stops nor changes the message sent before it", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await page.getByRole("button", { name: /Select AI model/ }).first().click()
  await page.getByRole("menuitemradio", { name: /Luna/ }).click()
  await settled(page)
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.deepEqual(await page.evaluate(() => probe.runs.map(run => [run.prompt, run.conversationId, run.body.engine.selectedModelId])), [["first", "made-1", "codex:gpt-6.1-terra"]])
})

test("the message sent before \"+\" starts even when another conversation is open by then", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await settled(page)
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.deepEqual(await runs(page), [["made-1", "first"]])
  assert.equal(await shown(page), "old")
  assert.equal(await box(page).inputValue(), "")
})

test("two messages that both fail to get a conversation both come back", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await page.keyboard.type("second")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create", 2)
  await release(page, "create", true)
  assert.deepEqual([await box(page).inputValue(), ...await apart(page)].sort(), ["first", "second"], "each on its own")
  assert.deepEqual(await runs(page), [])
})

test("a message given back while the next one moved the window is shown by the next \"+\"", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await page.keyboard.type("second")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create", 2)
  // Only the last one to arrive succeeds: the first is refused after it was sent.
  await page.evaluate(() => { probe.hold.create = false; probe.release("create", { fail: true, first: true }) })
  await settled(page)
  await release(page, "create")
  await waitShown(page, "made-1")
  assert.deepEqual(await runs(page), [["made-1", "second"]])
  await plus(page).click()
  await waitShown(page, "draft-new")
  assert.equal(await box(page).inputValue(), "first")
  await plus(page).click()
  assert.equal(await box(page).inputValue(), "", "shown once, not for ever")
})

test("words typed in New task do not follow the person back into the conversation \"+\" was pressed in", { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await hold(page, "route")
  await plus(page).click()
  await page.keyboard.type("for the new one")
  await page.locator('a[href*="conversationId=made-3"]').first().click()
  await waitShown(page, "made-3")
  await release(page, "route")
  assert.equal(await shown(page), "made-3")
  assert.equal(await box(page).inputValue(), "")
})

test("Back after \"+\" leaves New task, and a message goes to the conversation shown", { timeout: 90_000 }, async t => {
  const { page } = await start(t)
  await plus(page).click()
  await page.waitForFunction(() => location.search.includes("draft-new"))
  await page.goBack()
  await waitShown(page, "made-3")
  await settled(page)
  assert.equal(await shown(page), "made-3")
  assert.equal(await box(page).inputValue(), "")
})

test("a message that cannot get a conversation after another one was opened comes back in New task", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
  await release(page, "create", true)
  assert.equal(await box(page).inputValue(), "", "the words stay out of a conversation they were not sent to")
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  assert.equal(await box(page).inputValue(), "first")
  assert.deepEqual(await runs(page), [])
})

async function openProject(page: Page, name: string) {
  await page.locator(".cv-sb-focus-project-switcher").first().click()
  await page.getByRole("menuitem", { name: new RegExp(name) }).or(page.getByRole("menuitemradio", { name: new RegExp(name) })).first().click()
  await page.waitForFunction(name => location.search.includes(name), name)
  await box(page).waitFor()
  await settled(page)
}

for (const answer of ["before", "after"]) for (const next of [true, false]) test(`a message refused ${answer} its project is opened again comes back there, once${next ? "" : ", also when it was left without \"+\""}`, { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  if (next) await plus(page).click()
  await openProject(page, "project-b")
  if (answer === "before") await release(page, "create", true)
  assert.equal(await box(page).inputValue(), "")
  await openProject(page, "project-a")
  await plus(page).click()
  await waitShown(page, "draft-new")
  if (answer === "after") await release(page, "create", true)
  await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === "first", BOX)
  await box(page).pressSequentially(" again")
  assert.equal(await box(page).inputValue(), "first again")
  await box(page).fill("")
  await plus(page).click()
  await settled(page)
  assert.equal(await box(page).inputValue(), "", "seen once, it is the person's to delete")
  assert.deepEqual(await runs(page), [])
})

test("a message refused while the next one is leaving waits for its turn in the box", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await plus(page).click()
  await page.keyboard.type("second")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create", 2)
  await page.evaluate(() => { probe.release("create", { fail: true, first: true }) })
  await settled(page)
  assert.equal(await box(page).inputValue(), "", "Enter now would send it behind the second message")
  await release(page, "create")
  await waitShown(page, "made-1")
  assert.deepEqual(await runs(page), [["made-1", "second"]])
  assert.equal(await box(page).inputValue(), "")
  await page.goBack()
  await waitShown(page, "draft-new")
  await settled(page)
  assert.equal(await box(page).inputValue(), "first")
})

test("a just created conversation opens again right after \"+\"", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await page.keyboard.type("first")
  await page.keyboard.press("Enter")
  await waitShown(page, "made-1")
  await hold(page, "route")
  await plus(page).click()
  await waitShown(page, "draft-new")
  await page.locator('a[href*="conversationId=made-1"]').first().click()
  await release(page, "route")
  await waitShown(page, "made-1")
})

/** Real presses, all handed to the browser at once: nothing waits for the page between them. */
async function burst(page: Page, open: "+" | "shortcut", words: string, busyMs: number) {
  await plus(page).scrollIntoViewIfNeeded()
  const target = await plus(page).boundingBox()
  assert.ok(target)
  const at = { x: target.x + target.width / 2, y: target.y + target.height / 2 }
  await page.mouse.move(at.x, at.y)
  const input = await page.context().newCDPSession(page)
  const sent: Promise<unknown>[] = []
  if (busyMs) sent.push(page.evaluate(ms => { setTimeout(() => { const end = performance.now() + ms; while (performance.now() < end); }, 0) }, busyMs))
  if (open === "+") for (const type of ["mousePressed", "mouseReleased"] as const)
    sent.push(input.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }))
  else for (const type of ["rawKeyDown", "keyUp"] as const)
    sent.push(input.send("Input.dispatchKeyEvent", { type, key: "n", code: "KeyN", windowsVirtualKeyCode: 78, modifiers: 2 }))
  for (const key of words) {
    const code = key === " " ? "Space" : "Key" + key.toUpperCase(), windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0)
    sent.push(input.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text: key }))
    sent.push(input.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode }))
  }
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
  sent.push(input.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter, text: "\r" }), input.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter }))
  await Promise.all(sent)
  await input.detach()
}

for (const open of ["+", "shortcut"] as const) for (const busyMs of [0, 400]) test(`every key pressed right after ${open} is in the new message, ${busyMs ? "with the window busy" : "with no pause"}`, { timeout: 180_000 }, async t => {
  // A page holds six answers at most, so the twelve turns take four pages.
  for (let window = 1; window <= 4; window++) {
    const { page, errors } = await start(t, 2)
    for (let made = 3; made <= 5; made++) {
      const words = "scrie repede tot textul " + String.fromCharCode(96 + made)
      await burst(page, open, words, busyMs)
      await page.waitForFunction(count => probe.runs.length === count, made)
      assert.deepEqual((await runs(page)).at(-1), ["made-" + made, words])
      await waitShown(page, "made-" + made)
      assert.equal(await box(page).inputValue(), "")
    }
    await settled(page)
    assert.equal((await runs(page)).length, 5)
    assert.deepEqual(await page.evaluate(() => probe.asks.filter(ask => /prompt-queue|steer/.test(ask.url) && ask.method !== "GET").map(ask => ask.url)), [])
    assert.deepEqual(errors, [])
    await page.close()
  }
})

for (const back of [false, true]) test(`a message sent before another conversation is opened still starts, in its own conversation${back ? ", and New task is free for the next one" : ""}`, { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
  if (back) {
    await plus(page).click()
    await page.keyboard.type("second")
    await page.keyboard.press("Enter")
    await waitHeld(page, "create", 2)
  }
  await release(page, "create")
  await page.waitForFunction(count => probe.runs.length === count, back ? 2 : 1)
  assert.deepEqual((await runs(page)).map(([, words]) => words).sort(), back ? ["first", "second"] : ["first"])
  assert.equal(new Set((await runs(page)).map(([id]) => id)).size, back ? 2 : 1)
  assert.equal((await runs(page)).some(([id]) => id === "old"), false)
  if (!back) assert.equal(await shown(page), "old")
  assert.equal(await box(page).inputValue(), "")
  assert.deepEqual(await queued(page, "first"), [])
})

test("a permission chosen after Send, before another conversation is opened, is the one the message runs with", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await pickFullAccess(page)
  await hold(page, "create")
  await box(page).fill("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  await page.getByTestId("codevalanche-native-permission-picker").first().click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.equal((await permissions(page)).first, ":read-only")
})

async function openOld(page: Page) {
  await page.locator('a[href*="conversationId=old"]').first().click()
  await waitShown(page, "old")
}
async function openMade(page: Page) {
  await page.locator('a[href*="conversationId=made-1"]').first().click()
  await waitShown(page, "made-1")
  await settled(page)
}

for (const when of ["before", "after"]) test(`two messages both stay when another conversation is opened ${when} the first one's run is asked for, and it cannot start`, { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await box(page).fill("second")
  await page.keyboard.press("Enter")
  await settled(page)
  await hold(page, "run")
  if (when === "before") await openOld(page)
  await release(page, "create")
  await waitHeld(page, "run")
  if (when === "after") await openOld(page)
  await release(page, "run", true)
  assert.equal(await box(page).inputValue(), "")
  await openMade(page)
  assert.deepEqual([await box(page).inputValue(), ...await apart(page)].sort(), ["first", "second"], "each on its own")
  assert.deepEqual(await runs(page), [])
})

test("a message with a file, left before it started, is sent once and does not wait in its box too", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "create")
  await plus(page).click()
  await page.keyboard.type("first")
  await page.evaluate(BOX => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    document.querySelector(BOX)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  }, BOX)
  await settled(page)
  await submit(page, "Send button")
  await waitHeld(page, "create")
  await openOld(page)
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  await openMade(page)
  assert.deepEqual(await runs(page), [["made-1", "first"]])
  assert.equal(await box(page).inputValue(), "")
})

test("a message that starts after its project was left does not bring the person back", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await openProject(page, "project-b")
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  assert.deepEqual(await runs(page), [["made-1", "first"]])
  assert.equal(await shown(page), "b-old")
})

test("a message that cannot get a conversation says so in the conversation opened meanwhile", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await openOld(page)
  await release(page, "create", true)
  assert.equal((await page.evaluate(() => probe.toasts)).length, 1, "said once")
  assert.deepEqual(await page.evaluate(() => probe.toasts.map(words => words.split(".")[0])), ["Your message was not sent"])
  assert.equal(await box(page).inputValue(), "")
  assert.deepEqual(await runs(page), [])
})

for (const leave of ["+", "another conversation"]) test(`another agent chosen after Send, before ${leave}, does not hold the message back`, { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await page.getByRole("button", { name: /Select AI model/ }).first().click()
  await page.getByRole("tab", { name: "Claude" }).click()
  await page.getByRole("menuitemradio", { name: /Opus of another agent/ }).click()
  await settled(page)
  if (leave === "+") await plus(page).click()
  else await openOld(page)
  await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.deepEqual(await page.evaluate(() => probe.runs.map(run => [run.conversationId, run.body.engine.selectedModelId, run.body.nativePermission?.contractId])), [["made-1", "codex:gpt-6.1-terra", "codex"]])
})

test("words edited in the created conversation are not doubled when their run cannot start", { timeout: 90_000 }, async t => {
  const page = await firstLeavingNextOpen(t)
  await openOld(page)
  await hold(page, "run")
  await release(page, "create")
  await waitHeld(page, "run")
  await openMade(page)
  await box(page).fill("first more")
  await release(page, "run", true)
  assert.equal(await box(page).inputValue(), "first more")
})

/** "New task" in Tasks, pressed with a project's conversation on screen. */
async function newInTasks(page: Page, ...late: string[]) {
  await page.getByRole("button", { name: "Tasks", exact: true }).first().click()
  await settled(page)
  await hold(page, ...late)
  await page.getByRole("button", { name: "New task", exact: true }).first().click()
}
/** What every "New task" of Tasks says when pressed; its button is gone by then, a shortcut or a menu is not. */
const pressAgain = (page: Page) => page.evaluate(async () => {
  dispatchEvent(new CustomEvent("codevalanche-studio-new-chat-requested", { detail: { workspaceId: "tasks" } }))
  await new Promise(done => requestAnimationFrame(done))
})
const madeIn = (page: Page) => page.evaluate(() => probe.runs.map(run => [run.prompt, run.body.workspace.id]))

for (const how of sends) for (const late of ["nothing", "route", "draft"]) test(`"New task" in Tasks, words and ${how} at once reach Tasks once: ${late} answers late`, { timeout: 90_000 }, async t => {
  const { page, errors } = await start(t, 0)
  await box(page).fill("stays")
  await newInTasks(page, late)
  await page.keyboard.type(WORDS)
  if (late !== "nothing") await waitHeld(page, late)
  if (how === "Enter") await submit(page, how)
  if (late !== "nothing") await release(page, late)
  if (how !== "Enter") { await waitShown(page, "draft-new"); await settled(page); assert.equal(await box(page).inputValue(), WORDS); await submit(page, how) }
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  assert.deepEqual(await madeIn(page), [[WORDS, "tasks"]])
  assert.equal(await box(page).inputValue(), "")
  assert.deepEqual(errors, [])
})

test("words typed right after \"New task\" in Tasks are not sent once the person went elsewhere, and wait there", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "route", "draft")
  await page.keyboard.type(WORDS)
  await page.keyboard.press("Enter")
  await page.getByRole("button", { name: "Projects", exact: true }).first().focus()
  await release(page, "route")
  await release(page, "draft")
  await waitShown(page, "draft-new")
  await settled(page)
  assert.deepEqual(await runs(page), [])
  assert.equal(await box(page).inputValue(), WORDS)
})

for (const fails of [false, true]) test(`words typed while the first task is being created ${fails ? "and could not be are in the next one, not sent unseen" : "are its message, in order"}`, { timeout: 90_000 }, async t => {
  const { page } = await mount(t, { noTasksHome: true })
  page.setDefaultTimeout(15_000)
  await threeBusy(page, 0)
  await page.getByRole("button", { name: "Tasks", exact: true }).first().click()
  await settled(page)
  await hold(page, "space")
  const press = () => page.getByTestId("board-conversations").getByRole("button", { name: /^New( individual)? task$/ }).first().click()
  await press()
  await page.keyboard.type("one ")
  await waitHeld(page, "space")
  if (fails) {
    await page.keyboard.press("Enter")
    await release(page, "space", true)
    assert.deepEqual(await runs(page), [])
    await hold(page, "space")
    await press()
    await waitHeld(page, "space")
  }
  await page.keyboard.type("two")
  await page.keyboard.press("Enter")
  await release(page, "space")
  if (fails) {
    await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === "one \ntwo", BOX)
    assert.deepEqual(await runs(page), [])
    await box(page).press("Enter")
  }
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  assert.deepEqual((await madeIn(page)).map(([words, place]) => [words, place.startsWith("space-")]), [[fails ? "one \ntwo" : "one two", true]])
  assert.equal(await box(page).inputValue(), "")
})

test("composed characters, given before New task of Tasks is there, are all in the message", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "route", "draft")
  const keys = await page.context().newCDPSession(page)
  await page.keyboard.type("ă ")
  await keys.send("Input.imeSetComposition", { text: "日", selectionStart: 1, selectionEnd: 1 })
  await release(page, "route")
  await release(page, "draft")
  await keys.send("Input.imeSetComposition", { text: "日本", selectionStart: 2, selectionEnd: 2 })
  await keys.send("Input.insertText", { text: "日本" })
  await settled(page)
  assert.equal(await box(page).inputValue(), "ă 日本")
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.deepEqual(await madeIn(page), [["ă 日本", "tasks"]])
})

test("a file pasted before New task of Tasks is there goes with its message", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "route", "draft")
  await page.keyboard.type(WORDS)
  await page.evaluate(() => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await release(page, "route")
  await release(page, "draft")
  await submit(page, "Send button")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.deepEqual(await madeIn(page), [[WORDS, "tasks"]])
  assert.match(await page.evaluate(() => JSON.stringify(probe.runs[0].body)), /"file-\d+"/)
})

for (const how of ["Back", "a shortcut", "a shortcut the page does not see"]) test(`keys pressed after leaving for the old conversation by ${how} are not sent to Tasks`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "draft")
  await page.keyboard.type(WORDS)
  if (how === "Back") {
    await waitHeld(page, "draft")
    await page.evaluate(() => history.back())
    await page.waitForFunction(() => location.search.includes("conversationId=old"))
  } else {
    await page.evaluate(hidden => addEventListener("keydown", event => {
      if (!event.ctrlKey || event.key !== "ArrowUp") return
      event.preventDefault()
      if (hidden) event.stopPropagation()
    }, true), how !== "a shortcut")
    await page.keyboard.press("Control+ArrowUp")
  }
  await page.keyboard.type("not for Tasks")
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-codevalanche-early-keys]").length), 0)
  await page.keyboard.press("Enter")
  await release(page, "draft")
  assert.deepEqual(await runs(page), [])
})

test("a file pasted and Enter pressed before New task of Tasks is there never send the words alone", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "draft")
  await page.keyboard.type(WORDS)
  await page.evaluate(() => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await page.keyboard.press("Enter")
  await release(page, "draft")
  assert.deepEqual(await runs(page), [])
  assert.equal(await box(page).inputValue(), WORDS)
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => probe.runs.length === 1)
  assert.match(await page.evaluate(() => JSON.stringify(probe.runs[0].body)), /"file-\d+"/)
})

test("a second press of New task in Tasks keeps the words typed after the first", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "route", "draft")
  await page.keyboard.type("one ")
  await pressAgain(page)
  await page.keyboard.type("two")
  await release(page, "route")
  await release(page, "draft")
  assert.equal(await box(page).inputValue(), "one two")
})

test("words left waiting for Tasks are shown beside the next ones, not sent with them", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await newInTasks(page, "route", "draft")
  await page.keyboard.type("one")
  await page.getByRole("button", { name: "Projects", exact: true }).first().focus()
  await pressAgain(page)
  await page.keyboard.type(" two")
  await page.keyboard.press("Enter")
  await release(page, "route")
  await release(page, "draft")
  assert.deepEqual(await runs(page), [])
  assert.equal(await box(page).inputValue(), "one two")
})

test("a file left in an unused task is not sent by an Enter pressed before it can be seen", { timeout: 90_000 }, async t => {
  const { page } = await mount(t, { noTasksHome: true })
  page.setDefaultTimeout(15_000)
  await threeBusy(page, 0)
  await page.getByRole("button", { name: "Tasks", exact: true }).first().click()
  await settled(page)
  await page.getByTestId("board-conversations").getByRole("button", { name: /^New( individual)? task$/ }).first().click()
  await page.waitForFunction(() => location.search.includes("workspaceId=space-"))
  await settled(page)
  await box(page).evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await page.getByTestId("studio-pending-attachments").waitFor()
  await settled(page)
  await page.evaluate(() => history.back())
  await page.waitForFunction(() => location.search.includes("conversationId=old"))
  await settled(page)
  await page.getByRole("button", { name: "Tasks", exact: true }).first().click()
  await settled(page)
  await hold(page, "route")
  await page.getByTestId("board-conversations").getByRole("button", { name: /^New( individual)? task$/ }).first().click()
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-codevalanche-early-keys]").length), 1)
  await page.keyboard.type(WORDS)
  await page.keyboard.press("Enter")
  await release(page, "route")
  await page.waitForFunction(() => location.search.includes("workspaceId=space-"))
  await settled(page)
  assert.deepEqual(await runs(page), [])
  assert.equal(await box(page).inputValue(), WORDS)
  assert.equal(await page.getByTestId("studio-pending-attachments").count(), 1)
})

for (const via of ["another conversation", "New task again"]) for (const fails of [false, true]) test(`Enter in the conversation of a message still on its way does not send it a second time, ${via} opened meanwhile${fails ? ", and it can be sent once it failed" : ""}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await hold(page, "create", "run")
  await page.keyboard.type("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  if (via === "New task again") await plus(page).click()
  else {
    await page.locator('a[href*="conversationId=old"]').first().click()
    await waitShown(page, "old")
  }
  await release(page, "create")
  await waitHeld(page, "run")
  await page.locator('a[href*="conversationId=made-1"]').first().click()
  await waitShown(page, "made-1")
  // Its words stand above the box; the copy kept for a refused start is not written in it.
  await settled(page)
  assert.equal(await box(page).inputValue(), "")
  await box(page).press("Enter")
  await settled(page)
  const queued = () => page.evaluate(() => probe.toasts.filter(text => /queued/i.test(text)).length)
  assert.equal(await queued(), 0)
  await release(page, "run", fails)
  if (fails) {
    assert.deepEqual(await runs(page), [])
    assert.equal(await box(page).inputValue(), "first")
    await box(page).press("Enter")
  }
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  assert.deepEqual(await runs(page), [["made-1", "first"]])
  assert.equal(await queued(), 0)
  assert.equal(await box(page).inputValue(), "")
})

for (const next of ["another conversation", "New task again"]) for (const second of [false, true]) test(`Stop, then ${next}, while the first message${second ? " and one behind it wait" : " waits"} for the conversation: nothing starts and nothing is lost`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await hold(page, "create")
  await page.keyboard.type("first")
  await page.keyboard.press("Enter")
  await waitHeld(page, "create")
  if (second) {
    await page.keyboard.type("second")
    await page.keyboard.press("Enter")
    await settled(page)
  }
  await page.locator("#codevalanche-agent-composer").getByRole("button", { name: "Stop generating" }).click()
  if (next === "New task again") await plus(page).click()
  else {
    await page.locator('a[href*="conversationId=old"]').first().click()
    await waitShown(page, "old")
  }
  await release(page, "create")
  assert.deepEqual(await runs(page), [])
  await page.locator('a[href*="conversationId=made-1"]').first().click()
  await waitShown(page, "made-1")
  await settled(page)
  const inCreated = await box(page).inputValue()
  assert.equal(inCreated, "first")
  // Beside it, on its own, with Send again.
  assert.equal(await page.getByText("second", { exact: true }).count(), second ? 1 : 0)
  // What is sent after Stop goes as usual, once.
  await box(page).fill("after stop")
  await box(page).press("Enter")
  await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  assert.deepEqual(await runs(page), [["made-1", "after stop"]])
})

/** The runs the engine was asked to stop. */
const stops = (page: Page) => page.evaluate(() => probe.asks.map(ask => /\/runs\/([^/]+)\/cancel$/.exec(ask.url)?.[1]).filter(Boolean))
for (const from of ["New task", "an open conversation"]) for (const waits of from === "New task" ? ["create", "run"] : ["run"]) for (const answered of [true, false]) test(`Stop in ${from}, then another project before the run has a number (${waits} answers late${answered ? "" : ", and the Stop gets no answer"}): it does not go on working`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  if (from === "New task") {
    await plus(page).click()
    await waitShown(page, "draft-new")
  }
  await settled(page)
  await hold(page, waits)
  await box(page).fill("first")
  await box(page).press("Enter")
  await waitHeld(page, waits)
  await page.locator("#codevalanche-agent-composer").getByRole("button", { name: "Stop generating" }).click()
  await settled(page)
  await openProject(page, "project-b")
  if (!answered) await hold(page, "cancel")
  await release(page, waits)
  if (!answered) {
    await waitHeld(page, "cancel")
    await release(page, "cancel", true)
  }
  // Never started, or stopped as soon as it had a number; and only that one.
  assert.deepEqual(await stops(page), await page.evaluate(() => probe.runs.map((_, index) => "run-" + (index + 1))))
  assert.deepEqual(await page.evaluate(() => probe.runs.filter(run => run.watched)), [], "and the project left behind no longer follows it")
  assert.equal(await shown(page), "b-old")
})

for (const stop of [true, false]) for (const newer of [false, true]) test(`a message refused because the conversation is busy${stop ? ", stopped meanwhile, goes back to the person" : " still waits in its queue"}${newer ? ", beside newer words" : ""}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "run")
  await page.evaluate(() => { probe.busy = "run-elsewhere" })
  await box(page).evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await page.getByTestId("studio-pending-attachments").waitFor()
  await settled(page)
  await box(page).fill("first")
  await box(page).press("Enter")
  await waitHeld(page, "run")
  if (stop) await page.locator("#codevalanche-agent-composer").getByRole("button", { name: "Stop generating" }).click()
  if (newer) await box(page).fill("newer")
  await settled(page)
  await release(page, "run")
  await settled(page)
  assert.equal((await queued(page, "first")).length > 0, !stop)
  assert.deepEqual(await stops(page), [], "the run that holds the conversation is not this message's")
  if (!stop) return
  assert.equal(await box(page).inputValue(), newer ? "newer" : "first")
  assert.equal(await drawn(page, "first"), newer ? 1 : 0, "beside newer words it stands as its own message")
  assert.equal(await page.getByRole("button", { name: "Send again" }).count(), newer ? 1 : 0)
  assert.equal(await page.getByTestId("studio-pending-attachments").count(), newer ? 0 : 1, "the file stays with its message, once")
  assert.deepEqual(await runs(page), [])
})

test("a file sent alone, refused because the conversation is busy and stopped meanwhile, is not lost beside newer words", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "run")
  await page.evaluate(() => { probe.busy = "run-elsewhere" })
  await box(page).evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await page.getByTestId("studio-pending-attachments").waitFor()
  await settled(page)
  await box(page).press("Enter")
  await waitHeld(page, "run")
  await page.locator("#codevalanche-agent-composer").getByRole("button", { name: "Stop generating" }).click()
  await box(page).fill("newer")
  await settled(page)
  await release(page, "run")
  await settled(page)
  assert.equal(await box(page).inputValue(), "newer")
  const bubbles = await page.getByRole("button", { name: "Send again" }).count(), files = await page.getByTestId("studio-pending-attachments").count()
  assert.equal(bubbles + files, 1, "the file waits in one place: its bubble, or the box")
})

test("the first message of an empty project leaves the box when the window opens its conversation before the run is confirmed", { timeout: 90_000 }, async t => {
  const { page } = await mount(t, { emptyProject: true })
  page.setDefaultTimeout(15_000)
  await threeBusy(page, 0)
  // Opened as the command palette does: the address names no conversation, so a refresh opens the first one.
  await page.evaluate(() => { history.pushState({}, "", "/studio?workspaceId=project-c") })
  await waitShown(page, "draft-new")
  await settled(page)
  await hold(page, "run")
  await box(page).click()
  await page.keyboard.type(WORDS)
  await page.keyboard.press("Enter")
  await waitHeld(page, "run")
  await waitShown(page, "made-1")
  // However long the start takes, the words stand above the box, not in it as well.
  await settled(page)
  assert.equal(await box(page).inputValue(), "")
  assert.equal(await drawn(page, WORDS), 1)
  await release(page, "run")
  await reached(page, "made-1")
  // The words are nobody's draft any more: not New task's either.
  await page.evaluate(() => { history.pushState({}, "", "/studio?workspaceId=project-c&conversationId=draft-new") })
  await waitShown(page, "draft-new")
  await settled(page)
  assert.equal(await box(page).inputValue(), "")
})

for (const then of ["nothing else", "writes the next one", "is refused", "writes one that begins the same and is refused", "writes something else and is refused"]) test(`a new conversation opened before its run is confirmed: the person ${then}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await hold(page, "run")
  await page.keyboard.type(WORDS)
  await page.keyboard.press("Enter")
  await waitHeld(page, "run")
  await page.locator('a[href*="conversationId=made-1"]').first().click()
  await waitShown(page, "made-1")
  await settled(page)
  // Its words stand above the box while it leaves, and only there.
  assert.equal(await box(page).inputValue(), "")
  const refused = then.endsWith("is refused"), typed = then.startsWith("writes one that begins") ? WORDS + " and more" : then === "is refused" ? WORDS : "next words"
  if (then !== "nothing else" && then !== "is refused") await box(page).fill(typed)
  await release(page, "run", refused)
  assert.deepEqual(await runs(page), refused ? [] : [["made-1", WORDS]])
  assert.equal(await box(page).inputValue(), then === "nothing else" ? "" : typed)
  // Beside other words the refused message stands on its own.
  const apart = then.startsWith("writes") && refused ? 1 : 0
  assert.equal(await page.getByRole("button", { name: "Send again" }).count(), apart)
  if (apart) assert.equal(await drawn(page, WORDS), 1)
})

for (const [now, box_, apart] of [["the box is empty", "first", 0], ["the box holds other words", "other words", 1], ["new words begin like it", "first, and something else", 1]] as const) {
  test(`a message whose run cannot start, left behind, is never lost: ${now}`, { timeout: 90_000 }, async t => {
    const page = await firstLeavingNextOpen(t)
    await openOld(page)
    await hold(page, "run")
    await release(page, "create")
    await waitHeld(page, "run")
    await openMade(page)
    // Emptied by the person: the copy of the message is gone, and what they write next is new.
    await box(page).fill("")
    await settled(page)
    if (apart) await box(page).fill(box_)
    await release(page, "run", true)
    assert.equal(await box(page).inputValue(), box_)
    assert.equal(await page.getByRole("button", { name: "Send again" }).count(), apart)
    assert.equal(await drawn(page, "first"), apart)
  })
}

/** Pasted into the box on screen, as a person pastes a file. */
const attach = async (page: Page, name: string) => {
  await box(page).evaluate((element, name) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([name], name, { type: "text/plain" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  }, name)
  await settled(page)
}
/** Each message the engine was given, with the names of the files whose numbers it carried. */
const given = (page: Page) => page.evaluate(() => {
  const names = new Map(probe.asks.filter(ask => ask.url.endsWith("/chat-attachments") && ask.method === "POST")
    .map(ask => [`file-${probe.asks.indexOf(ask) + 1}`, ask.body.fileName as string]))
  return probe.asks.filter(ask => ask.method !== "GET" && (/prompt-queue/.test(ask.url) || ask.url.endsWith("/agent/runs"))).flatMap(ask => {
    const sent = JSON.stringify(ask.body)
    const words = ["first", "second"].find(each => sent.includes(each))
    return words ? [[words, ...new Set((sent.match(/file-\d+/g) ?? []).map(id => names.get(id) ?? id))]] : []
  })
})

for (const end of ["is queued", "is stopped", "gets no conversation"]) test(`two messages from New task, each with its own file: the second ${end}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await attach(page, "one.txt")
  await box(page).fill("first")
  await hold(page, "create")
  await submit(page, "Enter")
  await waitHeld(page, "create")
  await attach(page, "two.txt")
  await box(page).fill("second")
  await submit(page, "Enter")
  await settled(page)
  const files = page.getByTestId("studio-pending-attachments")
  assert.equal(await box(page).inputValue(), "")
  assert.equal(await files.getByText("two.txt").count(), 0, "the file leaves the box with its words")
  if (end === "is stopped") await page.locator("#codevalanche-agent-composer").getByRole("button", { name: "Stop generating" }).click()
  await release(page, "create", end === "gets no conversation")
  const again = page.getByRole("button", { name: "Send again" })
  if (end === "is queued") {
    await page.waitForFunction(() => probe.asks.some(ask => /prompt-queue/.test(ask.url) && JSON.stringify(ask.body ?? "").includes("second")))
    assert.deepEqual(await given(page), [["first", "one.txt"], ["second", "two.txt"]])
    assert.equal(await again.count(), 0)
    return
  }
  await again.waitFor()
  // Beside its own words, once, and never in the box of the first.
  assert.equal(await drawn(page, "second"), 1)
  assert.equal(await page.getByTestId("codevalanche-lost-message-bubbles").getByText("two.txt").count(), 1)
  assert.equal(await files.getByText("two.txt").count(), 0)
  assert.equal(await box(page).inputValue(), end === "is stopped" ? "" : "first")
  if (end === "gets no conversation") assert.equal(await files.getByText("one.txt").count(), 1)
  assert.equal((await given(page)).some(([words]) => words === "second"), false)
  await again.click()
  await page.waitForFunction(() => probe.asks.some(ask => ask.method !== "GET" && !ask.url.endsWith("/chat-attachments") && JSON.stringify(ask.body ?? "").includes("second")
    && /file-\d+/.test(JSON.stringify(ask.body))))
  assert.deepEqual((await given(page)).filter(([words]) => words === "second"), [["second", "two.txt"]])
})

// Sent once the conversation is there, the file always went along: that one is the control.
for (const early of [false, true]) test(`a second message with a file, sent ${early ? "while" : "after"} New task becomes its conversation, takes the file along`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  if (early) await hold(page, "create")
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await page.keyboard.type("first")
  await submit(page, "Enter")
  if (early) await waitHeld(page, "create")
  else await page.waitForFunction(() => probe.runs.length === 1)
  await settled(page)
  await box(page).fill("second")
  await page.evaluate(BOX => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(["salut"], "note.txt", { type: "text/plain" }))
    document.querySelector(BOX)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  }, BOX)
  await page.getByTestId("studio-pending-attachments").waitFor()
  await settled(page)
  await submit(page, "Enter")
  await settled(page)
  if (early) await release(page, "create")
  await page.waitForFunction(() => probe.runs.length === 1)
  await waitShown(page, "made-1")
  await settled(page)
  const sent = await page.evaluate(() => probe.asks.filter(ask => /prompt-queue|steer/.test(ask.url) && ask.method !== "GET" && JSON.stringify(ask.body ?? "").includes("second")).map(ask => JSON.stringify(ask.body)))
  assert.match(sent[0] ?? "", /"file-\d+"/, "the file goes with the words it was sent with")
})

test("a second message whose file could not be uploaded stays whole in New task's box", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  await box(page).fill("first")
  await hold(page, "create", "upload")
  await submit(page, "Enter")
  await waitHeld(page, "create")
  await attach(page, "two.txt")
  await release(page, "upload", true)
  await box(page).fill("second")
  await submit(page, "Enter")
  await settled(page)
  assert.equal(await box(page).inputValue(), "second")
  assert.equal(await page.getByTestId("studio-pending-attachments").getByText("two.txt").count(), 1)
  assert.equal((await given(page)).some(([words]) => words === "second"), false)
})

test("a message refused in the conversation on screen is not lost beside new words that begin like it", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await hold(page, "run")
  await box(page).fill("continue")
  await submit(page, "Enter")
  await waitHeld(page, "run")
  await box(page).fill("continue with tests")
  await release(page, "run", true)
  assert.equal(await box(page).inputValue(), "continue with tests")
  assert.equal(await page.getByRole("button", { name: "Send again" }).count(), 1)
  assert.equal(await drawn(page, "continue"), 1)
})

const chips = (page: Page, name: string) => page.getByTestId("studio-pending-attachments").getByText(name).count()
/** What the conversation's queue, or its run, was given of the second message. */
const secondGiven = async (page: Page) => (await given(page)).filter(([words]) => words === "second")

/** "first" is becoming a conversation; two.txt, still uploading, and the words after it are for the next message. */
async function nextWithFileUploading(page: Page, options: { firstFile?: boolean; words?: string } = {}) {
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  if (options.firstFile) await attach(page, "one.txt")
  await box(page).fill("first")
  await hold(page, "create", "upload")
  await submit(page, "Enter")
  await waitHeld(page, "create")
  await attach(page, "two.txt")
  await waitHeld(page, "upload")
  if (options.words !== "") await box(page).fill(options.words ?? "second")
}
async function openFirst(page: Page) {
  await release(page, "create")
  await waitShown(page, "made-1")
  await settled(page)
}

for (const firstFile of [false, true]) for (const words of ["second", ""]) test(`a file still uploading goes with the person into the conversation New task became, ${words ? "with its words" : "without words"}${firstFile ? ", beside a first message with its own file" : ""}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page, { firstFile, words })
  await openFirst(page)
  assert.equal(await chips(page, "two.txt"), 1, "the file is in the box on screen")
  assert.equal(await chips(page, "one.txt"), 0)
  assert.equal(await box(page).inputValue(), words)
  if (words) {
    await submit(page, "Enter")
    await settled(page)
    assert.deepEqual(await secondGiven(page), [], "Send waits for the file")
    assert.equal(await box(page).inputValue(), words)
  }
  await release(page, "upload")
  if (!words) await box(page).fill("second")
  if (!(await secondGiven(page)).length) await submit(page, "Enter")
  await settled(page)
  assert.deepEqual(await given(page), [["first", ...(firstFile ? ["one.txt"] : [])], ["second", "two.txt"]])
  assert.equal(await chips(page, "two.txt"), 0)
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  assert.deepEqual([await box(page).inputValue(), await chips(page, "one.txt"), await chips(page, "two.txt")], ["", 0, 0])
})

test("a file whose upload fails after its conversation opened says so there", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page)
  await openFirst(page)
  await release(page, "upload", true)
  assert.equal(await chips(page, "two.txt"), 1)
  await submit(page, "Enter")
  await settled(page)
  assert.deepEqual(await secondGiven(page), [])
  assert.equal(await box(page).inputValue(), "second")
  assert.equal(await chips(page, "two.txt"), 1)
})

test("a file removed after its conversation opened does not come back with its upload", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page)
  await openFirst(page)
  await page.getByTestId("studio-pending-attachments").getByRole("button", { name: /remove/i }).first().click()
  await release(page, "upload")
  assert.equal(await chips(page, "two.txt"), 0)
  await box(page).focus()
  await submit(page, "Enter")
  await settled(page)
  const sent = await page.evaluate(() => probe.asks.filter(ask => /prompt-queue|steer/.test(ask.url) && ask.method !== "GET").map(ask => JSON.stringify(ask.body)).filter(body => body.includes("second")))
  assert.ok(sent.length > 0)
  assert.doesNotMatch(sent.join(), /file-\d+/)
})

/** Every message box this window keeps, by conversation: its words and the names of its files. */
const boxes = (page: Page) => page.evaluate(() => {
  const cell = (globalThis as any)[Symbol.for("codevalanche.studio.composer-draft-memory")]
  const all: [string, string][] = cell instanceof Map ? [...cell] : Object.keys(cell).filter(key => typeof cell[key] === "string").map(key => [key, cell[key]])
  return Object.fromEntries(all.map(([key, value]) => { const draft = JSON.parse(value); return [key.split(/[:"]/).filter(Boolean).at(-1), [draft.body, ...draft.attachments.map((file: any) => file.fileName)]] }))
})

test("a file and its words are kept in one box only, and the words are saved there for a restart", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page, { firstFile: true })
  await openFirst(page)
  await release(page, "upload")
  assert.deepEqual(await boxes(page), { old: [""], "draft-new": [""], "made-1": ["second", "two.txt"] })
  // What the next start of the app reads: the last words saved for each box.
  const saved = await page.evaluate(() => Object.fromEntries(probe.asks.filter(ask => ask.url.includes("studio-ui-state") && ask.body?.conversationId).map(ask => [ask.body.conversationId, ask.body.composerDraft?.body ?? ""])))
  assert.deepEqual([saved["draft-new"], saved["made-1"]], ["", "second"])
})

test("a file whose person has gone on to another conversation waits in the conversation it moved to", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page)
  await openFirst(page)
  await openOld(page)
  await release(page, "upload")
  assert.equal(await page.getByTestId("studio-pending-attachments").count(), 0)
  await page.goBack()
  await waitShown(page, "made-1")
  await settled(page)
  assert.deepEqual([await box(page).inputValue(), await chips(page, "two.txt")], ["second", 1])
  await box(page).focus()
  await submit(page, "Enter")
  await settled(page)
  assert.deepEqual(await secondGiven(page), [["second", "two.txt"]])
})

/** Other words are written in the new conversation's box from another window, before this one opens it. */
async function writeElsewhere(page: Page) {
  await page.evaluate(() => {
    const cell = (globalThis as any)[Symbol.for("codevalanche.studio.composer-draft-memory")]
    const keys: string[] = cell instanceof Map ? [...cell.keys()] : Object.keys(cell)
    const key = keys.find(key => key.includes("made-1"))!
    const next = JSON.stringify({ ...JSON.parse(cell instanceof Map ? cell.get(key) : cell[key]), body: "other words", contentIntent: crypto.randomUUID() })
    if (cell instanceof Map) cell.set(key, next); else cell[key] = next
  })
}

for (const finished of [false, true]) test(`a conversation whose box is taken leaves the file and its words for the next New task, the upload ${finished ? "finished" : "still going"}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithFileUploading(page)
  await hold(page, "run")
  await release(page, "create")
  await writeElsewhere(page)
  await release(page, "run")
  await waitShown(page, "made-1")
  await settled(page)
  assert.deepEqual([await box(page).inputValue(), await chips(page, "two.txt")], ["other words", 0])
  if (finished) await release(page, "upload")
  // Pressed twice, once quickly: nothing was edited or sent in between.
  await plus(page).dblclick()
  await waitShown(page, "draft-new")
  await settled(page)
  await plus(page).click()
  await settled(page)
  assert.deepEqual([await box(page).inputValue(), await chips(page, "two.txt")], ["second", 1])
  if (!finished) await release(page, "upload")
  await submit(page, "Enter")
  await waitShown(page, "made-2")
  await settled(page)
  assert.deepEqual(await given(page), [["first"], ["second", "two.txt"]])
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  assert.deepEqual([await box(page).inputValue(), await chips(page, "two.txt")], ["", 0])
})

/** A long paste, which becomes a file, waits for its upload while "first" is becoming a conversation. */
async function nextWithLongPaste(page: Page) {
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  // With Steer a long paste stays in the box as words; with Queue it is a file.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", { detail: { modelAuthorityChanged: false, settingsResult: { ok: true, settings: { composer: { followUpBehavior: "queue" } } } } })))
  await box(page).fill("first")
  await hold(page, "create", "upload")
  await submit(page, "Enter")
  await waitHeld(page, "create")
  await box(page).evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", "a long line of words\n".repeat(2000))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await waitHeld(page, "upload")
}
const pasted = /^a long line of words\n/

test("a long paste whose upload fails after its conversation opened comes back as words there", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithLongPaste(page)
  await openFirst(page)
  await release(page, "upload", true)
  assert.match(await box(page).inputValue(), pasted)
  assert.equal(await page.getByTestId("studio-pending-attachments").count(), 0)
})

test("a long paste whose upload fails before its conversation opened goes there as words", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithLongPaste(page)
  await release(page, "upload", true)
  assert.match(await box(page).inputValue(), pasted)
  await openFirst(page)
  assert.match(await box(page).inputValue(), pasted)
})

test("a long paste left in New task whose upload fails comes back as words with the next New task", { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await nextWithLongPaste(page)
  await hold(page, "run")
  await release(page, "create")
  await writeElsewhere(page)
  await release(page, "run")
  await waitShown(page, "made-1")
  await settled(page)
  await release(page, "upload", true)
  assert.equal(await box(page).inputValue(), "other words")
  await plus(page).click()
  await waitShown(page, "draft-new")
  await settled(page)
  assert.match(await box(page).inputValue(), pasted)
})

/** Enter and the click on another conversation, as close together as a hand makes them, or closer. */
const moments = {
  "in the same instant": (page: Page) => page.evaluate(BOX => {
    document.querySelector<HTMLTextAreaElement>(BOX)!.form!.requestSubmit()
    document.querySelector<HTMLElement>('a[href*="conversationId=other"]')!.click()
  }, BOX),
  "one step later": (page: Page) => page.evaluate(async BOX => {
    document.querySelector<HTMLTextAreaElement>(BOX)!.form!.requestSubmit()
    await Promise.resolve()
    document.querySelector<HTMLElement>('a[href*="conversationId=other"]')!.click()
  }, BOX),
  "a frame later": (page: Page) => page.evaluate(async BOX => {
    document.querySelector<HTMLTextAreaElement>(BOX)!.form!.requestSubmit()
    await new Promise(resolve => requestAnimationFrame(resolve))
    document.querySelector<HTMLElement>('a[href*="conversationId=other"]')!.click()
  }, BOX),
  "while the start is on its way": async (page: Page) => {
    await page.keyboard.press("Enter")
    await waitHeld(page, "run")
    await page.locator('a[href*="conversationId=other"]').first().click()
  },
}
for (const [moment, leave] of Object.entries(moments)) for (const back of ["before the start is confirmed", "after it"]) test(`a message sent as the person opens another conversation (${moment}) leaves its own box, seen again ${back}`, { timeout: 90_000 }, async t => {
  const { page } = await start(t, 0)
  await waitShown(page, "old")
  await hold(page, "run")
  await box(page).click()
  await page.keyboard.type(WORDS)
  await leave(page)
  await waitShown(page, "other")
  await waitHeld(page, "run")
  await settled(page)
  assert.equal(await box(page).inputValue(), "")
  await box(page).fill("for the other one")
  if (back === "after it") await release(page, "run")
  await openOld(page)
  await settled(page)
  assert.equal(await box(page).inputValue(), "", "the words stand above the box only")
  assert.equal(await drawn(page), 1)
  await box(page).fill("written since")
  if (back !== "after it") await release(page, "run")
  assert.equal(await box(page).inputValue(), "written since")
  await box(page).fill("")
  await page.keyboard.press("Enter")
  await settled(page)
  assert.deepEqual(await runs(page), [["old", WORDS]])
  await page.locator('a[href*="conversationId=other"]').first().click()
  await waitShown(page, "other")
  await settled(page)
  assert.equal(await box(page).inputValue(), "for the other one")
})
