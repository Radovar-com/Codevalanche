import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"

/**
 * What both providers read about the Computer Use tools: the one catalog the
 * native bridge serves. What the tools do is Rust, tested in
 * desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs.
 */
type Tool = { name: string; description: string; inputSchema: { properties: Record<string, { minItems?: number }> } }
const catalog = JSON.parse(readFileSync(
  new URL("../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json", import.meta.url),
  "utf8",
)) as { computer: Tool[]; summaries: Record<string, string> }
const tools = catalog.computer
const described = (name: string) => {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `${name} left the catalog`)
  return tool.description
}
/** The text of a tool in short mode: its summary, or its whole description when it has none. */
const short = (name: string) => catalog.summaries[name] ?? described(name)

test("an observation-only begin omits then and no tool offers an empty chain", () => {
  const chained = tools.filter((tool) => tool.inputSchema.properties.then)
  assert.deepEqual(chained.map((tool) => tool.name),
    ["computer_begin_session", "computer_click", "computer_type", "computer_press", "computer_set_value"])
  for (const tool of chained) assert.equal(tool.inputSchema.properties.then?.minItems, 1, tool.name)
  assert.match(short("computer_begin_session"), /omit then/i)
  assert.match(short("computer_type"), /Notepad.*set_value/i)
  assert.match(short("computer_set_value"), /replace.*more.*invoke/i)
})

test("the full catalog fits the measured MCP budget and teaches a direct start", () => {
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 6386)
  assert.match(described("computer_begin_session"), /name/i)
})

test("the model is told to wait for each fresh frame before using another action", () => {
  assert.match(described("computer_begin_session"), /one call at a time.*observation\.id/i)
})

test("both providers advertise the same linked steps and frame rules in short mode", () => {
  assert.match(short("computer_begin_session"), /then=.*finish=true/)
  assert.match(short("computer_begin_session"), /observation\.id/)
  assert.deepEqual(tools.filter((tool) => catalog.summaries[tool.name]).map((tool) => tool.name),
    ["computer_launch_app", "computer_begin_session", "computer_observe"])
})
