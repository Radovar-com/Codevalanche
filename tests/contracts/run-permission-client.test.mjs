import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { sendAgentChatLiveNativePermission as send, withAgentChatLiveNativePermission as bind } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const input = { contractId: "example", value: "sample", native: {} }
const live = { ok: true, runId: "r", applied: "live" }
const next = { ...live, applied: "next_turn", reason: "run_not_live" }
const sendWith = fetchImpl => send({ runId: "r", permission: input, fetchImpl })
const answer = (value, status = 200) => sendWith(async () => Response.json(value, { status }))
const tick = () => new Promise(resolve => setImmediate(resolve))

test("permission screen keeps the operation path and the exact submitted choice", async () => {
  const calls = []
  const result = await send({ runId: " run /? ", permission: input, fetchImpl: async (url, init) => {
    calls.push([url, init.method, JSON.parse(init.body)])
    return Response.json({ ...live, runId: "run /?" })
  } })
  assert.equal(result.applied, "live")
  assert.deepEqual(calls, [["/api/codevalanche-desktop/agent/runs/run%20%2F%3F/permission-mode", "POST", { permission: input }]])
})
test("permission screen requires the exact run even when the reply claims live", async () => {
  for (const runId of [undefined, null, "", "other", 5]) assert.equal(await answer({ ...live, runId }), null)
})
test("permission screen cannot confirm live on non-success HTTP or unexpected success statuses", async () => {
  for (const status of [201, 202, 400, 403, 404, 409, 503]) assert.equal(await answer(live, status), null)
})
test("permission screen rejects contradictory or incomplete live receipts", async () => {
  for (const change of [{ ok: false }, { ok: 1 }, { applied: "other" }, { applied: undefined },
    { applied: [] }, { error: "permission_invalid" }, { code: "failed" }, { errorCode: "failed" }, { statusCode: 503 }, { errorInfo: {} }, { status: "failed" }, { reason: "no_answer" }]) {
    assert.equal(await answer({ ...live, ...change }), null)
  }
  assert.equal(await answer({ ...next, reason: 7 }), null)
})
test("permission screen preserves native next-turn reasons and valid live receipts", async () => {
  assert.deepEqual(await answer(live), live)
  for (const reason of ["harness_default", "harness_applies_next_turn", "run_not_live", "no_answer", "provider message"]) {
    assert.deepEqual(await answer({ ...next, reason }), { ...next, reason })
  }
})
test("permission screen treats unreadable replies and transport errors as unconfirmed", async () => {
  assert.equal(await sendWith(async () => new Response("{")), null)
  const raw = value => sendWith(async () => new Response(value))
  for (const extra of ['"runId":"other"', '"run\\u0049d":"other"', '"ok":false', '"applied":"next_turn"']) {
    assert.equal(await raw("{" + extra + "," + JSON.stringify(live).slice(1)), null)
  }
  const metadata = { runId: "another", details: ['x":[}{', { text: "\\\\", ok: false }] }
  assert.deepEqual(await raw(JSON.stringify({ metadata, ...live }, null, 2)), live)
  assert.equal(await sendWith(async () => { throw Error("offline") }), null)
})
test("permission screen enforces Unicode scalar route limits and UTF-16 object limits before sending", async () => {
  const calls = []
  const probe = (runId, permission) => send({ runId, permission, fetchImpl: async (_, init) => {
    calls.push(JSON.parse(init.body))
    return Response.json({ ...live, runId })
  } })
  const exact = { ...input, value: "🐾".repeat(128) }
  const route = "🐾".repeat(512)
  assert.deepEqual(await probe(route, exact), { ...live, runId: route })
  for (const bad of [route + "x", "r\nx", "r\u007f", "r\ud800"]) assert.equal(await probe(bad, exact), null)
  for (const value of [exact.value+"x", [], null, 2, " ", " x", "\ud800"]) assert.equal(await probe("r", { ...input, value }), null)
  assert.deepEqual(calls,[{ permission: exact }])
})
test("permission screen keeps the public nullable and string alternatives bounded in scalars", async () => {
  const calls = []
  const fetchImpl = async (_,init) => {
    calls.push(JSON.parse(init.body))
    return Response.json(next)
  }
  const exact = "🐾".repeat(256)
  for (const permission of [null,exact,exact+"x",[],5]) await send({runId:"r",permission,fetchImpl})
  assert.deepEqual(calls,[{ permission:null },{ permission:exact }])
})
test("permission screen reports next turn on a mismatched reply and preserves the next valid confirmation", async t => {
  const reports = [], picks = [], calls = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url,JSON.parse(init.body)])
    return Response.json(calls.length === 1 ? { ...live,runId:"other" } : live)
  })
  const choose = bind(value => picks.push(value), () => "r", report => reports.push(report))
  choose(input)
  choose({ ...input,value:"other" })
  await tick()
  await tick()
  assert.deepEqual(picks.map(item=>item.value),["sample","other"])
  assert.deepEqual(calls.map(([,body])=>body.permission.value),["sample","other"])
  assert.deepEqual(reports,[{setting:"permission",applied:"next_turn"},{setting:"permission",applied:"live"}])
})
test("permission screen serializes same-run requests even when the first reply is delayed", async t => {
  const pending = [], reports = []
  t.mock.method(globalThis, "fetch", () => new Promise(done=>pending.push(done)))
  const choose = bind(()=>{}, () => "r", report => reports.push(report))
  choose(input)
  choose(input)
  await tick()
  assert.equal(pending.length,1)
  pending[0](Response.json(live))
  await tick()
  assert.equal(pending.length,2)
  pending[1](Response.json(next))
  await tick()
  assert.deepEqual(reports,[{setting:"permission",applied:"live"},{setting:"permission",applied:"next_turn"}])
})

