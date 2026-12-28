import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  fetchCodevalancheStudioOwnerCards as list,
  retryCodevalancheStudioOwnerCard as retry,
  codevalancheStudioOwnerCardWaitsForOwner as waits,
  buildCodevalancheStudioWakeGaveUpCard as present,
} from "../../app/studio/_components/codevalancheStudioWakeGaveUpCardModel.ts"

const first = { id: 21, eventCount: 2, kind: "wake_failed", createdAtMs: 1_000 }
const other = { id: 22, eventCount: 3, kind: "wake_refused", createdAtMs: 2_000, retried: true }
const sent = { id: 23, eventCount: 1, kind: "delivery_unconfirmed", createdAtMs: 3_000, agent: { title: "Invoices", conversationId: "c" }, words: "Check" }
const route = "/api/codevalanche/workspaces/p/projects/owner-cards"

async function answer<T>(payload: unknown, run: () => Promise<T>, status = 200) {
  const previous = globalThis.fetch
  const calls: { url: string; method: string | undefined; body: BodyInit | null | undefined }[] = []
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body })
    return Response.json(payload, { status })
  }
  try {
    return { result: await run(), calls }
  } finally { globalThis.fetch = previous }
}

test("An invalid timestamp cannot hide neighboring owner cards or escape the list reader", async () => {
  const { result, calls } = await answer({ ok: true, cards: [
    first, { ...other, createdAtMs: Number.MAX_SAFE_INTEGER }, { id: 7 }, sent,
  ] }, () => list("p"))
  assert.deepEqual(calls, [{ url: route, method: "GET", body: undefined }])
  assert.ok(result)
  assert.deepEqual(result.map(row => row.id), ["21", "22", "23"])
  assert.equal(result[1].createdAt, null)
  assert.deepEqual(result.map(waits), [false, true, true])
  assert.equal(result[2].message?.words, "Check")
  assert.match(present(result[2]).body, /Invoices/)
})

test("An owner card list distinguishes an empty success from refusal and repeated identities", async () => {
  for (const body of [{ ok: true }, { ok: true, cards: {} }, { ok: false, cards: [first] },
    { ok: true, statusCode: 503, cards: [first] }, { ok: true, errorInfo: {}, cards: [first] },
    { ok: true, error: "conflict", cards: [first] }, { ok: true, cards: [{ ...first, kind: "unknown" }] }]) {
    assert.equal((await answer(body, () => list("p"))).result, null)
  }
  assert.deepEqual((await answer({ ok: true, cards: [] }, () => list("p"))).result, [])
  const { result } = await answer({ ok: true, cards: [first, other, { ...first, kind: "wake_refused" }] }, () => list("p"))
  assert.deepEqual(result?.map(row => row.id), ["22"])
  const mixed = await answer({ ok: true, cards: [first, { id: 21, kind: "future" }, sent] }, () => list("p"))
  assert.deepEqual(mixed.result?.map(row => row.id), ["23"])
  assert.equal((await answer({ ok: true, cards: [other] }, () => list("p"), 201)).result, null)
})

test("Owner card excerpts follow the native scalar bound including its shortening suffix", async () => {
  const full = "🟠".repeat(300)
  const suffix = "\n[... shortened; the whole answer is in the agent's conversation]"
  for (const words of [full, full + suffix, full + "x", full + "x" + suffix]) {
    const { result } = await answer({ ok: true, cards: [{ ...sent, words }, other] }, () => list("p"))
    assert.ok(result)
    assert.equal(result.length, 2)
    assert.equal(result[0].message?.words, words === full || words === full + suffix ? words : undefined)
  }
})

test("A retry closes only the requested owner card after an authentic success or terminal conflict", async () => {
  for (const retried of ["yes", "false", 1, null, [], {}]) {
    const { result } = await answer({ ok: true, cards: [{ ...first, retried }, other] }, () => list("p"))
    assert.ok(result)
    assert.equal(result.length, 2)
    assert.equal(result[0].retried, undefined)
    assert.deepEqual(result.map(waits), [true, true])
  }
  const run = () => retry("p", "21")
  const { calls, result } = await answer({ ok: true, card: first }, run)
  assert.equal(result, "closed")
  assert.deepEqual(calls, [{ url: route + "/21/retry", method: "POST", body: undefined }])
  for (const card of [undefined, {}, other, { ...first, eventCount: 0 }, { ...first, createdAtMs: null }]) {
    assert.equal((await answer({ ok: true, card }, run)).result, "failed")
  }
  for (const status of [201, 409, 500]) assert.equal((await answer({ ok: true, card: first }, run, status)).result, "failed")
  assert.equal((await answer({ ok: true, error: "failed", card: first }, run)).result, "failed")
  for (const extra of [{ statusCode: 503 }, { status: "failed" }, { errorInfo: {} }]) {
    assert.equal((await answer({ ok: true, card: first, ...extra }, run)).result, "failed")
    assert.equal((await answer({ ok: false, error: "owner_card_resolved", ...extra }, run, 409)).result, "failed")
  }
  for (const error of ["owner_card_resolved", "owner_card_not_found"]) {
    assert.equal((await answer({ ok: false, error }, run, 409)).result, "closed")
    assert.equal((await answer({ ok: false, error }, run, 500)).result, "failed")
    assert.equal((await answer({ ok: false, error, card: first }, run, 409)).result, "failed")
  }
  assert.equal((await answer({ ok: false, error: "unknown" }, run, 409)).result, "failed")
})

