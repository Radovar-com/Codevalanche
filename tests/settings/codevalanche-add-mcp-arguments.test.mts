import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheDesktopPluginTransportDraft } from "../../lib/desktop/codevalancheDesktopPluginContracts.ts"

const args = (line: string) => {
  const draft = buildCodevalancheDesktopPluginTransportDraft({ url: "", command: "npx", args: line })
  assert.equal(draft?.type, "stdio")
  return draft?.type === "stdio" ? draft.args : []
}

test("a quoted argument of a new MCP server keeps its spaces and loses its quotes", () => {
  assert.deepEqual(args(String.raw`-y server "C:\Program Files\My Data" -x`), ["-y", "server", String.raw`C:\Program Files\My Data`, "-x"])
  assert.deepEqual(args(String.raw`"C:\My Data\" --root='/home/a b/c'`), [String.raw`C:\My Data` + "\\", "--root=/home/a b/c"])
  assert.deepEqual(args(`--name "" end`), ["--name", "", "end"])
})

test("everything else in the arguments is taken as typed", () => {
  assert.deepEqual(args(""), [])
  assert.deepEqual(args("  -y   @scope/pkg\t--port 80 "), ["-y", "@scope/pkg", "--port", "80"])
  assert.deepEqual(args(String.raw`C:\tools\a.js it's --json {"a":1} "open`), [String.raw`C:\tools\a.js`, "it's", "--json", `{"a":1}`, `"open`])
})