test("permission projection matches the published operation, request schema and reader under mutations", async t => {
  const { permissionOperation, renderPermissionClient } = await import("../../scripts/contracts/render-run-permission.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const key = "runs.permissionMode"
  const original = permissionOperation(read)
  const http = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
  const wire = JSON.parse(read(http+"message_contract.json")).operations[key]
  const client = read("lib/agent/codevalancheRunPermission.ts")
  assert.deepEqual(original.request, JSON.parse(read(http+"input_schemas.json"))[original.nativeSchema])
  const project = op => {
    const {policy,...wire} = op
    return {wire,client:renderPermissionClient(op)}
  }
  assert.deepEqual(project(original),{wire,client})
  const refused=[],changedIds=[]
  const cases=planMutations(key,original)
  for(const item of cases) {
    const changed = mutateDeclaration(original,item)
    let candidate
    try { candidate=project(changed) } catch (error) {
      assert.match(error.message,/^Unsupported permission declaration$/u,item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate,{wire,client},item.id)
    changedIds.push(item.id)
  }
  t.diagnostic(JSON.stringify({ operation:key,total:cases.length,refused,changed:changedIds }))
})

const runtime = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/"
for(const [file,before,after] of [
  ["controls.rs", 'ControlReply::Accepted => json!({"ok":true,"applied":"live"})', "changed"],
  ["controls.rs", 'Ok(control_reply::live_setting(id, result))', 'Ok(control_reply::live_setting(tail, result))'],
  ["controls/control_reply.rs", 'result["runId"] = json!(id)', 'result["other"] = json!(id)'],
  ["controls/control_reply.rs", 'SUCCESS: u16 = 200', 'SUCCESS: u16 = 202'],
  ["controls/control_reply.rs", 'const NEXT: &str = "next_turn"', 'const NEXT: &str = "later"'],
  ["controls/control_reply.rs", 'pub reason: String,\n    pub run_id', 'pub deferral_reason: String,\n    pub run_id'],
  ["controls/control_reply.rs", 'pub applied: String,\n    pub run_id', 'pub applied: String,\n    pub id'],
  ["edge.rs", 'id.encode_utf16().count() > 256', 'id.chars().count() > 256'],
  ["service.rs", 'permission_contract::INVALID,', '"other",'],
  ["lib/client-runtime/codevalancheRouteRequest.ts","CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS = 35_000","CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS = 34_000"],
]) test("permission projection refuses owner drift at "+before,async()=>{
  const {permissionOperation} = await import("../../scripts/contracts/render-run-permission.mjs")
  const changed=file.endsWith(".rs") ? runtime+file : file
  const source=read(changed)
  assert.ok(source.includes(before))
  assert.throws(()=>permissionOperation(path=>path===changed?source.replace(before,after):read(path)),/Permission receipt changed:/u)
})

test("permission picker preserves the choice but requires a matching 200 before reporting live", async t => {
  const { agentMessageRoutes } = await import("../../lib/generated/contracts/agent-message/index.ts")
  const route = agentMessageRoutes["runs.permissionMode"]
  const reports = [], picks = [], calls = []
  const choose = bind(value => picks.push(value), () => "r", value => reports.push(value))
  let reply
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push([path, init.method, JSON.parse(init.body)])
    return reply()
  })
  for (const [make, applied] of [
    [() => Response.json(live), "live"],
    [() => Response.json(next), "next_turn"],
    [() => Response.json({ ...live, runId: "other" }), "next_turn"],
    [() => Response.json({ ...live, error: "permission_invalid" }), "next_turn"],
    [() => Response.json(live, { status: 201 }), "next_turn"],
    [() => Response.json({ ok: false, error: "permission_invalid", runId: "r" }, { status: 400 }), "next_turn"],
    [() => new Response('{"ok":false,"ok":true,"runId":"r","applied":"live"}'), "next_turn"],
    [() => new Response("{"), "next_turn"],
    [() => Response.json(live), "live"],
  ]) {
    reply = make
    choose(input)
    await tick()
    assert.deepEqual(picks.splice(0), [input])
    assert.deepEqual(calls.splice(0), [[route.path("r"), route.method, { permission: input }]])
    assert.deepEqual(reports.splice(0), [{ setting: "permission", applied }])
  }
})

test("permission picker releases the next selection when the first client attempt expires", async t => {
  const { permissionPolicy } = await import("../../lib/agent/codevalancheRunPermission.ts")
  const limit = permissionPolicy.deadlines.clientAttempt.value
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const requests = [], notes = []
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push({ signal: init.signal, choice: JSON.parse(init.body).permission.value })
    if (requests.length > 1) return Response.json(live)
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
  })
  const choose = bind(() => {}, () => "r", note => notes.push(note.applied))
  choose(input)
  choose({ ...input, value: "after" })
  await tick()
  t.mock.timers.tick(limit - 1)
  assert.equal(requests[0].signal.aborted, false)
  assert.equal(requests.length, 1)
  assert.deepEqual(notes, [])
  t.mock.timers.tick(1)
  await tick()
  assert.equal(requests[0].signal.aborted, true)
  assert.deepEqual(requests.map(request => request.choice), [input.value, "after"])
  assert.deepEqual(notes, ["next_turn", "live"])
})
