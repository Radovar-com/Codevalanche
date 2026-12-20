import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { summarizeCodevalancheToolDescription } from "../../lib/desktop/codevalancheDesktopProgressiveToolDisclosure.ts"
import {
  executeCodevalancheComputerUseTool as execute,
  listCodevalancheComputerUseMcpTools,
  projectCodevalancheComputerUseCodexResult as codex,
  projectCodevalancheComputerUseMcpResult as mcp,
  type CodevalancheComputerUseToolName,
} from "../../lib/desktop/codevalancheDesktopComputerUseTools.ts"
import type { CodevalancheComputerUseRequestEnvelope, CodevalancheComputerUseResponseEnvelope } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"

const target = { id: "w", appId: "a", title: "Notepad", controlTier: "full", scaleFactor: 1, bounds: { x: 0, y: 0, width: 10, height: 10 } }
const app = { id: "a", displayName: "Notepad.exe", identity: { canonicalId: "notepad", digest: "x" }, isRunning: true, windows: [target] }
const session = { id: "s", runId: "run", turnId: "turn", startedAtMs: 1, target }
const observation = { id: "o", targetId: "w", capturedAtMs: 2, accessibility: null, screenshot: {
  id: "image", width: 10, height: 10, dataBase64: "aGVsbG8=", mimeType: "image/png", originX: 0, originY: 0, scaleFactor: 1,
} }
const ids = { sessionId: "s", targetId: "w", observationId: "o" }
const denied = { type: "error", error: { code: "target_denied", message: "Denied", retryable: false } }

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: CodevalancheComputerUseRequestEnvelope[] = []
  const replies: Record<string, unknown> = {
    list_apps: { type: "apps", apps: [app] },
    begin_session: { type: "session_started", session },
    observe: { type: "observation", observation },
    act: { type: "action_completed", observation },
    stop_session: { type: "session_stopped", sessionId: "s", reason: "agent_requested" },
    ...overrides,
  }
  const host = {
    async request(e: CodevalancheComputerUseRequestEnvelope) {
      calls.push(e)
      return { protocolVersion: e.protocolVersion, requestId: e.requestId, response: replies[e.request.type] as CodevalancheComputerUseResponseEnvelope["response"] }
    },
    stop: async () => {},
  }
  return {
    calls,
    run: (tool: CodevalancheComputerUseToolName, args: Record<string, unknown>) =>
      execute({ host, runId: "run", turnId: "turn", tool, arguments: args }),
  }
}
test("a named window reaches its first observation in one call through the approval gate", async () => {
  const { calls, run } = fixture()
  const result = await run("computer_begin_session", { name: "notepad", grantId: "forged", fullAccess: true })
  assert.deepEqual(calls.map(c => c.request.type), ["list_apps", "begin_session", "observe"])
  assert.equal(new Set(calls.map(c => c.requestId)).size, 3)
  assert.ok(calls.every(c => c.runId === "run" && c.turnId === "turn"))
  assert.equal(calls[1].request.windowId, "w")
  assert.equal(calls[1].request.fullAccess, undefined)
  assert.notEqual(calls[1].request.grantId, "forged")
  assert.equal(calls[2].request.sessionId, "s")
  for (const projection of [codex(result).contentItems, mcp(result).content]) {
    assert.equal(projection.length, 2)
    assert.match(JSON.stringify(projection[0]), /untrusted/i)
    assert.match(JSON.stringify(projection[0]), /sessionId/)
  }
})
test("no fuzzy title choice, ambiguous input or capture after refused approval", async () => {
  for (const windows of [[target, { ...target, id: "w2" }], []]) {
    const f = fixture({ list_apps: { type: "apps", apps: [{ ...app, windows }] } })
    assert.equal((await f.run("computer_begin_session", { name: "Notepad" })).response.type, "apps")
    assert.equal(f.calls.length, 1)
  }
  const f = fixture({ begin_session: denied })
  assert.equal((await f.run("computer_begin_session", { name: "Notepad" })).response.type, "error")
  assert.equal(f.calls.length, 2)
  await assert.rejects(f.run("computer_begin_session", { name: "Notepad", appId: "a", windowId: "w" }))
})
test("end after a successful action, keep its image and never retry or stop on a stale action", async () => {
  const f = fixture()
  const result = await f.run("computer_press", { ...ids, keys: ["ctrl", "s"], finish: true })
  assert.equal(result.response.type, "action_completed")
  assert.equal(mcp(result).content.length, 2)
  assert.deepEqual(f.calls[1]?.request, { type: "stop_session", sessionId: "s", reason: "agent_requested" })
  const stale = fixture({ act: { ...denied, error: { ...denied.error, code: "observation_stale" } } })
  await stale.run("computer_type", { ...ids, text: "a", finish: true })
  assert.equal(stale.calls.length, 1)
})
test("five form fields make one guarded action with explicit indices", async () => {
  const f = fixture()
  const more = [2,3,4,5].map(elementIndex => ({ elementIndex, value: String(elementIndex) }))
  await f.run("computer_set_value", { ...ids, elementIndex: 1, value: "1", more })
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].request.actions, [1,2,3,4,5].map(elementIndex => ({ type: "set_value", elementIndex, value: String(elementIndex) })))
})
test("the entire form is checked before any dispatch", async () => {
  const f = fixture()
  for (const more of [[], [{}], [{ elementIndex: 1, value: "dup" }], [{elementIndex: 2, value: "a\nb"}],
    [{ elementIndex: 2, value: "ok", type: "press" }], Array(16).fill({ elementIndex: 2, value: "x" })]) {
    await assert.rejects(f.run("computer_set_value", { ...ids, elementIndex: 1, value: "x", more }))
  }
  assert.equal(f.calls.length, 0)
})
test("an observation-only begin omits then and an empty chain never reaches the host", async () => {
  const tools = listCodevalancheComputerUseMcpTools()
  const chained: string[] = []
  for (const tool of tools) {
    const props = tool.inputSchema.properties as Record<string, { minItems?: number }>
    if (props.then) {
      chained.push(tool.name)
      assert.equal(props.then.minItems, 1, tool.name)
    }
  }
  assert.deepEqual(chained, ["computer_begin_session", "computer_click", "computer_type", "computer_press", "computer_set_value"])
  const f = fixture()
  await assert.rejects(f.run("computer_begin_session", { name: "notepad", then: [] }), /omit then/i)
  assert.equal(f.calls.length, 0)
  await f.run("computer_begin_session", { name: "notepad" })
  assert.ok(f.calls.length > 0)
  for (const tool of tools) {
    const short = summarizeCodevalancheToolDescription(tool.description)
    if (tool.name === "computer_begin_session") assert.match(short, /omit then/i)
    if (tool.name === "computer_type") assert.match(short, /Notepad.*set_value/i)
    if (tool.name === "computer_set_value") assert.match(short, /replace.*more.*invoke/i)
  }
})

