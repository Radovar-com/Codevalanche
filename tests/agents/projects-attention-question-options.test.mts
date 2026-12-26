import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createCodevalancheStudioProjectsAttentionStore } from "../../app/studio/_components/codevalancheStudioProjectsAttentionStore.ts"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { ProjectsAttentionViewSchema, readProjectsAttentionView } from "../../lib/projects/codevalancheProjectsAttentionView.ts"

/** The engine lets an agent ask a question with this many choices (`questions::valid_definition`). */
const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-control/src/questions.rs", import.meta.url), "utf8")
const engineMax = Number(/pub const MAX_OPTIONS: usize = (\d+);/u.exec(rust)?.[1])

const item = (agent: string, request: object) => ({
  itemId: `missions:${agent}:run_${agent}`, requestRevision: 9, requestReceiptRef: `missions:${agent}`, itemRevision: 1,
  status: "unresolved", label: `${agent} waits for your approval or answer`, threadId: agent, conversationId: `cwc_${agent}`,
  createdAt: "2026-12-23T12:00:00.000Z", requestEventRef: `native-request:run_${agent}:9`, request,
})
const block = (agent: string, request: object) => ({
  blockRef: `missions:${agent}:run_${agent}`, messageId: `m_${agent}`, conversationId: "cwc_coordinator",
  publicationReceiptRef: `missions:${agent}:run_${agent}`, items: [item(agent, request)],
})
const approval = { kind: "approval", runId: "run_b", approvalId: "ap_1", scope: "command", command: "npm test", cwd: "/w", complete: true, risk: "benign" }
const view = (choices: number) => ({ registryRevision: 4, materializationRevision: 4, blocks: [
  block("a", { kind: "question", runId: "run_a", requestId: "q_1", complete: true, expiresAt: "", questions: [{
    id: "question_1", prompt: "Which repository?", multiSelect: false, allowOther: true,
    options: Array.from({ length: choices }, (_, i) => ({ id: `option_${i + 1}`, label: `Repository ${i + 1}` })),
  }] }),
  block("b", approval),
] })

test("a question with every choice the engine allows does not hide the other agents' requests", () => {
  assert.ok(Number.isSafeInteger(engineMax) && engineMax > 0, "the engine's limit was read from its source")
  assert.match(rust, /q\["options"\][\s\S]*?o\.len\(\) <= MAX_OPTIONS\b/u)
  assert.deepEqual(operationContracts["runs.question"].policy.limits.questionOptions, { value: engineMax, unit: "items" })
  const read = ProjectsAttentionViewSchema.safeParse(view(engineMax))
  assert.equal(read.success, true, `the engine asks with ${engineMax} choices and the app refuses the whole view`)
  assert.deepEqual(read.data?.blocks.map(row => row.items[0]!.request?.kind), ["question", "approval"])
})

test("an ordinary question is read as before and more than the engine's limit is still refused", () => {
  assert.equal(ProjectsAttentionViewSchema.safeParse(view(2)).success, true)
  assert.equal(ProjectsAttentionViewSchema.safeParse(view(engineMax + 1)).success, false)
})

test("the list keeps other blocks when one question exceeds the limit", () => {
  const mixed = readProjectsAttentionView(view(engineMax + 1))
  assert.equal(mixed.blocks.length, 2)
  assert.equal(mixed.blocks[0]!.items[0]!.unsupported, true)
  assert.equal(mixed.blocks[0]!.items[0]!.request, undefined)
  assert.equal(mixed.blocks[1]!.items[0]!.itemId, "missions:b:run_b")
  assert.equal(mixed.blocks[1]!.items[0]!.unsupported, true, "the display label command grants no permission")
})

test("bad items, unknown kinds and scopes are visible without hiding either valid neighbor", () => {
  const valid = { ...approval, scope: "network" }
  const mixed = { ...view(2), blocks: [null, { ...block("a", valid), items: [
    item("a", valid), null, item("b", { ...valid, scope: "future" }), item("c", { kind: "future" }),
    item("d", { ...valid, risk: "new" }), item("e", { ...valid, scope: "terminal.exec" }),
  ] }] }
  assert.equal(ProjectsAttentionViewSchema.safeParse(mixed).success, false)
  const read = readProjectsAttentionView(mixed)
  assert.equal(read.invalidBlocks, 1)
  assert.equal(read.blocks[0]!.invalidItems, 1)
  const rows = read.blocks[0]!.items
  assert.deepEqual(rows.map(row => row.threadId), ["a", "b", "c", "d", "e"])
  assert.deepEqual(rows.map(row => row.request?.kind), ["approval", undefined, undefined, undefined, "approval"])
  assert.deepEqual(rows.map(row => !!row.unsupported), [false, true, true, true, false])
  assert.throws(() => readProjectsAttentionView({ ...mixed, registryRevision: -1 }))
  assert.throws(() => readProjectsAttentionView({ ...mixed, extra: true }))
  assert.deepEqual(readProjectsAttentionView(view(engineMax)).blocks[0]!.items[0]!.request, view(engineMax).blocks[0]!.items[0]!.request)
})

test("the projected card uses scalar limits and preserves empty wording without granting permission", () => {
  const limits = operationContracts["runs.question"].policy.limits
  const projected = { id: "q", prompt: "😀".repeat(limits.attentionPrompt.value), multiSelect: false,
    allowOther: true, options: [{ id: "o", label: "😀".repeat(limits.attentionOptionLabel.value) }] }
  const questions = (prompt: string, count: number) => ({ kind: "question", runId: "r", requestId: "q",
    complete: true, expiresAt: "", questions: Array.from({ length: count }, (_, n) => ({ ...projected, id: "q" + n, prompt })) })
  const accepts = (prompt: string, count: number) => ProjectsAttentionViewSchema.safeParse({
    registryRevision: 1, materializationRevision: 2, blocks: [block("a", questions(prompt, count))],
  }).success
  assert.equal(accepts(projected.prompt, limits.attentionQuestions.value), true)
  assert.equal(accepts(projected.prompt + "!", 1), false)
  assert.equal(accepts("", 1), true)
  assert.equal(accepts("worded", limits.attentionQuestions.value + 1), false)
})

test("the store publishes mixed rows but refuses a mismatched conversation", async () => {
  const path = codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects/attention", "w")
  const descriptor = { workspaceId: "w", conversationId: "cwc_coordinator", scopeKey: "fixture",
    readUrl: path + "?conversationId=cwc_coordinator", streamUrl: path + "/stream?conversationId=cwc_coordinator" }
  const sample = view(2)
  const first = sample.blocks[0]!
  first.items.push(item("x", { ...approval, scope: "future" }))
  const store = createCodevalancheStudioProjectsAttentionStore(descriptor, {
    async read() { return sample }, observe() { return () => {} },
  })
  const release = store.subscribe(() => {})
  try {
    await store.refresh()
    const ready = store.getSnapshot()
    assert.equal(ready.phase, "ready")
    const rows = ready.view?.blocks[0]?.items
    assert.equal(rows?.[0]?.request?.kind, "question")
    assert.equal(rows?.[1]?.unsupported, true)
    first.conversationId = "other"
    await store.refresh()
    assert.equal(store.getSnapshot().phase, "stale")
    assert.equal(store.getSnapshot().view?.blocks[0]?.conversationId, descriptor.conversationId)
  } finally { release() }
})
