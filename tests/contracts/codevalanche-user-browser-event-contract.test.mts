import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { isUserBrowserEvent, userBrowserEventMembers } from "../../lib/generated/contracts/user-browser-event/index.ts"
import { OUTPUT, OWNER, userBrowserEventTypes } from "../../scripts/contracts/generate-user-browser-event.mjs"

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n")

test("the browser tab event in TypeScript is the one the shell declares", () => {
  assert.equal(read(OUTPUT), userBrowserEventTypes(read(OWNER)))
})

test("a pick always says whether a person pressed in the tab", () => {
  assert.match(read(OUTPUT), /readonly type: "inspector"; [^}]*readonly pressed: boolean \}/u)
})

test("a field the generator cannot read stops it instead of being dropped", () => {
  const owner = read(OWNER)
  assert.throws(() => userBrowserEventTypes(owner.replace("        pressed: bool,", "        pressed: Option<bool>,")), /does not read/u)
  assert.throws(() => userBrowserEventTypes(owner.replace("        pressed: bool,", "        pressed: Unknown,")), /unknown type/u)
})

test("the bridge lets through every pick the shell sends, and only that shape", () => {
  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  const start = bridge.indexOf("  const userBrowserId = ")
  const end = bridge.indexOf("\n  }\n", bridge.indexOf("  const userBrowserEvent = ")) + 5
  const admits = new Function(`${bridge.slice(start, end)}\nreturn userBrowserEvent`)() as (event: unknown) => boolean
  const event = { type: "inspector", tabId: "tab-1", payload: { type: "element_selected" } }
  assert.equal(admits({ ...event, pressed: true }), true)
  assert.equal(admits({ ...event, pressed: false }), true)
  for (const refused of [event, { ...event, pressed: "yes" }, { ...event, pressed: true, url: "https://example.com/" }]) {
    assert.equal(admits(refused), false)
  }
})

test("the bridge lets through every event the shell declares, with exactly its members", () => {
  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  const start = bridge.indexOf("  const userBrowserId = ")
  const end = bridge.indexOf("\n  }\n", bridge.indexOf("  const userBrowserEvent = ")) + 5
  const admits = new Function(`${bridge.slice(start, end)}\nreturn userBrowserEvent`)() as (event: unknown) => boolean
  const sample: Record<string, unknown> = {
    tabId: "tab-1", workspaceDigest: "0123456789abcdef", url: "https://example.com/", canGoBack: true, canGoForward: false,
    permissionKind: 2, bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true, payload: {}, pressed: false, title: "Example",
    icon: "data:image/png;base64,iVBORw0KGgo=", loading: true,
  }
  for (const [type, members] of Object.entries(userBrowserEventMembers)) {
    const event = { type, ...Object.fromEntries(members.map(member => [member, sample[member]])) }
    assert.deepEqual([type, admits(event), isUserBrowserEvent(event)], [type, true, true])
    const { [members[0]]: _dropped, ...short } = event as Record<string, unknown>
    for (const other of [{ ...event, extra: 1 }, short]) assert.deepEqual([type, admits(other), isUserBrowserEvent(other)], [type, false, false])
  }
  const icon = (icon: string) => admits({ type: "faviconChanged", tabId: "tab-1", url: "http://localhost:4004/", icon })
  assert.equal(icon(""), true, "a page without an icon")
  for (const refused of ["https://example.com/favicon.ico", "data:image/svg+xml;base64,iVBORw0KGgo=", "data:image/png;base64,R0lG", `data:image/png;base64,iVBORw0KGgo${"A".repeat(87_381)}`]) {
    assert.equal(icon(refused), false)
  }
})