test("the full catalog fits the measured MCP budget and teaches a direct start", () => {
  const tools = listCodevalancheComputerUseMcpTools()
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 6386)
  assert.match(tools.find(t=>t.name==="computer_begin_session")!.description,/name/i)
})

test("automatic frames keep editable indices and let a full observe recover the tree", async () => {
  const tree = '  control=50033 name="Wrapper" enabled=true box=0,0,10,10 [index=1]\n'.repeat(65)
    + '  control=50004 name="First field" enabled=true box=0,0,9,9 [index=66]'
  const frame = { ...observation, accessibility: { tree, focusedElement: null, selectedText: null } }
  const f = fixture({ observe: { type: "observation", observation: frame }, act: { type: "action_completed", observation: frame } })
  for (const result of [await f.run("computer_begin_session", { name: "notepad" }), await f.run("computer_type", { ...ids, text: "a" })]) {
    const text = JSON.stringify(mcp(result).content[0])
    assert.ok(text.length < tree.length / 2)
    assert.match(text, /First field/)
    assert.match(text, /index=66/)
    assert.match(text, /untrusted/i)
    assert.doesNotMatch(text, /Wrapper/)
  }
  assert.match(JSON.stringify(codex(await f.run("computer_observe", { sessionId: "s" }))), /Wrapper/)
  assert.equal(frame.accessibility.tree, tree)
})
test("short frames preserve visible form actions and named shape controls ahead of static text", async () => {
  const tree = Array.from({length: 50}, (_,i) => '  control=50020 name="Caption" enabled=true box=0,0,9,9 [index=' + (i+1) + ']').join('\n')
    + '\n  control=50013 name="Rectangle" enabled=true box=1,2,3,4 [index=81]'
    + '\n  control=50011 name="Shapes" enabled=true box=1,2,3,4 [index=82]'
    + '\n  control=50004 name="Field" enabled=true box=1,2,3,4 [index=133]'
    + '\n  control=50000 name="Submit" enabled=true box=1,2,3,4 [index=134]'
  const frame = { ...observation, accessibility: { tree, focusedElement: null, selectedText: null } }
  const f = fixture({ observe: { type: "observation", observation: frame } })
  const begin = await f.run("computer_begin_session", { name: "notepad" })
  for (const projected of [mcp(begin), codex(begin)]) {
    const data = JSON.stringify(projected)
    for (const index of [81,82,133,134]) assert.ok(data.includes("[index=" + index + "]"), String(index))
    assert.equal(data.match(/index=\d+/g)?.length, 40)
  }
  assert.equal(frame.accessibility.tree, tree)
})

