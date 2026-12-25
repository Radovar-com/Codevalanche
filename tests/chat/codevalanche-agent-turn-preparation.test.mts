import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { createAgentTurnPreparation, watchAgentTurnPreparation } from "../../app/studio/_components/containers/agentTurnPreparation.ts"
import { requestAgentTurnPreparation } from "../../app/studio/_components/agentTurnJournalClient.ts"

test("each moment asks once for a project, also after a failure", async () => {
  const asked: string[] = []
  const prepare = createAgentTurnPreparation(async workspaceId => { asked.push(workspaceId); throw new Error("offline") })
  prepare("", "opened")
  prepare("one", "opened")
  await new Promise(resolve => setImmediate(resolve))
  prepare("one", "opened")
  prepare("one", "words")
  prepare("one", "words")
  prepare("two", "opened")
  assert.deepEqual(asked, ["one", "one", "two"])
})

test("entering the box asks at once, staying asks after 2 s, passing through asks for nothing", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const focus = (target: EventTarget) => { const event = new Event("focusin"); Object.defineProperty(event, "target", { value: box }); target.dispatchEvent(event) }
  const box = {}
  let asked = 0
  const watch = (current: unknown = box) => {
    const target = new EventTarget()
    return { target, stop: watchAgentTurnPreparation(() => current, () => { asked += 1 }, target as unknown as Document) }
  }
  const entered = watch()
  focus(entered.target)
  assert.equal(asked, 1)
  t.mock.timers.tick(5_000)
  focus(entered.target)
  assert.equal(asked, 1, "one ask for one opening")
  const stayed = watch({})
  focus(stayed.target)
  t.mock.timers.tick(1_999)
  assert.equal(asked, 1, "another field is not the box")
  t.mock.timers.tick(1)
  assert.equal(asked, 2)
  const passed = watch()
  t.mock.timers.tick(1_000)
  passed.stop()
  t.mock.timers.tick(5_000)
  focus(passed.target)
  assert.equal(asked, 2)
})

test("the request names only the action, and the composer's change handler sends it", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const sent: [string, unknown][] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push([String(url), JSON.parse(String(init.body))])
    return Response.json({ ok: true }, { status: 202 })
  }) as typeof fetch
  await requestAgentTurnPreparation("w 1")
  assert.deepEqual(sent, [["/api/codevalanche/workspaces/w%201/agent-turns", { action: "prepare" }]])
  const container = [
    readFileSync(path.resolve(import.meta.dirname, "../../app/studio/_components/containers/useAgentChatSessionState.ts"), "utf8"),
    readFileSync(path.resolve(import.meta.dirname, "../../app/studio/_components/containers/AgentChatContainer.tsx"), "utf8"),
  ].join("\n")
  assert.match(container, /useAgentTurnPreparation\(input\.selectedWorkspace\.id, input\.conversationId, chatInputRef\)/u)
  const change = container.slice(container.indexOf("onChangeAgentPrompt={(prompt: string) => {"))
  assert.match(change.slice(0, change.indexOf("}}")), /prepareAgentTurnUndo\(input\.selectedWorkspace\.id, prompt\)/u)
})
