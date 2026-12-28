import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import * as ask from "../../lib/desktop/codevalancheDesktopQuickAsk.ts"
import { CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS } from "../../lib/generated/contracts/desktop-host/window-events.ts"
import * as quit from "../../app/studio/_components/codevalancheStudioQuitGateModel.ts"
import { tauriRegistry } from "../../scripts/contracts/operation-inventory-tauri.mjs"

const files = new Map()
const read = file => {
  if (!files.has(file)) files.set(file, readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", ""))
  return files.get(file)
}
const terminalFile = "desktop/src-tauri/src/proxy/terminal.rs"
const quick = "desktop/src-tauri/src/desktop_integration/quick_ask.rs"
const inbox = "desktop/src-tauri/src/desktop_integration/studio_inbox.rs"
const close = "desktop/src-tauri/src/window/close_gate.rs"
const page = "app/studio/quick-ask/page.tsx"
const hook = "app/studio/_components/useCodevalancheDesktopShellInbox.ts"
const gate = "app/studio/_components/CodevalancheStudioQuitGate.tsx"
const model = "lib/desktop/codevalancheDesktopQuickAsk.ts"
const generated = "lib/generated/contracts/desktop-host/window-events.ts"
const entry = { kind: "quick-ask", text: "Hello" }
const revision = "cee0dcca-b9c3-4f2c-8a88-84f3ef1aa5ed"
const notice = { kind: "journal-ready", journalVerificationRevision: revision }
const direct = { kind: "open", href: "/studio?workspaceId=p&conversationId=c" }
const terminal = { kind: "terminal-conversation", text: "A", workspaceId: "p", conversationId: "c" }
const fresh = { kind: "new-conversation" }

function mutation(file, from, to) {
  const input = read(file)
  assert.ok(input.includes(from), file + " " + from)
  return name => name === file ? input.replace(from, to) : read(name)
}

function mount(file, window, overrides = {}) {
  const exports = {}, clean = []
  const react = {
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useEffect(effect) { clean.push(effect()) },
  }
  const modules = new Map([
    ["react", react],
    ["react/jsx-runtime", { jsx: (_type, props) => props }],
    ["@/lib/desktop/codevalancheDesktopQuickAsk", { ...ask, ...overrides }],
    ["@/app/studio/_components/CodevalancheQuickAskSurface", {}],
    ["@/lib/desktop/notifications/stateNotificationClient", { getStateNotificationClient: () => overrides }],
  ])
  const { outputText } = ts.transpileModule(read(file), { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } })
  runInNewContext(outputText, { exports, window, require: name => {
    assert.ok(modules.has(name), name)
    return modules.get(name)
  } })
  return { exports, unmount: () => clean.forEach(stop => stop()) }
}

test("Quick Ask refocuses only on the native payload-free signal and stops after cleanup", () => {
  const window = new EventTarget()
  const view = mount(page, window)
  const actions = []
  view.exports.default().fieldRef({ focus: () => actions.push("focus"), select: () => actions.push("select") })
  assert.deepEqual(actions, ["focus"])
  const name = ask.CODEVALANCHE_QUICK_ASK_SHOWN_EVENT
  window.dispatchEvent(new Event(name))
  window.dispatchEvent(new CustomEvent(name, { detail: entry }))
  window.dispatchEvent(new CustomEvent(name, { cancelable: true }))
  window.dispatchEvent(new CustomEvent(name))
  view.unmount()
  window.dispatchEvent(new CustomEvent(name))
  assert.deepEqual(actions, ["focus", "focus", "select"])
})

test("The Studio inbox drains the queue at mount and on native wakeups without reading event detail", () => {
  const window = new EventTarget()
  const queue = [entry, notice]
  const received = [], verified = []
  const view = mount(hook, window, {
    drainCodevalancheDesktopShellInbox: () => ask.drainCodevalancheDesktopShellInbox({ __codevalancheDesktopInbox: queue }),
    notifyJournalVerified: id => verified.push(id),
  })
  view.exports.useCodevalancheDesktopShellInbox({ current: value => received.push(value) })
  assert.deepEqual(received, [entry])
  assert.deepEqual(verified, [revision])
  queue.push(fresh, { ...entry, extra: "foreign" }, direct, terminal)
  const name = ask.CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT
  window.dispatchEvent(new CustomEvent(name, { detail: fresh }))
  assert.equal(queue.length, 4)
  window.dispatchEvent(new CustomEvent(name))
  window.dispatchEvent(new CustomEvent(name))
  assert.deepEqual(received, [entry, fresh, direct, terminal])
  assert.equal(queue.length, 0)
  view.unmount()
  queue.push(entry)
  window.dispatchEvent(new CustomEvent(name))
  assert.equal(queue.length, 1)
})

test("Window close accepts exactly the ordinary native Event with default flags", () => {
  const name = quit.CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT
  let calls = 0
  const receive = quit.onDesktopCloseRequest(() => calls++)
  receive(new Event("other"))
  receive(new CustomEvent(name))
  receive(new Event(name, { bubbles: true }))
  receive(new Event(name, { composed: true }))
  assert.equal(calls, 0)
  receive(new Event(name))
  assert.equal(calls, 1)
})

