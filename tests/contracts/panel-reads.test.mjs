import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { checkedPanel, extractPanel, panelSource } from "../../scripts/contracts/generate-panel-reads.mjs"
import { forbiddenReply, missingReply } from "../../lib/generated/contracts/workspace-routes/panel-reads.ts"
import { readProjectsAttentionView } from "../../lib/projects/codevalancheProjectsAttentionView.ts"

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
const input = checkedPanel(read)

test("panel export requires a single compiled marker", () => {
  const marker = "CV_PANEL_READS " + JSON.stringify(input)
  assert.deepEqual(extractPanel("test output\r\n" + marker + "\n"), input)
  for (const text of ["", "prefix " + marker, marker + "\n" + marker]) assert.throws(() => extractPanel(text))
})

test("a stale panel projection fails for every emitted member, unit or deadline", () => {
  const refuse = change => {
    const next = structuredClone(input)
    change(next)
    assert.throws(() => checkedPanel(path => path === panelSource ? JSON.stringify(next) : read(path)))
  }
  const { refusals, ...operations } = input
  for (const id of Object.keys(refusals)) {
    refuse(doc => { doc.refusals[id].status = 200 })
    refuse(doc => { doc.refusals[id].response.properties.ok.const = true })
  }
  for (const [id, op] of Object.entries(operations)) {
    const visit = (node, locate) => {
      if (node.type === "array") return visit(node.items, doc => locate(doc).items)
      for (const [name, field] of Object.entries(node.properties ?? {})) {
        refuse(doc => { delete locate(doc).properties[name] })
        refuse(doc => { locate(doc).properties[name] = { const: "unexpected" } })
        visit(field, doc => locate(doc).properties[name])
      }
    }
    visit(op.response, doc => doc[id].response)
    for (const part of ["limits", "deadlines"]) {
      for (const key of Object.keys(op[part])) refuse(doc => { doc[id][part][key]++ })
    }
    for (const key of ["method", "path", "action", "media", "status"]) refuse(doc => { doc[id][key] += "!" })
    for (let i = 0; i < op.errors.length; i++) refuse(doc => { doc[id].errors[i]++ })
  }
})

test("the historical 403 is bare and the 400 retains its reason", () => {
  const required = "projects_attention_conversation_required"
  const invalid = { ok: false, error: required, message: required }
  assert.equal(missingReply.safeParse(invalid).success, true)
  assert.equal(missingReply.safeParse({ ok: false }).success, false)
  assert.equal(forbiddenReply.safeParse({ ok: false }).success, true)
  assert.equal(forbiddenReply.safeParse(invalid).success, false)
})

test("a historical settled item and an unsupported request retain their neighbors", () => {
  const item = { itemId: "i", requestRevision: 1, requestReceiptRef: "r", itemRevision: 1, status: "approved",
    label: "Review", threadId: "t", conversationId: "c", delivery: { state: "delivered" } }
  const { blocks } = readProjectsAttentionView({ registryRevision: 0, materializationRevision: 0,
    blocks: [{ blockRef: "b", messageId: "m", conversationId: "room", publicationReceiptRef: "p",
      items: [item, { ...item, itemId: "u", status: "unresolved", request: { kind: "next" } }, null, { ...item, itemId: "last" }] }] })
  assert.deepEqual(blocks[0].items.map(row => row.itemId), ["i", "u", "last"])
  assert.equal(blocks[0].invalidItems, 1)
  assert.equal(blocks[0].items[1].unsupported, true)
  assert.equal(blocks[0].items[1].request, undefined)
  assert.deepEqual(blocks[0].items[0], item)
})
