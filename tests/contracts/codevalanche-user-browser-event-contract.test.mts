import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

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
