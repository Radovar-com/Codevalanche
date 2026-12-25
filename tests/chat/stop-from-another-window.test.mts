// A message still on its way knew only the Stop pressed on its own composer. Stopped from another
// window, or with "Force stop" in the PC-load notice, its turn ended and the message then started alone.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
// Two windows of the app: each has its own copy of the module, in the same browser.
let windowNumber = 1
registerHooks({ resolve(specifier, context, next) {
  const found = next(specifier, context)
  return /\/agentChatReturnedFollowUp\.ts$/u.test(found.url) ? { ...found, url: `${found.url}?window=${windowNumber}` } : found
} })
const source = "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
type Stops = typeof import("../../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
const first: Stops = await import(source)
const { publishStudioEngineRunningWork, readStudioEngineRunningWork } = await import("../../app/studio/_components/codevalancheStudioEngineState.ts")
const { forceStopCodevalancheHostLoadRun } = await import("../../app/studio/_components/codevalancheHostLoadForceStop.ts")
windowNumber = 2
const second: Stops = await import(source)

async function until(read: () => boolean) {
  while (!read()) await new Promise((resolve) => setImmediate(resolve))
}

test("a Stop pressed in one window is counted once in the other, for that conversation only", { timeout: 5_000 }, async () => {
  const atSend = second.readAgentChatPersonStops("ws:conv")
  first.noteAgentChatPersonStop("ws:conv")
  await until(() => second.readAgentChatPersonStops("ws:conv") !== atSend)
  first.noteAgentChatPersonStop("ws:other")
  await until(() => second.readAgentChatPersonStops("ws:other") === 1)
  assert.equal(second.readAgentChatPersonStops("ws:conv"), atSend + 1)
  assert.equal(first.readAgentChatPersonStops("ws:conv"), 1, "the window that stopped does not hear itself")
})

test("Force stop counts as the person's Stop of that run's conversation, in every window, before the engine answers", { timeout: 5_000 }, async t => {
  const answer = Promise.withResolvers<Response>()
  t.mock.method(globalThis, "fetch", () => answer.promise)
  const items = [{ runId: "run_other", workspaceId: "ws", conversationId: "calm" }, { runId: "run_1", workspaceId: "ws", conversationId: "heavy" }]
  assert.equal(publishStudioEngineRunningWork({ ...readStudioEngineRunningWork(), items: items as never }), true)
  const stopping = forceStopCodevalancheHostLoadRun("run_1")
  assert.equal(first.readAgentChatPersonStops("ws:heavy"), 1)
  await until(() => second.readAgentChatPersonStops("ws:heavy") === 1)
  assert.equal(second.readAgentChatPersonStops("ws:calm"), 0)
  answer.resolve(Response.json({ ok: false }, { status: 503 }))
  await stopping
})
