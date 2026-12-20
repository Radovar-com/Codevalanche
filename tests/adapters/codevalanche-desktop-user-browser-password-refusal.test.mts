/**
 * Lot G — G3 (SEC-06, audit pass 2): the agent's `browser_type` refuses a
 * password field in the built-in browser.
 *
 * Codevalanche never handles autofill, passwords or contact information (the
 * Settings > Browser line that said so was retired as caveat copy on 12 Oct
 * 2026; the guarantee is this behaviour, not the sentence). The native
 * tab's DOM program (`desktop/src-tauri/src/window/user_browser_agent.js`)
 * filled any text-like input, a password field included, with whatever text
 * the agent supplied. It now refuses one before touching it: no focus, no
 * value, no input event. A password field is `type="password"` or a field that
 * declares itself one through `autocomplete` (`current-password`,
 * `new-password`).
 *
 * The first case runs the real program in a minimal page model, so it needs
 * no browser and runs anywhere, the isolation sweep included. The second runs
 * it in a real Chromium when Playwright has one.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import vm from "node:vm"

const PROGRAM = fs.readFileSync("desktop/src-tauri/src/window/user_browser_agent.js", "utf8")
const REFUSED = "user_browser_agent_password_field_refused"

type Field = { readonly tag: "input" | "textarea"; readonly label: string; readonly attributes: Record<string, string> }

/** Just enough of a page for the program's snapshot and type paths. */
function fakePage(fields: readonly Field[]) {
  let lastScrolled: unknown = null
  class FakeElement {
    tagName: string
    attributes: Record<string, string>
    isConnected = true
    disabled = false
    readOnly = false
    isContentEditable = false
    innerText = ""
    textContent = ""
    labels: Array<{ innerText: string }> = []
    style: Record<string, string> = {}
    events: string[] = []
    focused = false
    storedValue = ""
    constructor(tag: string, attributes: Record<string, string> = {}) {
      this.tagName = tag.toUpperCase()
      this.attributes = { ...attributes }
    }
    getAttribute(name: string) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null }
    hasAttribute(name: string) { return Object.hasOwn(this.attributes, name) }
    setAttribute(name: string, value: string) { this.attributes[name] = String(value) }
    getBoundingClientRect() { return { left: 10, top: 10, width: 120, height: 24 } }
    scrollIntoView() { lastScrolled = this }
    focus() { this.focused = true }
    contains(other: unknown) { return other === this }
    dispatchEvent(event: { type: string }) { this.events.push(event.type); return true }
  }
  class HTMLInputElement extends FakeElement {
    get type() { return (this.getAttribute("type") || "text").toLowerCase() }
  }
  class HTMLTextAreaElement extends FakeElement {}
  for (const prototype of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
    Object.defineProperty(prototype, "value", {
      get(this: FakeElement) { return this.storedValue },
      set(this: FakeElement, value: string) { this.storedValue = value },
    })
  }
  const elements = fields.map((field) => {
    const element = field.tag === "input" ? new HTMLInputElement("input", field.attributes) : new HTMLTextAreaElement("textarea", field.attributes)
    element.labels = [{ innerText: field.label }]
    return element
  })
  const root = new FakeElement("html")
  let marker: FakeElement | null = null
  const document = {
    title: "Sign in",
    body: { innerText: "Sign in" },
    documentElement: { appendChild: (child: FakeElement) => { marker = child } },
    querySelectorAll: () => elements,
    querySelector: () => marker,
    createElement: (tag: string) => new FakeElement(tag),
    elementFromPoint: () => lastScrolled ?? root,
  }
  class Event {
    type: string
    constructor(type: string) { this.type = type }
  }
  class InputEvent extends Event {}
  const context = vm.createContext({
    document,
    location: { href: "https://login.example.test/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    HTMLInputElement,
    HTMLTextAreaElement,
    Event,
    InputEvent,
  })
  vm.runInContext("var window = globalThis;", context)
  // Cloned out of the page's realm, as the shell's JSON bridge does.
  const run = (request: Record<string, unknown>) => JSON.parse(JSON.stringify(vm.runInContext(PROGRAM.replace("__REQUEST__", JSON.stringify({
    agentKey: "__password_refusal_test", deadlineMs: Date.now() + 15_000, ...request,
  })), context))) as { ok: boolean; error?: string; result?: { elements: Array<{ ref: string; name: string }> } }
  return { elements, run }
}

