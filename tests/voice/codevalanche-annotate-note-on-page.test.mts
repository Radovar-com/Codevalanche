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
 * Annotation wave 1 (Maintainer, 17 Dec 2026): the note is written on the page,
 * next to the element, and Enter keeps it. The arrows move the pick to its
 * parent or child, Shift+click puts several elements under one note, Alt+drag
 * marks words, and an element inside an open shadow root is picked itself,
 * not its host. A page given no note labels (an outside site) shows no card.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PREVIEW_KEY = "workspace-fixture|launch-1|http://127.0.0.1:4300"
const NOTE_HOST = '[data-codevalanchev2-preview-inspector-overlay="note"]'
const TWEAK_ORDER = ["color", "background", "smaller", "larger", "tighter", "looser", "squarer", "rounder", "text"] as const
const NOTES = {
  placeholder: "What should change here?",
  hint: "Enter keeps it",
  tweaks: Object.fromEntries(TWEAK_ORDER.map((id) => [id, id])) as Record<(typeof TWEAK_ORDER)[number], string>,
}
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

async function open(notes: typeof NOTES | null = NOTES) {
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
      notes,
    } satisfies Omit<CodevalanchePreviewInspectorHostMessage, typeof CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY>] as const,
  )
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return { page, errors }
}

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

const noteVisible = (page: Page) => page.evaluate((selector) => {
  const host = document.querySelector(selector) as HTMLElement | null
  return Boolean(host && host.style.display !== "none")
}, NOTE_HOST)

test("a click opens the note beside the element, and Enter keeps what was written for that pick", async () => {
  const { page, errors } = await open()
  try {
    await clickCenter(page, "#buy")
    const picked = await waitFor(page, "element_selected")
    assert.equal(picked.evidence.id, "buy")
    assert.equal(await noteVisible(page), true)
    await page.keyboard.type("Make it green")
    await page.keyboard.press("Enter")
    const saved = await waitFor(page, "note_saved")
    assert.deepEqual(saved.pickIds, [picked.evidence.pickId])
    assert.equal(saved.text, "Make it green")
    assert.equal(await noteVisible(page), false)
    // The page itself never heard the keys typed into the note.
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("Escape closes the note without keeping it, and a page given no labels shows no note at all", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    await waitFor(page, "element_selected")
    await page.keyboard.type("Never mind")
    await page.keyboard.press("Escape")
    assert.equal(await noteVisible(page), false)
    assert.equal((await messages(page)).some((message) => message.type === "note_saved"), false)
  } finally {
    await page.close()
  }
  const outside = await open(null)
  try {
    await clickCenter(outside.page, "#buy")
    await waitFor(outside.page, "element_selected")
    assert.equal(await noteVisible(outside.page), false)
  } finally {
    await outside.page.close()
  }
})

test("the arrows move the pick to its parent and back to its child, in the same chip", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    const first = (await waitFor(page, "element_selected")).evidence
    await page.keyboard.press("ArrowUp")
    const parent = (await waitFor(page, "element_selected", 2)).evidence
    assert.equal(parent.id, "row")
    assert.equal(parent.replacesPickId, first.pickId)
    await page.keyboard.press("ArrowDown")
    const child = (await waitFor(page, "element_selected", 3)).evidence
    assert.equal(child.id, "buy")
    assert.equal(child.replacesPickId, parent.pickId)
    // The note is still open, for the element the arrows landed on.
    assert.equal(await noteVisible(page), true)
    await page.keyboard.type("Bigger")
    await page.keyboard.press("Enter")
    assert.deepEqual((await waitFor(page, "note_saved")).pickIds, [child.pickId])
  } finally {
    await page.close()
  }
})

