import assert from "node:assert/strict"
import { reviewWire } from "../../lib/generated/contracts/workspace-routes/review-replies.ts"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as review from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"
import * as generator from "../../scripts/contracts/generate-project-reads.mjs"

const owner = "desktop/native/rust/codevalanche-agent-runtime/src/workspace/"
const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const target = { workspaceId: "w", runId: "r", path: "f" }
const hunk = { hunkId: "hunk_" + "1".repeat(32), diffSha256: "a".repeat(64), scope: "hunk" }
const entry = { ...target, ...hunk, kind: "comment", commentId: "c", id: "c", comment: "note",
  createdAt: "2026-04-04T10:00:00Z", revision: 1, deleted: false }
const rows = async (decisions, more = {}) => review.loadCodevalancheStudioAiReviewLedger({
  workspaceId: "w", fetchImpl: async () => Response.json({ ok: true, decisions, ...more }),
})

test("ledger honors the native scalar boundaries and preserves independent legacy rows", async () => {
  const edge = { ...entry, path: "🙂".repeat(260), comment: "🙂".repeat(2000) }
  const decision = { runId: "r", path: "f", decision: "accepted" }
  const state = await rows([edge, decision, { ...entry, path: edge.path + "x" }, { ...entry, comment: edge.comment + "x" },
    { ...entry, createdAt: "not-a-date" }, { ...entry, reason: 17 }])
  assert.deepEqual(state.invalidRows, [2,3,4,5])
  assert.equal(Object.keys(state.decisions).length, 1)
  assert.equal(Object.values(state.comments)[0][0].comment, edge.comment)
  await assert.rejects(rows([decision], { code: "denied" }))
})

test("a ledger saved under a former project id is read whole, while a confirmation must name this project", async () => {
  const former = { ...entry, workspaceId: "former" }
  const state = await rows([{ ...target, workspaceId: "former", decision: "accepted" }, former])
  assert.equal(state.invalidRows, undefined)
  assert.deepEqual(Object.values(state.decisions), ["accepted"])
  assert.equal(Object.values(state.comments)[0][0].comment, entry.comment)
  const save = decision => review.persistCodevalancheStudioAiReviewComment({ ...entry,
    fetchImpl: async () => Response.json({ ok: true, decision }, { status: 201 }) })
  assert.equal((await save(entry)).id, entry.id)
  await assert.rejects(save(former))
})

test("review rejects a contradictory code and invalid dates in write confirmations", async () => {
  for (const fields of [{ code: "denied" }, { decision: { ...entry, createdAt: "2026-02-31T12:12:12Z" } }]) {
    const fetchImpl = async () => Response.json({ ok: true, decision: entry, ...fields }, { status: 201 })
    await assert.rejects(review.persistCodevalancheStudioAiReviewComment({ ...entry, fetchImpl }))
  }
})

test("review rejects a request beyond native scalar limits before POST and accepts the boundary", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return Response.json({ ok: false }, { status: 409 }) }
  for (const [field, size] of [["runId", 160], ["path", 260], ["comment", 2000]]) {
    const edge = "🙂".repeat(size)
    for (const [send, base] of [
      [review.persistCodevalancheStudioAiReviewComment, entry],
      field === "comment" ? [review.persistCodevalancheStudioAiReviewCommentEdit, { ...entry, expectedRevision: 1 }]
        : [review.persistCodevalancheStudioAiReviewDecision, { ...target, decision: "accepted" }],
    ]) {
      const before = calls
      await assert.rejects(send({ ...base, [field]: edge, fetchImpl }))
      await assert.rejects(send({ ...base, [field]: edge + "a", fetchImpl }))
      assert.equal(calls, before+1)
    }
  }
})