const FIELDS: readonly Field[] = [
  { tag: "input", label: "Email", attributes: { type: "email", autocomplete: "username" } },
  { tag: "input", label: "Password", attributes: { type: "password" } },
  { tag: "input", label: "Password again", attributes: { type: "PASSWORD" } },
  { tag: "input", label: "Current password (shown)", attributes: { type: "text", autocomplete: "current-password" } },
  { tag: "input", label: "New password (shown)", attributes: { autocomplete: "section-signup new-password" } },
  { tag: "input", label: "Search", attributes: { type: "search" } },
  { tag: "textarea", label: "Notes", attributes: {} },
]

test("browser_type refuses every password field, untouched, and still fills the rest", () => {
  const page = fakePage(FIELDS)
  let snapshot = 0
  const typeInto = (label: string, text: string) => {
    const taken = page.run({ action: "snapshot", snapshotId: `s${++snapshot}` })
    assert.equal(taken.ok, true)
    const ref = taken.result!.elements.find((element) => element.name === label)!.ref
    return page.run({ action: "type", snapshotId: `s${snapshot}`, ref, text })
  }
  for (const label of ["Password", "Password again", "Current password (shown)", "New password (shown)"]) {
    assert.deepEqual(typeInto(label, "hunter2"), { ok: false, error: REFUSED }, label)
    const element = page.elements[FIELDS.findIndex((field) => field.label === label)]!
    assert.equal(element.storedValue, "", `${label}: a value was written`)
    assert.equal(element.focused, false, `${label}: the field was focused`)
    assert.deepEqual(element.events, [], `${label}: the page was told something was typed`)
  }
  for (const label of ["Email", "Search", "Notes"]) {
    assert.equal(typeInto(label, `${label} text`).ok, true, label)
    const element = page.elements[FIELDS.findIndex((field) => field.label === label)]!
    assert.equal(element.storedValue, `${label} text`, label)
    assert.deepEqual(element.events, ["input", "change"], label)
  }
})

test("in a real Chromium, browser_type refuses the password field and fills the email", async (t) => {
  const { chromium } = await import("@playwright/test")
  let browser: Awaited<ReturnType<typeof chromium.launch>>
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    t.skip(`no Playwright Chromium here: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
    return
  }
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<label for="email">Email</label><input id="email" type="email" autocomplete="username">
    <label for="password">Password</label><input id="password" type="password">
    <label for="shown">Current password</label><input id="shown" autocomplete="current-password">`)
  const run = async (request: Record<string, unknown>) => page.evaluate(source => (0, eval)(source), PROGRAM.replace("__REQUEST__", JSON.stringify({
    agentKey: "__password_refusal_chromium", deadlineMs: Date.now() + 15_000, ...request,
  })))
  let snapshot = 0
  const typeInto = async (label: string, text: string) => {
    const taken = await run({ action: "snapshot", snapshotId: `c${++snapshot}` })
    const ref = taken.result.elements.find((element: { name: string }) => element.name === label).ref
    return run({ action: "type", snapshotId: `c${snapshot}`, ref, text })
  }
  assert.deepEqual(await typeInto("Password", "hunter2"), { ok: false, error: REFUSED })
  assert.deepEqual(await typeInto("Current password", "hunter2"), { ok: false, error: REFUSED })
  assert.equal(await page.locator("#password").inputValue(), "")
  assert.equal(await page.locator("#shown").inputValue(), "")
  assert.notEqual(await page.evaluate(() => document.activeElement?.id), "password")
  assert.equal((await typeInto("Email", "person@example.test")).ok, true)
  assert.equal(await page.locator("#email").inputValue(), "person@example.test")
})
