/**
 * A steer that never left the window, sent with a Figma file open, comes back
 * after a reload as the person's words -- never as the English
 * "[figma] file: ... url: ... Read this Figma design ..." block the agent was
 * sent -- and the same Enter still sends that same steer. One that WAS sent
 * and could not be confirmed stays out of the box (owner, Windows 1.1.80: a
 * delivered question came back into the composer): its own row offers Send
 * again under the same identity.
 *
 * Drives the REAL steer runtime and the REAL outbox over one in-memory store:
 * the first runtime sends and loses the answer; a second one (the reloaded
 * window) recovers the conversation's open intents.
 */
import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { appendCodevalancheFigmaContextPrompt } = await import("../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts")

const WORDS = "Make the header match this frame."
const SENT = appendCodevalancheFigmaContextPrompt(WORDS, {
  url: "https://www.figma.com/design/SyntheticFileKey/Screen?node-id=1-2", fileName: "Synthetic Screen",
})

function studioWindow(records: Map<string, any>, options: { closesBeforeSend?: boolean } = {}) {
  const state = { agentPrompt: "", pendingChatAttachments: [] as unknown[], localEntries: [] as unknown[] }
  const pending: Array<{ runId: string; messageId: string; message: string; contentIntent?: string }> = []
  const requests: unknown[] = []
  const unconfirmed: string[] = []
  let unknowns = 0, changes = 0
  const runtime = createAgentChatSteerUiRuntime({
    storage: {
      async change(key, update) {
        // The window closed after keeping the intent, before claiming its send.
        if (options.closesBeforeSend && ++changes > 1) throw Error("window closed")
        const value = update(records.get(key) ?? null); records.set(key, structuredClone(value)); return structuredClone(value)
      },
      async read(key) { return structuredClone(records.get(key) ?? null) },
      async page(namespace) { return { records: [...records.values()].filter((record) => record.namespace === namespace).map((record) => structuredClone(record)), next: null } },
    },
    fetchImpl: async (_url, options) => { requests.push(JSON.parse(String(options!.body))); return Response.json({ ok: false }, { status: 503 }) },
    current: () => ({
      identity: { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A",
        runId: "run_A", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model_A" },
      conversationKey: "workspace_A:conversation_A", canUseRun: (runId) => runId === "run_A",
      captureContent: () => ({ revision: "r", isContentCurrent: () => true }),
      readComposer: () => state, project: () => undefined,
      changePrompt: (prompt) => { state.agentPrompt = prompt },
      keepUnconfirmed: (attempt) => { unconfirmed.push(attempt.messageId) },
      rememberPending: (attempt) => { pending.push(attempt) }, forgetPending: () => undefined,
      onUnknown: () => { unknowns += 1 },
    }),
  })
  return { runtime, state, pending, requests, unconfirmed, unknowns: () => unknowns }
}

test("a reloaded window puts a never-sent steer's words back, not the agent's Figma block", async () => {
  const records = new Map<string, any>()
  const before = studioWindow(records, { closesBeforeSend: true })
  assert.equal(await before.runtime.submit({ runId: "run_A", messageId: "intent_A", message: SENT }), "indeterminate")
  assert.deepEqual(before.requests, [], "nothing reached the agent")
  before.runtime.dispose()

  const after = studioWindow(records)
  await after.runtime.recover()
  assert.equal(after.unknowns(), 1, "the person is told it could not be confirmed")
  assert.equal(after.state.agentPrompt, WORDS, "the box holds the person's words")
  assert.deepEqual(after.pending, [{ runId: "run_A", messageId: "intent_A", message: SENT, contentIntent: "r" }],
    "the words in the box are still that steer, so sending them again resends it under the same identity")
})

test("a reloaded window keeps a sent, unconfirmed steer out of the box and on its own row", async () => {
  const records = new Map<string, any>()
  const before = studioWindow(records)
  assert.equal(await before.runtime.submit({ runId: "run_A", messageId: "intent_A", message: SENT }), "indeterminate")
  assert.equal(before.requests.length, 1, "it was sent")
  before.runtime.dispose()

  const after = studioWindow(records)
  await after.runtime.recover()
  assert.equal(after.unknowns(), 1)
  assert.equal(after.state.agentPrompt, "", "it may already be with the agent: never back in the box")
  assert.deepEqual(after.unconfirmed, ["intent_A"], "its row offers Send again under the same identity")
  assert.deepEqual(after.pending, [])
})