test("All five inbox shapes reject conflicting keys and retain independent Studio policies", () => {
  const decode = ask.readCodevalancheDesktopShellInboxMessage
  for (const value of [entry, fresh, notice, terminal, direct]) {
    assert.deepEqual(decode(value), value)
    assert.equal(decode({ ...value, extra: 1 }), null)
  }
  for (const value of [null, [], { kind: "unknown" }, Object.create(fresh), { ...terminal, workspaceId: ".." },
    { ...direct, href: "/other?workspaceId=p" }, { ...entry, text: "  " }, { ...notice, journalVerificationRevision: "x" }]) {
    assert.equal(decode(value), null)
  }
  const text = "🟠".repeat(CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS)
  assert.equal(decode({ ...entry, text })?.text, text)
  assert.equal(decode({ ...entry, text: text + "x" }), null)
  for (const value of ["", " ", text]) assert.equal(ask.quickAskDraftFits(value), true)
  for (const value of [text + "x", "\ud800", "A\udfff"]) {
    assert.equal(ask.quickAskDraftFits(value), false)
    assert.equal(ask.buildCodevalancheQuickAskSendHref(value), null)
  }
  assert.equal(ask.buildCodevalancheQuickAskSendHref("\u0085"), null)
  assert.ok(ask.buildCodevalancheQuickAskSendHref(text))
  for (const shape of [terminal, entry]) {
    assert.equal(decode({ ...shape, text })?.text, text)
    assert.equal(decode({ ...shape, text: text + "x" }), null)
    for (const invalid of ["\u0085", "\ud800", "A\udfff"]) assert.equal(decode({ ...shape, text: invalid }), null)
    assert.equal(decode({ ...shape, text: "\ufeff" })?.text, "\ufeff")
  }
  assert.equal(decode({ ...terminal, workspaceId: "a".repeat(160) })?.workspaceId.length, 160)
  assert.equal(decode({ ...terminal, conversationId: "b".repeat(161) }), null)
})

test("Window projections follow Rust constants and reject incompatible enum, serializer or dispatch changes", async () => {
  const { renderWindowEvents } = await import("../../scripts/contracts/generate-window-events.mjs")
  const expected = read(generated)
  assert.equal(renderWindowEvents(read), expected)
  for (const [file, from, to] of [
    [terminalFile, "100_000", "10_000"], [terminalFile, "value.len() <= 160", "value.len() <= 150"],
    [quick, "100_000", "50_000"], [quick, "codevalanche-quick-ask-shown", "codevalanche-ask-visible"],
    [inbox, 'INBOX_GLOBAL: &str = "__codevalancheDesktopInbox"', 'INBOX_GLOBAL: &str = "__changed"'],
    [close, 'CLOSE_REQUESTED_EVENT: &str = "codevalanche-desktop-close-requested"', 'CLOSE_REQUESTED_EVENT: &str = "codevalanche-asking"'],
  ]) {
    const changed = mutation(file, from, to)
    assert.notEqual(renderWindowEvents(changed), expected)
    assert.throws(() => tauriRegistry(changed), /stale/)
  }
  for (const [file, from, to] of [
    [terminalFile, "text.chars().count()", "text.len()"], [terminalFile, "b.is_ascii_alphanumeric()", "true"],
    [quick, "text.chars().count()", "text.len()"], [quick, "new CustomEvent(", "new Event("],
    [inbox, "Open { href: String }", "Open { href: bool }"],
    [inbox, "NewConversation,", "NewConversation, Other,"],
    [inbox, '=> "quick-ask",', '=> "question",'],
    [inbox, '"workspaceId":workspace_id', '"workspaceId":conversation_id'],
    [inbox, '"kind": "new-conversation"', '"kind": "other"'],
    [inbox, '"journalVerificationRevision": revision.to_string()', '"revision": revision.to_string()'],
    [inbox, "q.push(m);", "q.push(m.text);"],
    [inbox, "studio.eval(delivery_script(message))", "studio.eval(other(message))"],
    [close, "new Event(", "new CustomEvent("],
    [close, ".eval(close_requested_script())", ".eval(other())"],
  ]) {
    const changed = mutation(file, from, to)
    assert.throws(() => renderWindowEvents(changed), /Window event contract/)
  }
})

test("Window inventory refuses a detached listener, queue reader or stale generated projection", () => {
  const rows = tauriRegistry(read).filter(row => row.transport === "window-event")
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(row.signature?.kind, "generated-window-event")
    assert.equal(row.id, "dom:" + row.signature.name)
  }
  const queue = rows.find(row => row.signature.payload !== "none").signature.payload
  assert.equal(queue.queue, "__codevalancheDesktopInbox")
  assert.equal(queue.variants.length, 5)
  for (const [file, from, to] of [
    ["app/studio/_components/CodevalancheQuickAskSurface.tsx", "quickAskDraftFits(event.target.value)", "true"],
    [page, "fieldRef.current?.select()", "void 0"],
    [hook, "onDesktopInbox(drain)", "onDesktopInbox(() => {})"],
    [hook, "    drain()\n", "    // drain()\n"],
    [hook, "removeEventListener(CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT, onInbox)", "removeEventListener(CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT, drain)"],
    [gate, "gate.onCloseRequested()", "void 0"],
    [model, "return readWindowInboxEntry(value, inboxPolicy)", "return null"],
    [model, "queue.splice(0, queue.length)", "queue.slice()"],
    [generated, "event.detail === null", "true"],
  ]) {
    const changed = mutation(file, from, to)
    assert.throws(() => tauriRegistry(changed), /Window event contract/)
  }
})