test("the ledger is projected from the actual native schema, writer, and dispatcher", () => {
  assert.ok(reviewWire.Ledger.safeParse({ ok: true, decisions: [entry] }).success)
  assert.ok(reviewWire.Saved.safeParse({ ok: true, decision: entry }).success)
  assert.equal(reviewWire.Ledger.safeParse({ ok: true, rows: [entry] }).success, false)
  assert.equal(reviewWire.Saved.safeParse({ ok: true, row: entry }).success, false)
  const expected = read(generator.reviewLedgerOutput)
  assert.equal(generator.renderReviewLedger(read), expected)
  const file = owner + "schemas.json"
  const live = JSON.parse(read(file))
  const change = mutate => {
    const draft = structuredClone(live)
    mutate(draft.review)
    return () => generator.renderReviewLedger(path => path === file ? JSON.stringify(draft) : read(path))
  }
  for (const key of Object.keys(live.review.properties)) {
    assert.throws(change(schema => { delete schema.properties[key] }), /Project read contract/)
  }
  for (const mutate of [s => s.properties.path.maxLength--, s => s.properties.comment.anyOf[0].maxLength--,
    s => s.properties.hunkId.anyOf[0].pattern = "^other$", s => s.properties.reason.anyOf[0].maxLength--]) {
    assert.notEqual(change(mutate)(), expected)
  }
  for (const [path, from, to] of [
    ["review.rs", "if revision{200}else{201}", "if revision{202}else{201}"],
    ["review.rs", 'ledger::parse("review",&entry)', 'ledger::parse("other",&entry)'],
    ["review.rs", '"workspaceId":m["id"],"runId":body["runId"]', '"workspaceId":m["id"],"other":body["runId"]'],
    ["review.rs", 'e["revision"]=json!(prior["revision"].as_u64().unwrap_or(1)+1)', 'e["revision"]=json!(1)'],
    ["ledger.rs", 'include_str!("schemas.json")', 'include_str!("other.json")'],
    ["../../../codevalanche-ai-transport/src/lib.rs", 'value.chars().count()', 'value.encode_utf16().count()'],
    ["../../../codevalanche-projects/src/studio_history.rs", 'let length = text.chars().count();', 'let length = text.len();'],
  ]) {
    const file = path.startsWith("../") ? "desktop/native/rust/" + path.slice(9) : owner + path
    assert.ok(read(file).includes(from), from)
    assert.throws(() => generator.renderReviewLedger(name => name === file ? read(name).replace(from, to) : read(name)),
      /Project read contract/, from)
  }
})

test("each native review row rule changes the projection or blocks generation", () => {
  const file = owner + "schemas.json"
  const live = JSON.parse(read(file))
  const original = read(generator.reviewLedgerOutput)
  const paths = []
  function collect(value, path) {
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) collect(child, [...path, key])
    } else {
      paths.push(path)
    }
  }
  collect(live.review.properties, ["properties"])
  collect(live.review.required, ["required"])
  const undetected = []
  for (const path of paths) {
    const changed = structuredClone(live.review)
    const field = path.slice(0, -1).reduce((obj, key) => obj[key], changed)
    const key = path.at(-1), value = field[key]
    field[key] = typeof value === "number" ? value + 1 : typeof value === "string" ? value + "!" : !value
    try {
      if (generator.renderReviewLedger(name => name === file ? JSON.stringify({ review: changed }) : read(name)) === original) {
        undetected.push(path.join("."))
      }
    } catch (error) {
      assert.match(error.message, /Project read contract/)
    }
  }
  assert.equal(paths.length, 62)
  assert.deepEqual(undetected, [])
  for (const [key, property] of [["id", "maxLength"], ["runId", "pattern"], ["reason", "enum"], ["scope", "minLength"]]) {
    const changed = structuredClone(live.review)
    const raw = changed.properties[key]
    const rule = raw.anyOf?.[0] ?? raw
    rule[property] = property === "pattern" ? "^x$" : property === "enum" ? ["a"] : 5
    assert.throws(() => generator.renderReviewLedger(name => name === file ? JSON.stringify({ review: changed }) : read(name)),
      /Project read contract/)
  }
})