test("Shift+click puts a second element under the same note", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    await waitFor(page, "element_selected")
    await clickCenter(page, "#later", ["Shift"])
    await waitFor(page, "element_selected", 2)
    const [one, two] = await picks(page)
    assert.equal(two.id, "later")
    await page.keyboard.type("Same color for both")
    await page.keyboard.press("Enter")
    const saved = await waitFor(page, "note_saved")
    assert.deepEqual(saved.pickIds, [one.pickId, two.pickId])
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
    const picked = (await waitFor(page, "element_selected")).evidence
    const marksShown = () => page.evaluate(() => Array.from(document.querySelectorAll("[data-codevalanchev2-preview-inspector-overlay]"))
      .filter((node) => node.getAttribute("data-codevalanchev2-preview-inspector-overlay") !== "note" && node instanceof HTMLElement && node.tagName !== "STYLE")
      .some((node) => getComputedStyle(node as HTMLElement).visibility !== "hidden" && (node as HTMLElement).getBoundingClientRect().width > 0))
    assert.equal(await marksShown(), true, "the hover outline is on the element before")
    const post = (payload: Record<string, unknown>) => page.evaluate(([key, message]) => window.postMessage({ ...(message as Record<string, unknown>), [key as string]: true }, "*"), [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY, payload] as const)
    // A box far from the note: the note stays where the person is typing.
    await post({ type: "set_quiet", quiet: true, requestId: "q1", box: picked.rect })
    assert.equal((await waitFor(page, "quiet_ready")).requestId, "q1")
    assert.equal(await marksShown(), false)
    assert.equal(await page.evaluate((selector) => (document.querySelector(selector) as HTMLElement).style.visibility, NOTE_HOST), "")
    await post({ type: "set_quiet", quiet: false })
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    assert.equal(await marksShown(), true)
    // A box the note covers: the note leaves the picture too, and comes back on its own.
    const card = await page.evaluate((selector) => {
      const rect = (document.querySelector(selector) as HTMLElement).getBoundingClientRect()
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    }, NOTE_HOST)
    await post({ type: "set_quiet", quiet: true, requestId: "q2", box: card })
    await waitFor(page, "quiet_ready", 2)
    assert.equal(await page.evaluate((selector) => (document.querySelector(selector) as HTMLElement).style.visibility, NOTE_HOST), "hidden")
    await page.waitForFunction((selector) => (document.querySelector(selector) as HTMLElement).style.visibility === "", NOTE_HOST, { timeout: 3_000 })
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

// The note is in a closed shadow root: its buttons are pressed where they are drawn.
async function pressTweak(page: Page, id: (typeof TWEAK_ORDER)[number]) {
  const host = await page.evaluate((selector) => {
    const rect = (document.querySelector(selector) as HTMLElement).getBoundingClientRect()
    return { left: rect.left, bottom: rect.bottom }
  }, NOTE_HOST)
  const index = TWEAK_ORDER.indexOf(id)
  await page.mouse.click(host.left + 10 + index * 28 + 13, host.bottom - 6 - 12)
}

test("a group keeps the original size of each element and never copies an earlier single edit to the second pick", async () => {
  const { page } = await open()
  try {
    await page.evaluate(() => {
      document.getElementById("buy")!.style.fontSize = "14px"
      document.getElementById("later")!.style.fontSize = "21px"
    })
    await clickCenter(page, "#buy")
    await pressTweak(page, "rounder")
    await clickCenter(page, "#later", ["Shift"])
    await pressTweak(page, "larger")
    await page.keyboard.type("Keep both")
    await page.keyboard.press("Enter")
    await waitFor(page, "note_saved")
    const [one, two] = await picks(page)
    const saved = (await messages(page)).filter(m => m.type === "note_saved")
    const changes = (id: string) => saved.find(m => m.pickIds.includes(id))?.tweaks
    assert.deepEqual(changes(two.pickId!)?.map(t => [t.property, t.from, t.to]), [["font-size", "21px", "15px"]])
    assert.equal(changes(one.pickId!)?.find(t => t.property === "font-size")?.from, "14px")
    assert.equal(saved.every(m => m.text === "Keep both"), true)
  } finally { await page.close() }
})

test("Escape preserves inline longhands and the original editing state", async () => {
  const { page } = await open()
  try {
    await page.evaluate(() => {
      const button = document.getElementById("buy")!
      button.style.setProperty("padding-left", "19px", "important")
      button.style.setProperty("border-top-right-radius", "8px")
      button.setAttribute("contenteditable", "false")
    })
    await clickCenter(page, "#buy")
    await pressTweak(page, "looser")
    await pressTweak(page, "rounder")
    await pressTweak(page, "text")
    await page.keyboard.type("Other")
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    assert.deepEqual(await page.evaluate(() => {
      const button = document.getElementById("buy")!
      return [button.style.paddingLeft, button.style.getPropertyPriority("padding-left"),
        button.style.borderTopRightRadius, button.getAttribute("contenteditable"), button.textContent]
    }), ["19px", "important", "8px", "false", "Buy now"])
  } finally { await page.close() }
})

test("wave 2: the quick tweaks change the element on the page, travel with the note as from and to, and Escape undoes them", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    const picked = (await waitFor(page, "element_selected")).evidence
    const before = await page.evaluate(() => getComputedStyle(document.getElementById("buy")!).fontSize)
    await pressTweak(page, "larger")
    await pressTweak(page, "larger")
    await pressTweak(page, "rounder")
    const after = await page.evaluate(() => getComputedStyle(document.getElementById("buy")!).fontSize)
    // Two steps up, on whole pixels: 13.33px becomes 15px.
    assert.equal(after, `${Math.round(parseFloat(before)) + 2}px`, "the page shows the change at once")
    // The words, edited in place: Enter keeps them and gives the keyboard back to the note.
    await pressTweak(page, "text")
    await page.keyboard.type("Buy today")
    await page.keyboard.press("Enter")
    assert.equal(await page.evaluate(() => document.getElementById("buy")!.textContent), "Buy today")
    assert.equal((await picks(page)).length, 1, "clicks and keys in the words never picked anything")
    await page.keyboard.press("Enter")
    const saved = await waitFor(page, "note_saved")
    assert.deepEqual(saved.pickIds, [picked.pickId])
    assert.equal(saved.text, "")
    assert.deepEqual(saved.tweaks?.map((tweak) => tweak.property).sort(), ["border-radius", "font-size", "text"])
    const size = saved.tweaks!.find((tweak) => tweak.property === "font-size")!
    assert.deepEqual([size.from, size.to], [before, after])
    assert.deepEqual(saved.tweaks!.find((tweak) => tweak.property === "text"), { property: "text", from: "Buy now", to: "Buy today" })
    // Kept: the page keeps showing it.
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById("buy")!).fontSize), after)
    // A second note, tweaked and dropped: everything goes back.
    await clickCenter(page, "#later")
    await waitFor(page, "element_selected", 2)
    const laterBefore = await page.evaluate(() => getComputedStyle(document.getElementById("later")!).padding)
    await pressTweak(page, "looser")
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.getElementById("later")!).padding), laterBefore)
    await page.keyboard.press("Escape")
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById("later")!).padding), laterBefore)
    assert.equal(await page.evaluate(() => document.getElementById("later")!.getAttribute("style")), null, "no trace left on the element")
  } finally {
    await page.close()
  }
})

test("wave 2: a number's color says where its request is: ready, being worked on, done", async () => {
  const { page } = await open()
  try {
    await clickCenter(page, "#buy")
    const picked = (await waitFor(page, "element_selected")).evidence
    await page.keyboard.press("Escape")
    const post = (payload: Record<string, unknown>) => page.evaluate(([key, message]) => window.postMessage({ ...(message as Record<string, unknown>), [key as string]: true }, "*"), [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY, payload] as const)
    const badge = () => page.evaluate(() => {
      const node = document.querySelector('[data-codevalanchev2-preview-inspector-overlay="pin-badge"]') as HTMLElement | null
      return node ? { state: node.getAttribute("data-pin-state"), background: getComputedStyle(node).backgroundColor, shown: node.style.display !== "none" } : null
    })
    for (const [state, expected] of [[null, "ready"], ["working", "working"], ["done", "done"]] as const) {
      await post({ type: "set_pins", pins: [{ id: "c1", number: 1, selector: "#buy", pickId: picked.pickId, ...(state ? { state } : {}) }] })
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