test("an element name cannot spoof the enabled action marker in short frames", async () => {
  const tree = Array.from({length: 50}, (_,i) => 'control=50020 name="Caption" enabled=true box=0,0,9,9 [index=' + (i+1) + ']').join('\n')
    + '\ncontrol=50000 name="Pay enabled=true box=1" enabled=false box=1,2,3,4 [index=90]'
    + '\ncontrol=50000 name="Wire\\" enabled=true box=1" enabled=false box=1,2,3,4 [index=91]'
    + '\ncontrol=50000 name="Submit" enabled=true box=1,2,3,4 [index=92]'
  const frame = { ...observation, accessibility: { tree, focusedElement: null, selectedText: null } }
  const f = fixture({ observe: { type: "observation", observation: frame } })
  const data = JSON.stringify(mcp(await f.run("computer_begin_session", { name: "notepad" })))
  assert.ok(data.includes("[index=92]"))
  assert.ok(!data.includes("[index=90]") && !data.includes("[index=91]"))
  assert.equal(data.match(/index=\d+/g)?.length, 40)
})

test("the model is told to wait for each fresh frame before using another action", () => {
  assert.match(listCodevalancheComputerUseMcpTools().find(t=>t.name==="computer_begin_session")!.description,/one call at a time.*observation\.id/i)
})
test("known keys run with the first frame in one call, then the session ends", async () => {
  const { calls, run } = fixture()
  const result = await run("computer_begin_session", {
    name: "notepad", then: [{ text: "Alpha\nBeta" }, { keys: ["ctrl+s"] }], finish: true,
  })
  assert.deepEqual(calls.map(c => c.request.type), ["list_apps", "begin_session", "observe", "act", "stop_session"])
  assert.deepEqual(calls[3].request, { type: "act", sessionId: "s", targetId: "w", observationId: "o", actions: [
    { type: "type", text: "Alpha\nBeta" }, { type: "press", keys: ["ctrl+s"] },
  ] })
  assert.equal(result.response.type, "action_completed")
  assert.equal((result.response as { sessionEnded?: boolean }).sessionEnded, true)
})
test("follow-up steps share one batch only where the planned frame still judges every step", async () => {
  const f = fixture()
  await f.run("computer_click", { ...ids, x: 1, y: 1, then: [{ text: "raport" }, { keys: ["f2"] }] })
  await f.run("computer_set_value", { ...ids, elementIndex: 1, value: "a", more: [{ elementIndex: 2, value: "b" }], then: [{ invoke: 3 }] })
  assert.deepEqual(f.calls.map(c => (c.request.actions as { type: string }[]).map(a => a.type)), [
    ["click", "type", "press"], ["set_value", "set_value", "invoke"],
  ])
  // Typed lines then a save: text is not classified, as for a single computer_type.
  await f.run("computer_type", { ...ids, text: "a\nb", then: [{ keys: ["ctrl+s"] }] })
  // One click into a field, typed text, then Enter: the click's own check judged the focused field.
  await f.run("computer_click", { ...ids, x: 1, y: 1, then: [{ text: "Alpha" }, { keys: ["Enter"] }] })
  const refused = [
    // A submit key after a key that may have moved the focus, or after two clicks' worth of change.
    { tool: "computer_click", args: { x: 1, y: 1, then: [{ keys: ["tab"] }, { keys: ["enter"] }] } },
    { tool: "computer_press", args: { keys: ["tab"], then: [{ keys: ["enter"] }] } },
    // Enter not last, an invoke after keys, an unknown step and a pointer before the frame.
    { tool: "computer_press", args: { keys: ["enter"], then: [{ text: "a" }] } },
    { tool: "computer_type", args: { text: "a", then: [{ invoke: 2 }] } },
    { tool: "computer_type", args: { text: "a", then: [{ click: [1, 1] }] } },
    { tool: "computer_type", args: { text: "a", then: [{ text: "b", keys: ["c"] }] } },
  ] as const
  for (const { tool, args } of refused) {
    const g = fixture()
    await assert.rejects(g.run(tool, { ...ids, ...args }), /computer_use_then_invalid/)
    assert.equal(g.calls.length, 0, tool)
  }
  const early = fixture()
  await assert.rejects(early.run("computer_begin_session", { name: "notepad", then: [{ invoke: 1 }] }), /computer_use_then_invalid/)
  assert.equal(early.calls.length, 0)
})

