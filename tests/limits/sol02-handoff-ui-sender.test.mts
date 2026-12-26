import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import ts from "typescript"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { useAgentChatSteerReceiptPresentation } = await import("../../app/studio/_components/containers/useAgentChatSteerReceiptPresentation.ts")

/** The page's own receipts, from its real hook. */
function pageReceipts() {
  let receipts: ReturnType<typeof useAgentChatSteerReceiptPresentation> | undefined
  renderToString(createElement(() => { receipts = useAgentChatSteerReceiptPresentation({ tenantId: "tenant", userId: "user" }, "workspace_A:conversation_A"); return null }))
  return receipts!
}

function sender() {
  const source = fs.readFileSync("app/studio/_components/containers/useAgentChatDelivery.ts", "utf8")
  const ast = ts.createSourceFile("container.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let node: ts.FunctionDeclaration | undefined
  const visit = (value: ts.Node) => { if (ts.isFunctionDeclaration(value) && value.name?.text === "steerRunningAgent") node = value; ts.forEachChild(value, visit) }
  visit(ast); assert.ok(node)
  let resolve: ((response: Response) => void) | null = null, queued: Response | null = null, generation = 0
  const entries: any[] = [], patches: any[] = [], requests: any[] = [], records = new Map<string, any>()
  const state: any = { agentPrompt: "exact text", pendingChatAttachments: [], localEntries: [] }
  const runtime = createAgentChatSteerUiRuntime({ storage: {
    async change(key, update) { const value = update(records.get(key) ?? null); records.set(key, structuredClone(value)); return structuredClone(value) },
    async read(key) { return records.get(key) ?? null }, async page() { return { records: [], next: null } },
  }, fetchImpl: async (url, options) => {
    requests.push({ url, body: JSON.parse(options!.body as string) })
    if (queued) return queued
    return await new Promise<Response>(done => { resolve = done })
  }, current: () => ({ identity: { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A", runId: "run_A", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model_A" }, conversationKey: "workspace_A:conversation_A", canUseRun: runId => runId === "run_A",
    captureContent: () => { const captured = generation; return { revision: String(captured), isContentCurrent: () => generation === captured } },
    readComposer: () => state, project: entry => { entries.push(entry); state.localEntries.push(entry) },
    changePrompt: prompt => { state.agentPrompt = prompt; patches.push(prompt) }, rememberPending() {}, forgetPending() {}, onUnknown() {},
  }) })
  const bindings = { followUpCapability: { effectiveBehavior: "steer", steerSupported: true }, steerOutbox: runtime, steerReceipts: pageReceipts() }
  const compiled = ts.transpileModule(node.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const invoke = new Function(...Object.keys(bindings), compiled + ";return steerRunningAgent")(...Object.values(bindings))
  const attempt = { runId: "run_A", messageId: "intent_A", message: "exact text" }
  const answer = (response: Response) => { if (resolve) resolve(response); else queued = response }
  const ack = (overrides: any = {}) => {
    const receipt = sol02Receipt("run_A", "intent_A", "exact text", { ...(overrides.runId ? { runId: overrides.runId } : {}), ...(overrides.messageId ? { intentId: overrides.messageId.split(":").at(-1) } : {}) })
    answer(Response.json({ ok: true, runId: "run_A", messageId: "desktop-run-steer:run_A:intent_A", createdAt: receipt.native!.acceptedAt, receipt, ...overrides }))
  }
  return { invoke, attempt, ack, entries, patches, requests, state, mutateContent: () => { generation++ }, fail: () => answer(Response.json({ ok: false }, { status: 503 })) }
}
test("Sol02 CVX005 UI: exact current receipt consumes only current intent", async () => {
  const h = sender(), pending = h.invoke(h.attempt)
  h.ack(); assert.equal(await pending, "delivered")
  assert.equal(h.entries.length, 1); assert.equal(h.entries[0].body, "exact text")
  assert.equal(h.state.agentPrompt, "")
  assert.equal(h.requests.length, 1)
})
for (const mismatch of [{ runId: "foreign_run" }, { messageId: "desktop-run-steer:run_A:foreign_intent" }]) {
  test("Sol02 CVX005 UI: foreign receipt never projects or consumes " + JSON.stringify(mismatch), async () => {
    const h = sender(), pending = h.invoke(h.attempt)
    h.ack(mismatch); assert.equal(await pending, "indeterminate")
    assert.equal(h.entries.length, 0); assert.equal(h.state.agentPrompt, "exact text")
  })
}
test("Sol02 CVX005 UI: intent scalars stay captured across await", async () => {
  const h = sender(), pending = h.invoke(h.attempt)
  h.attempt.message = "mutated text"; h.attempt.runId = "run_B"; h.attempt.messageId = "intent_B"
  h.ack(); assert.equal(await pending, "delivered")
  assert.equal(h.entries[0].body, "exact text")
  assert.equal(h.entries[0].id, "desktop-run-steer:run_A:intent_A")
  assert.equal(h.requests[0].body.messageId, "intent_A")
})
test("Sol02 CVX005/006 UI: old ACK keeps same-text new material", async () => {
  const h = sender(), pending = h.invoke(h.attempt)
  h.state.pendingChatAttachments.push({ localId: "new_file", id: "new_ref", batchId: "new_batch", status: "ready" }); h.mutateContent()
  h.ack(); assert.equal(await pending, "delivered")
  assert.equal(h.state.agentPrompt, "exact text")
  assert.equal(h.state.pendingChatAttachments.length, 1)
  assert.equal(h.entries.length, 1)
})
test("Sol02 CVX005 UI: unknown keeps pending text without a replay", async () => {
  const h = sender(), pending = h.invoke(h.attempt)
  h.fail(); assert.equal(await pending, "indeterminate")
  assert.equal(h.entries.length, 0); assert.equal(h.state.agentPrompt, "exact text"); assert.equal(h.requests.length, 1)
})
