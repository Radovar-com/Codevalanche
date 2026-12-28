import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createConversationTransfer } from "../../lib/desktop/conversation-transfer/conversationTransferClient.ts"

const first = { role: "user", title: "Question", body: "one", createdAt: "2026-01-01T00:00:00Z" }
const last = { ...first, role: "assistant", body: "two", createdAt: "2026-01-01T00:00:01Z" }
const preview = { title: "Example", messages: [first, last], total: 2, pending: 2, willCreateConversation: true }
const receipt = { conversationId: "cwc_transfer_" + "1".repeat(64), total: 2, imported: 2, pending: 0, createdConversation: true }
const file = new File(["{}"], "sample.json")
const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const probe = (page: unknown = preview, result: unknown = receipt) => {
  const calls: string[] = []
  const client = createConversationTransfer(async input => {
    calls.push(String(input))
    return Response.json(calls.length === 1 ? page : result)
  })
  return { calls, prepare: () => client.preview("project", file) }
}
test("transfer accepts matching counts and a concurrent import which already finished", async () => {
  for (const result of [receipt, { ...receipt, imported: 0, createdConversation: false }]) {
    const { prepare } = probe(preview, result)
    assert.deepEqual(await (await prepare()).commit(), result)
  }
})
test("transfer preview rejects contradictory totals and malformed envelopes before any write", async () => {
  for (const change of [{ ok: false }, { errorCode: "failed" }, { error: "failed" }, { title: "" }, { title: "🚀".repeat(61) },
    { total: 1 }, { pending: 2.5 }, { willCreateConversation: 1 }, { messages: [] }, { messages: [last, first] }]) {
    const { calls, prepare } = probe({ ...preview, ...change })
    await assert.rejects(prepare(), /conversation_transfer_failed/)
    assert.equal(calls.length, 1)
  }
})
test("transfer preview keeps a readable neighbor but an incomplete archive cannot be committed", async () => {
  for (const malformed of [null, { ...last, createdAt: "bad" }, { ...last, body: "" }, { ...last, role: "other" },
    { ...last, title: "🚀".repeat(161) }]) {
    const { calls, prepare } = probe({ ...preview, messages: [first, malformed] })
    const prepared = await prepare()
    assert.deepEqual(prepared.preview.messages, [first])
    assert.equal(prepared.preview.incomplete, true)
    await assert.rejects(prepared.commit(), /conversation_transfer_failed/)
    assert.equal(calls.length, 1)
  }
})
test("transfer commit requires the same archive size, no pending messages and a real destination", async () => {
  for (const change of [{ ok: false }, { code: "failed" }, { total: 1 }, { pending: 1 }, { imported: 3 }, { imported: -1 },
    { imported: 1.5 }, { createdConversation: "false" }, { conversationId: "" }, { conversationId: "../other" }]) {
    const { calls, prepare } = probe(preview, { ...receipt, ...change })
    await assert.rejects((await prepare()).commit(), /conversation_transfer_failed/)
    assert.equal(calls.length, 2)
  }
})
test("transfer view marks incomplete evidence and removes the import action", () => {
  const source = read("app/studio/_components/CodevalancheConversationTransfer.tsx")
  assert.match(source, /preview\.incomplete.*studio\.remaining\.partial/)
  assert.match(source, /if \(!prepared \|\| prepared\.preview\.incomplete \|\| busy\) return/)
  assert.match(source, /prepared && !prepared\.preview\.incomplete && !result \? <Button/)
})

test("transfer generator tracks native field names, limits, refusals and timestamp checks", async () => {
  const { renderTransferReplies, archiveContract } = await import("../../scripts/contracts/generate-transfer-replies.mjs")
  const expected = read("lib/generated/contracts/workspace-routes/transfer-replies.ts")
  assert.equal(renderTransferReplies(read), expected)
  const changed = (path: string, value: unknown) => {
    const doc = JSON.parse(read(archiveContract))
    const keys = path.split(".")
    const field = keys.pop()!
    const owner = keys.reduce((object, key) => object[key], doc)
    assert.notEqual(owner[field], value)
    owner[field] = value
    return renderTransferReplies((file: string) => {
      assert.equal(file, archiveContract)
      return JSON.stringify(doc)
    })
  }
  for (const [path, value] of [
    ["preview.response.properties.pending.type", "string"], ["import.response.properties.imported.type", "string"],
    ["errors.1", "active_changed"], ["preview.response.properties.messages.items.properties.createdAt.type", "integer"],
    ["idPrefix", "bad/"], ["import.response.properties.pending.const", "0"],
    ["export.response.properties.sha256.type", "integer"], ["preview.method", "GET"],
    ["export.refusal.properties.errorCode.type", "integer"],
  ] as const) assert.throws(() => changed(path, value), /Studio archive contract/)
  for (const [path, value] of [["bytes", 4194304], ["labelCodePoints", 80], ["titleUtf16", 100], ["digestDigits", 62]] as const) {
    assert.notEqual(changed(path, value), expected)
  }
})
test("transfer uses the native byte cap and keeps only supported refusal codes", async () => {
  let calls = 0
  const client = createConversationTransfer(async () => { calls++; return Response.json({ errorCode: "conversation_transfer_active" }, { status: 409 }) })
  const large = new File([], "large.json")
  Object.defineProperty(large, "size", { value: 8 * 1024 * 1024 + 1 })
  await assert.rejects(client.preview("project", large), /conversation_transfer_file_too_large/)
  assert.equal(calls, 0)
  await assert.rejects(client.preview("project", file), /conversation_transfer_active/)
  assert.equal(calls, 1)
})

test("transfer cannot redirect a local conversation and cannot normalize a nonexistent date", async () => {
  for (const id of ["other_local_chat", "cwc_transfer_" + "A".repeat(64), "cwc_transfer_" + "1".repeat(63)]) {
    const { prepare } = probe(preview, { ...receipt, conversationId: id })
    await assert.rejects((await prepare()).commit(), /conversation_transfer_failed/)
  }
  const { prepare } = probe({ ...preview, messages: [first, { ...last, createdAt: "2026-02-30T00:00:00Z" }] })
  assert.equal((await prepare()).preview.incomplete, true)
})
test("transfer rechecks all counts if an unpublished destination can be recreated", async () => {
  const prior = { ...preview, pending: 0, messages: [], willCreateConversation: false }
  await assert.rejects((await probe(prior).prepare()).commit(), /conversation_transfer_failed/)
  const allPending = { ...preview, willCreateConversation: false }
  assert.deepEqual(await (await probe(allPending).prepare()).commit(), receipt)
})
