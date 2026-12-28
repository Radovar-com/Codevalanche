import "./_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * A message steered while an earlier steered message's files are still held.
 *
 * Steer mode, a harness that takes files mid-run: the person attaches an image
 * and sends A; A rides the steer with its files, and those files stay in the
 * composer until A has its answer. Meanwhile the person sends B, words only.
 * B's own files leave A's out, so B is planned as a steer with no materials --
 * but the steer runtime's guard read the box, still saw A's files, counted
 * them as B's, and answered "indeterminate" without sending anything.
 * No draft was kept, so every re-check and "Send again" answered the same: B
 * stood on "Checking…" and never reached the agent or the queue.
 *
 * Both halves are run for real: the container's own `readComposer` (cut out of
 * its syntax tree) feeds the real steer runtime and the real held-files store.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const repo = process.cwd()
const ts = createRequire(path.join(repo, "package.json"))("typescript") as typeof import("typescript")
const { createAgentChatSteerUiRuntime } = await import("../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { selectAgentChatFollowUpAttachments } = await import("../app/studio/_components/containers/agentChatFollowUpAttachments.ts")
const { holdAgentChatSteerFilesFor, settleAgentChatSteerFilesFor, readAgentChatSteerFilesInFlight } =
  await import("../app/studio/_components/containers/agentChatSteerFiles.ts")
const { SteerReceiptSchema } = await import("../lib/agent/codevalancheSteerWire.ts")
const { steerBodyHash, steerIntentKey } = await import("./_helpers/steerReceiptHash.mts")

const CONTAINER = "app/studio/_components/containers/useAgentChatDelivery.ts"
const KEY = "ws:conv"
const identity = { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "ws", conversationId: "conv",
  runId: "run_A", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "acct", modelId: "m" }

/** The container's `readComposer`, exactly as the steer runtime is handed it. */
function containerReadComposer(bindings: Record<string, unknown>): () => any {
  const source = fs.readFileSync(path.join(repo, CONTAINER), "utf8")
  const tree = ts.createSourceFile(CONTAINER, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: import("typescript").Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === "readComposer") found.push(node.initializer.getText(tree))
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.equal(found.length, 1, "the container hands the steer runtime one readComposer")
  const compiled = ts.transpileModule(`const __reader = (${found[0]})`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function("exports", ...Object.keys(bindings), `${compiled};return __reader`)({}, ...Object.values(bindings))
}

function receipt(intentId: string, message: string) {
  const scope = { tenantId: "tenant", userId: "user", workspaceId: "ws", conversationId: "conv", runId: "run_A", intentId }
  return SteerReceiptSchema.parse({ format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: steerBodyHash(message),
    message, materials: [], attemptId: randomUUID(), phase: "accepted", createdAt: "2026-10-15T00:00:00.000Z",
    native: { harnessId: "codex", acceptedAt: "2026-10-15T00:00:01.000Z" }, refusal: null, projection: "complete" })
}
function memoryStorage() {
  const records = new Map<string, any>()
  return {
    async change(key: string, update: (value: any) => any) { const next = update(records.has(key) ? structuredClone(records.get(key)) : null); records.set(key, structuredClone(next)); return structuredClone(next) },
    async read(key: string) { return records.has(key) ? structuredClone(records.get(key)) : null },
    async page(namespace: string) { return { records: [...records.values()].filter((record) => record.namespace === namespace).map((record) => structuredClone(record)), next: null } },
    async remove(key: string) { records.delete(key) },
  }
}

function studio(chat: { agentPrompt: string; pendingChatAttachments: unknown[]; composerReferences: unknown[] }) {
  const readComposer = containerReadComposer({
    getConversationChatState: () => ({ ...chat, pendingPrompt: null, localEntries: [] }),
    activeConversationKey: KEY,
    agentChatRunActivity: { isRunning: true },
    selectAgentChatFollowUpAttachments,
    readAgentChatSteerFilesInFlight,
  })
  const calls: Array<{ messageId: string; message: string }> = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    return Response.json({ ok: true, receipt: receipt(body.messageId, body.message) })
  }) as unknown as typeof fetch
  const runtime = createAgentChatSteerUiRuntime({
    current: () => ({ identity, conversationKey: KEY, canUseRun: () => true,
      captureContent: () => ({ revision: "r", isContentCurrent: () => true }), readComposer,
      project: () => undefined, changePrompt: () => undefined, rememberPending: () => undefined,
      forgetPending: () => undefined, onUnknown: () => undefined }) as never,
    storage: memoryStorage() as never, fetchImpl,
  })
  return { runtime, calls }
}

const imageOfA = { localId: "local_A", id: "file_A", batchId: "batch_A", fileName: "a.png", mimeType: "image/png",
  kind: "image", sizeBytes: 3, status: "ready" }

test("words sent while an earlier steer's files are still held reach the agent; those files are not theirs", async () => {
  holdAgentChatSteerFilesFor("intent_A", KEY, [imageOfA.localId])
  try {
    const { runtime, calls } = studio({ agentPrompt: "", pendingChatAttachments: [imageOfA], composerReferences: [] })
    assert.equal(await runtime.submit({ runId: "run_A", messageId: "intent_B", message: "B words" }), "delivered",
      "A's held files are A's: B, with no files of its own, is steered")
    assert.deepEqual(calls.map((call) => call.message), ["B words"])
    runtime.dispose()
  } finally { settleAgentChatSteerFilesFor("intent_A") }
})

test("a file of the box's own still stops a word-only steer, as a definite non-delivery that queues it", async () => {
  // Not held by any steer: it belongs to the message being typed, which a
  // steer without materials must not drop. Nothing went out, so "refused".
  const { runtime, calls } = studio({ agentPrompt: "", pendingChatAttachments: [imageOfA], composerReferences: [] })
  assert.equal(await runtime.submit({ runId: "run_A", messageId: "intent_C", message: "C words" }), "refused")
  assert.equal(calls.length, 0, "nothing was sent")
  runtime.dispose()
})

test("a reference in the box answers \"refused\", never an unknown no outbox holds", async () => {
  const { runtime, calls } = studio({ agentPrompt: "", pendingChatAttachments: [], composerReferences: [{ id: "ref" }] })
  assert.equal(await runtime.submit({ runId: "run_A", messageId: "intent_D", message: "D words" }), "refused")
  assert.equal(calls.length, 0)
  runtime.dispose()
})