test("the first batch returns a usable session until closure is confirmed", async () => {
  for (const finish of [false, true]) {
    const f = fixture({ stop_session: denied })
    const answer = await f.run("computer_begin_session", { name: "Notepad", then: [{ text: "ok" }], finish })
    assert.equal(answer.response.sessionId, "s")
    assert.equal(answer.response.sessionEnded, finish ? false : undefined)
    for (const projection of [codex(answer).contentItems, mcp(answer).content]) {
      assert.match(JSON.stringify(projection[0]), /sessionId/)
    }
    assert.equal(f.calls.filter(c => c.request.type === "act").length, 1)
  }
})

test("a failed first batch closes only its new session without replaying it", async () => {
  const args = { name: "Notepad", then: [{ text: "ok" }], finish: true }
  for (const phase of ["act", "observe"]) {
    const f = fixture({ [phase]: denied, stop_session: denied })
    const result = await f.run("computer_begin_session", args)
    assert.equal(result.response.type, "error")
    assert.equal(result.response.sessionId, "s")
    assert.equal(result.response.sessionEnded, false)
    assert.equal(f.calls.at(-1)?.request.type, "stop_session")
    assert.equal(f.calls.filter(c => c.request.type === "act").length, phase === "act" ? 1 : 0)
  }
  const f = fixture({ act: denied })
  const failed = await f.run("computer_begin_session", args)
  assert.equal(failed.response.sessionEnded, true)
  assert.equal(failed.response.sessionId, undefined)
  const bad = fixture()
  await assert.rejects(bad.run("computer_begin_session", { name: "Notepad", finish: true }))
  assert.equal(bad.calls.length, 0)
})

test("validate the whole linked sequence before touching a window", async () => {
  for (const key of ["NumpadEnter", "KP_Enter", "NumpadDelete", "KP_Delete"]) {
    const f = fixture()
    await assert.rejects(f.run("computer_press", { ...ids, keys: [key], then: [{ text: "more" }] }))
    assert.equal(f.calls.length, 0)
  }
  for (const keys of [["Tab", "F2"], ["a+b"], ["Ctrl++x"]]) {
    const f = fixture()
    await assert.rejects(f.run("computer_set_value", { ...ids, elementIndex: 1, value: "x", then: [{ keys }] }))
    await assert.rejects(f.run("computer_begin_session", { name: "Notepad", then: [{ keys }] }))
    assert.equal(f.calls.length, 0)
  }
  const f = fixture()
  await assert.rejects(f.run("computer_click", { ...ids, x: 1, y: 1, count: 2, then: [{ keys: ["KP_Enter"] }] }))
  assert.equal(f.calls.length, 0)
  await f.run("computer_type", { ...ids, text: "x", then: [{ keys: ["Ctrl++"] }] })
  assert.equal(f.calls.length, 1)
})

test("both providers advertise the same linked steps and frame rules in short mode", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json", import.meta.url), "utf8"))
  assert.deepEqual(catalog.computer, listCodevalancheComputerUseMcpTools())
  for (const tool of catalog.computer) {
    const short = summarizeCodevalancheToolDescription(tool.description)
    assert.equal(catalog.summaries[tool.name] ?? tool.description, short, tool.name)
    if (tool.name === "computer_begin_session") {
      assert.match(short, /then=.*finish=true/)
      assert.match(short, /observation\.id/)
    }
  }
})