test("An unusable owner card identifier never starts a POST", async () => {
  for (const value of ["", "0", "01", "-2", "1.5", "1/2", "9007199254740992"]) {
    const { calls, result } = await answer({ ok: true, card: first }, () => retry("p", value))
    assert.deepEqual(calls, [])
    assert.equal(result, "failed")
  }
})

test("Owner card routes, payloads, enum arms, refusal codes and bounds have native mutation witnesses", async () => {
  const { renderOwnerCards, ownerCardsOutput, ownerCardClient, renderOwnerCardClient } = await import("../../scripts/contracts/generate-owner-cards.mjs")
  const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r","")
  const data = read(ownerCardsOutput)
  assert.equal(renderOwnerCardClient(read), read(ownerCardClient))
  assert.equal(renderOwnerCards(read), data)
  const api = "desktop/src-tauri/src/native_route_extensions/missions.rs"
  const root = "desktop/native/rust/codevalanche-missions/src/"
  const wire = root + "wake_batches/owner_card.rs"
  const engine = root + "engine.rs"
  function mutation(file: string, from: string, to: string) {
    const source = read(file)
    assert.ok(source.includes(from), from)
    return (path: string) => path === file ? source.replaceAll(from, to) : read(path)
  }
  for (const [file, from, to] of [[api, 'let rest = path.strip_prefix("/api/codevalanche/workspaces/")', 'let rest = path.strip_prefix("/api/other/")'],
    [api, '(Kind::OwnerCards, "GET")', '(Kind::OwnerCards, "PUT")'], [api, 'strip_suffix("/retry")', 'strip_suffix("/again")']]) {
    const changed = mutation(file, from, to)
    assert.throws(() => renderOwnerCardClient(changed), /Owner cards/, from)
  }
  for (const token of ['timeoutMs: null', 'method: "GET"', 'method: "POST"', 'encodeURIComponent(id)', 'answer.status, id']) {
    const changed = mutation(ownerCardClient, token, "changed")
    assert.notEqual(renderOwnerCardClient(changed), changed(ownerCardClient))
  }
  const contract = "lib/generated/contracts/workspace-routes/project-settings.json"
  for (const key of ["id", "eventCount", "kind", "createdAtMs"]) {
    const changed = JSON.parse(read(contract))
    changed.ownerCard[key] = "changed"
    assert.throws(() => renderOwnerCards((file: string) => file === contract ? JSON.stringify(changed) : read(file)), /Owner cards/, key)
  }
  for (const [file, token] of [
    [api, '"projects/owner-cards"'], [api, 'strip_suffix("/retry")'], [api, "*id > 0"],
    [api, '(Kind::OwnerCards, "GET")'], [api, '(Kind::OwnerCardRetry(id), "POST")'],
    [api, 'owner_card_retry_answer(&missions, &workspace, id)'], [api, "answer(200, body)"],
    [api, '"cards": cards'], [api, '"card": card.as_json()'], [api, 'else { 409 }'], [api, '"error": error.code'],
    [root + "wake_batches.rs", "pub event_ids: Vec<i64>"], [root + "wake_batches.rs", "pub created_at_ms: i64"],
    [wire, 'view["agent"]'], [wire, 'view["words"]'],
    [wire, 'view["updates"]'], [wire, 'view["retried"]'], [wire, 'Some(OwnerCardKind::WakeFailed)'],
    [engine, "CardRetry::NotFound"], [engine, "CardRetry::Taken(card)"], [root + "text.rs", "char_indices().nth(max_chars)"],
  ]) {
    const changed = mutation(file, token, "changed")
    assert.throws(() => renderOwnerCards(changed), /Owner cards/, token)
  }
  for (const [file, from, to] of [[engine, "owner_card_not_found", "unavailable"], [engine, "owner_card_resolved", "resolved"],
    [wire, "WORDS_MAX: usize = 300", "WORDS_MAX: usize = 420"], [wire, "wake_failed", "failed"],
    [wire, "wake_refused", "refused"], [wire, "delivery_unconfirmed", "unconfirmed"], [root + "text.rs", "the whole answer", "the answer"]]) {
    assert.notEqual(renderOwnerCards(mutation(file, from, to)), data, from)
  }
})
