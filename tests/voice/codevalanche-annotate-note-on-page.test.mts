import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import test, { after, before } from "node:test"

import { injectCodevalanchePreviewInspectorOverlay } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"
import {
  CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY,
  isCodevalanchePreviewInspectorFrameMessage,
  type CodevalanchePreviewInspectorFrameMessage,
  type CodevalanchePreviewInspectorHostMessage,
} from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"

/**
 * Annotation wave 1 (Maintainer, 17 Dec 2026), the page's side of the note: the
 * page says which element was picked, moves the pick to its parent or child,
 * marks words with Alt+drag, looks inside open shadow roots, and shows the
 * changes it is asked to show. It holds no note and no words of the person.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PREVIEW_KEY = "workspace-fixture|launch-1|http://127.0.0.1:4300"
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>note</title>
<style>body{margin:0;font:16px system-ui,sans-serif}section{margin:40px;padding:16px;border:1px solid #ccc}button{margin:8px}</style>
<script>
  window.__messages = [];
  window.addEventListener("message", (event) => {
    if (event.data && event.data.__codevalanchev2PreviewInspector === true) window.__messages.push(event.data);
  });
</script></head><body>
<section id="card"><div id="row"><button type="button" id="buy">Buy now</button><button type="button" id="later">Later</button></div></section>
<p id="copy" style="margin:40px">The quick brown fox jumps over the lazy dog</p>
<div id="shadow-host" style="margin:40px"></div>
<script>
  const root = document.getElementById("shadow-host").attachShadow({ mode: "open" });
  root.innerHTML = '<button type="button" id="inside">Inside shadow</button>';
</script>
</body></html>`

type Browser = import("playwright").Browser
type Page = import("playwright").Page

let server: Server
let browser: Browser
let baseUrl = ""

before(async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "codevalanche-annotate-note-on-page.cjs"))
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const body = injectCodevalanchePreviewInspectorOverlay(PAGE)
  server = createServer((request, response) => {
    // Annotation wave 2: a request the server refuses, for the pick's context.
    if (request.url?.startsWith("/api/cart")) {
      response.writeHead(500, { "Content-Type": "application/json" })
      response.end("{}")
      return
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  baseUrl = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => server?.close(() => resolve()))
})

async function open() {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(baseUrl)
  await waitFor(page, "ready")
  await page.evaluate(
    ([key, payload]) => window.postMessage({ ...(payload as Record<string, unknown>), [key as string]: true }, "*"),
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY, {
      type: "set_enabled",
      enabled: true,
      previewKey: PREVIEW_KEY,
      screenshots: false,
    } satisfies Omit<CodevalanchePreviewInspectorHostMessage, typeof CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY>] as const,
  )
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return { page, errors }
}

const post = (page: Page, payload: Record<string, unknown>) => page.evaluate(([key, message]) => new Promise<void>((resolve) => {
  window.postMessage({ ...(message as Record<string, unknown>), [key as string]: true }, "*")
  // Heard by the overlay before this answer comes.
  window.addEventListener("message", () => resolve(), { once: true })
}), [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY, payload] as const)

async function messages(page: Page): Promise<CodevalanchePreviewInspectorFrameMessage[]> {
  const raw = await page.evaluate(() => (window as typeof window & { __messages?: unknown[] }).__messages ?? [])
  return raw.filter(isCodevalanchePreviewInspectorFrameMessage)
}

async function picks(page: Page) {
  return (await messages(page)).flatMap((message) => message.type === "element_selected" ? [message.evidence] : [])
}

async function waitFor<T extends CodevalanchePreviewInspectorFrameMessage["type"]>(page: Page, type: T, count = 1) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const found = (await messages(page)).filter((message) => message.type === type)
    if (found.length >= count) return found[count - 1] as Extract<CodevalanchePreviewInspectorFrameMessage, { type: T }>
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for "${type}" #${count}.`)
}

async function clickCenter(page: Page, selector: string, modifiers: ("Shift" | "Alt")[] = []) {
  const box = await page.locator(selector).boundingBox()
  assert.ok(box, `${selector} is on screen`)
  for (const key of modifiers) await page.keyboard.down(key)
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  for (const key of modifiers) await page.keyboard.up(key)
}

test("a click names the element and its words, and nothing to write in is put on the page", async () => {
  const { page, errors } = await open()
  try {
    await clickCenter(page, "#buy")
    const picked = (await waitFor(page, "element_selected")).evidence
    assert.equal(picked.id, "buy")
    assert.equal(picked.words, "Buy now")
    assert.equal(picked.extend, undefined)
    await clickCenter(page, "#later", ["Shift"])
    assert.equal((await waitFor(page, "element_selected", 2)).evidence.extend, true, "Shift: one more under the open note")
    assert.equal(await page.evaluate(() => document.querySelectorAll("textarea, input").length), 0)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("the pick moves to its parent and back to its child, by the page's arrows or when the note asks", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    const first = (await waitFor(page, "element_selected")).evidence
    await page.keyboard.press("ArrowUp")
    const parent = (await waitFor(page, "element_selected", 2)).evidence
    assert.equal(parent.id, "row")
    assert.equal(parent.words, null, "it holds elements, not only words")
    assert.equal(parent.replacesPickId, first.pickId)
    await post(page, { type: "move_pick", direction: "child" })
    const child = (await waitFor(page, "element_selected", 3)).evidence
    assert.equal(child.id, "buy")
    assert.equal(child.replacesPickId, parent.pickId)
  } finally {
    await page.close()
  }
})

test("Alt+drag marks words, and the pick carries exactly those words", async () => {
  const { page } = await open()
  try {
    const range = await page.evaluate(() => {
      const text = document.getElementById("copy")!.firstChild as Text
      const measure = (start: number, end: number) => {
        const r = document.createRange()
        r.setStart(text, start)
        r.setEnd(text, end)
        return r.getBoundingClientRect()
      }
      const words = "The quick brown fox jumps"
      const from = measure(4, 5)
      const to = measure(words.length - 1, words.length)
      return { x1: from.left + 1, y: from.top + from.height / 2, x2: to.right - 1 }
    })
    await page.keyboard.down("Alt")
    await page.mouse.move(range.x1, range.y)
    await page.mouse.down()
    await page.mouse.move((range.x1 + range.x2) / 2, range.y, { steps: 4 })
    await page.mouse.move(range.x2, range.y, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up("Alt")
    const picked = (await waitFor(page, "element_selected")).evidence
    assert.equal(picked.id, "copy")
    assert.equal(picked.quote, "quick brown fox jumps")
  } finally {
    await page.close()
  }
})

test("the pointer told by the note's window marks as the page's own does: press, Shift, box, words, shadow root; the wheel scrolls what is under it", async () => {
  const { page, errors } = await open()
  await page.evaluate(() => { document.body.insertAdjacentHTML("afterbegin", '<div id="list" style="height:60px;overflow:auto"><p style="height:300px;margin:0">list</p></div>'); document.body.style.paddingBottom = "2000px" })
  const at = async (selector: string, dx = 0.5, dy = 0.5) => {
    const area = (await page.locator(selector).boundingBox())!
    return { x: area.x + area.width * dx, y: area.y + area.height * dy }
  }
  const tell = (phase: string, point: { x: number; y: number }, keys: Record<string, unknown> = {}) => post(page, { type: "pointer", phase, ...point, shift: false, alt: false, ...keys })
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }, keys = {}) => {
    await tell("down", from, keys)
    await tell("move", to, keys)
    await tell("up", to, keys)
  }
  const last = async () => (await picks(page)).at(-1)!
  await drag(await at("#buy"), await at("#buy"))
  assert.equal((await last()).selector, "#buy")
  await drag(await at("#later"), await at("#later"), { shift: true })
  assert.deepEqual([(await last()).selector, (await last()).extend], ["#later", true])
  await drag(await at("#buy", -0.05, -0.1), await at("#later", 1.05, 1.1))
  assert.ok((await last()).box)
  await drag(await at("#copy", 0.01), await at("#copy", 0.2), { alt: true })
  assert.match((await last()).quote ?? "", /quick/u)
  await drag(await at("#shadow-host", 0.05), await at("#shadow-host", 0.05))
  assert.equal((await last()).text, "Inside shadow")
  assert.equal((await picks(page)).length, 5)
  await tell("wheel", await at("#list"), { deltaX: 0, deltaY: 40 })
  assert.deepEqual(await page.evaluate(() => [document.getElementById("list")!.scrollTop, window.scrollY]), [40, 0])
  await tell("wheel", await at("#buy"), { deltaX: 0, deltaY: 120 })
  assert.equal(await page.evaluate(() => window.scrollY), 120)
  assert.deepEqual(errors, [])
  await page.close()
})

test("an element inside an open shadow root is picked itself, not the root's host", async () => {
  const { page } = await open()
  try {
    const box = await page.evaluate(() => {
      const rect = document.getElementById("shadow-host")!.shadowRoot!.getElementById("inside")!.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
    await page.mouse.click(box.x, box.y)
    const picked = (await waitFor(page, "element_selected")).evidence
    assert.equal(picked.id, "inside")
  } finally {
    await page.close()
  }
})

test("Ctrl+Shift+X in the page asks the host to switch annotate mode; outside annotate mode the page's own use of the key comes first", async () => {
  const { page } = await open()
  try {
    await page.evaluate(() => {
      (window as typeof window & { __pageHeard?: number }).__pageHeard = 0
      window.addEventListener("keydown", (event) => {
        if (event.ctrlKey && event.shiftKey && event.code === "KeyX") (window as typeof window & { __pageHeard?: number }).__pageHeard! += 1
      })
    })
    await page.keyboard.press("Control+Shift+X")
    await waitFor(page, "toggle_annotate")
    assert.equal(await page.evaluate(() => (window as typeof window & { __pageHeard?: number }).__pageHeard), 0,
      "in annotate mode the chord is the overlay's")
    // Switched off: the chord still reaches the page, and asks the host too.
    await page.evaluate(([key]) => window.postMessage({ [key as string]: true, type: "set_enabled", enabled: false, previewKey: null }, "*"), [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY] as const)
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
    await page.keyboard.press("Control+Shift+X")
    await waitFor(page, "toggle_annotate", 2)
    assert.equal(await page.evaluate(() => (window as typeof window & { __pageHeard?: number }).__pageHeard), 1)
    // Only the person's own keys count: a page cannot press the chord for them.
    await page.evaluate(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "X", code: "KeyX", ctrlKey: true, shiftKey: true })) })
    // A page that uses the chord itself (it cancels it) keeps it.
    await page.evaluate(() => window.addEventListener("keydown", (event) => { if (event.code === "KeyX") event.preventDefault() }, true))
    await page.keyboard.press("Control+Shift+X")
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)))
    assert.equal((await messages(page)).filter((message) => message.type === "toggle_annotate").length, 2)
  } finally {
    await page.close()
  }
})

test("set_quiet takes the overlay's marks off the screen for the shell's picture, says so, and they come back", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    await waitFor(page, "element_selected")
    const marksShown = () => page.evaluate(() => Array.from(document.querySelectorAll("[data-codevalanchev2-preview-inspector-overlay]"))
      .filter((node) => node instanceof HTMLElement && node.tagName !== "STYLE")
      .some((node) => getComputedStyle(node as HTMLElement).visibility !== "hidden" && (node as HTMLElement).getBoundingClientRect().width > 0))
    assert.equal(await marksShown(), true, "the hover outline is on the element before")
    await post(page, { type: "set_quiet", quiet: true, requestId: "q1" })
    assert.equal((await waitFor(page, "quiet_ready")).requestId, "q1")
    assert.equal(await marksShown(), false)
    await post(page, { type: "set_quiet", quiet: false })
    assert.equal(await marksShown(), true)
  } finally {
    await page.close()
  }
})

test("wave 2: a pick says where it sits, the page's last errors and the requests the server refused", async () => {
  const { page } = await open()
  try {
    await page.evaluate(async () => {
      await fetch("/api/cart?id=7").catch(() => undefined)
      console.error("Cart total is NaN for user@example.com")
      // The browser lists a finished request a moment after it settles.
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    await clickCenter(page, "#later")
    const picked = (await waitFor(page, "element_selected")).evidence
    assert.equal(picked.parent, "div#row, child 2 of 2")
    assert.deepEqual(picked.failedRequests, ["500 /api/cart"])
    assert.equal(picked.pageErrors?.length, 1)
    assert.match(picked.pageErrors![0], /Cart total is NaN/u)
    assert.doesNotMatch(picked.pageErrors![0], /user@example\.com/u, "diagnostics redact what looks private")
  } finally {
    await page.close()
  }
})

test("a change shows on every element it names, and taking it back restores longhands, words and a clean style", async () => {
  const { page } = await open()
  try {
    await page.evaluate(() => {
      const button = document.getElementById("buy")!
      button.style.setProperty("padding-left", "19px", "important")
      button.style.setProperty("border-top-right-radius", "8px")
    })
    await clickCenter(page, "#buy")
    await clickCenter(page, "#later", ["Shift"])
    await waitFor(page, "element_selected", 2)
    const [one, two] = await picks(page)
    const pickIds = [one.pickId, two.pickId]
    const shown = (id: string) => page.evaluate((key) => {
      const node = document.getElementById(key)!
      const style = getComputedStyle(node)
      return [style.fontSize, style.paddingLeft, style.borderTopRightRadius, node.textContent]
    }, id)
    const before = [await shown("buy"), await shown("later")]
    await post(page, { type: "tweak", pickIds, property: "font-size", value: "21px" })
    await post(page, { type: "tweak", pickIds, property: "padding", value: "3px" })
    await post(page, { type: "tweak", pickIds, property: "border-radius", value: "5px" })
    await post(page, { type: "tweak", pickIds: [one.pickId], property: "text", value: "Buy today" })
    // Only the properties a note has buttons for.
    await post(page, { type: "tweak", pickIds, property: "display", value: "none" })
    assert.deepEqual([await shown("buy"), await shown("later")], [["21px", "3px", "5px", "Buy today"], ["21px", "3px", "5px", "Later"]])
    await post(page, { type: "tweaks_end", keep: false })
    assert.deepEqual([await shown("buy"), await shown("later")], before)
    assert.deepEqual(await page.evaluate(() => {
      const button = document.getElementById("buy")!
      return [button.style.paddingLeft, button.style.getPropertyPriority("padding-left"), button.style.borderTopRightRadius, document.getElementById("later")!.getAttribute("style")]
    }), ["19px", "important", "8px", null], "no trace left")
    // Kept: the page keeps showing it, and a later note does not undo it.
    await post(page, { type: "tweak", pickIds, property: "font-size", value: "21px" })
    await post(page, { type: "tweaks_end", keep: true })
    await post(page, { type: "tweaks_end", keep: false })
    assert.equal((await shown("later"))[0], "21px")
  } finally {
    await page.close()
  }
})

test("wave 2: a number's color says where its request is: ready, being worked on, done", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    const picked = (await waitFor(page, "element_selected")).evidence
    const badge = () => page.evaluate(() => {
      const node = document.querySelector('[data-codevalanchev2-preview-inspector-overlay="pin-badge"]') as HTMLElement | null
      return node ? { state: node.getAttribute("data-pin-state"), background: getComputedStyle(node).backgroundColor, shown: node.style.display !== "none" } : null
    })
    for (const [state, expected] of [[null, "ready"], ["working", "working"], ["done", "done"]] as const) {
      await post(page, { type: "set_pins", pins: [{ id: "c1", number: 1, selector: "#buy", pickId: picked.pickId, ...(state ? { state } : {}) }] })
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const shown = await badge()
      assert.equal(shown?.shown, true)
      assert.equal(shown?.state, expected)
      if (expected === "working") assert.equal(shown?.background, "rgb(245, 158, 11)")
      if (expected === "done") assert.equal(shown?.background, "rgb(22, 163, 74)")
    }
  } finally {
    await page.close()
  }
})
