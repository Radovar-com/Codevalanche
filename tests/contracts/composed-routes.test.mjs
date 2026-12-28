import assert from "node:assert/strict"
import test from "node:test"
import { inventory, snapshot } from "../../scripts/contracts/operation-inventory.mjs"
import { verifyOperationGaps } from "../../scripts/contracts/check-agent-actions.mjs"
import { createWebRemoteTextDeltaReader, readWebRemoteCatalog } from "../../web-remote/textDelta.mjs"

const files = snapshot(process.cwd())
const data = inventory(files)
const companion = "GET /api/codevalanche-desktop/agent/companion"
const app = "web-remote/ui/WebRemoteApp.tsx", reader = "web-remote/textDelta.mjs"
const bridge = "desktop/native/rust/codevalanche-phone-bridge/src/"
const src = "app/studio/_components/"
const recovery = src + "containers/useCodevalancheSessionRecovery.ts"
const cards = src + "codevalancheStudioWakeGaveUpCardModel.ts"

function changed(file, before, after) {
  const values = new Map(files), source = values.get(file)
  assert.ok(source?.includes(before), file + " " + before)
  values.set(file, source.replace(before, after))
  return values
}

test("Web Remote moves exactly one companion operation into UI scope without crediting its payload", () => {
  const rows = data.operations.filter(row => row.id === companion)
  assert.equal(rows.length, 1)
  assert.ok(!data.outside.some(row => row.id === companion))
  const [route] = rows
  assert.ok(route.explicitUi && !route.catalog)
  assert.equal(route.coverage, "unproven")
  assert.equal(route.screen, undefined)
  assert.equal(route.actionProjection, undefined)
  for (const file of [app, reader, bridge + "policy.rs", bridge + "policy/dispatch.rs", bridge + "events/text_delta.rs",
    "desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/dispatcher.rs"]) {
    assert.ok(route.witnesses.some(w => w.file === file && w.line > 0), file)
  }
  assert.ok(!data.operations.some(row => row.path === "/companion/options"))
  const gaps = verifyOperationGaps(data)
  assert.ok(gaps.unresolvedNativePairs <= 33)
  assert.ok(gaps.unresolvedNativePairs + gaps.httpWithoutProjection <= 317)
  assert.ok(gaps.unresolvedNativePairs + gaps.httpWithoutScreen <= 293)
  const withoutProof = data.operations.map(row => row === route ? { ...row, witnesses: [] } : row)
  assert.throws(() => verifyOperationGaps({ ...data, operations: withoutProof }), /companion/u)
  const substitute = data.operations.map(row => row === route ? { ...row, id: "GET /other" } : row)
  assert.throws(() => verifyOperationGaps({ ...data, operations: substitute }), /companion/u)
  const moved = { ...data, operations: data.operations.filter(row => row !== route), outside: [...data.outside, route] }
  assert.throws(() => verifyOperationGaps(moved), /unresolvedNativePairs/)
})

test("The catalog query, its continuation and the resnapshot fallback choose the same operation", async () => {
  const client = createWebRemoteTextDeltaReader()
  const fingerprint = "c".repeat(64)
  const requests = []
  const read = async body => readWebRemoteCatalog(client, async path => {
    requests.push(path)
    return { status: 200, body }
  })
  const snapshot = { ok: true, conversations: [], textDelta: { v: 1, fingerprint } }
  await read(snapshot)
  await read({ ok: true, conversations: [], textDelta: { v: 0 } })
  assert.deepEqual(requests, ["/companion/options?textDelta=1", "/companion/options?textDelta=1&base=" + fingerprint,
    "/companion/options?textDelta=1", "/companion/options"])
  assert.equal(client.enabled, false)
  assert.ok(data.operations.some(row => row.id === companion && row.witnesses.some(w => w.file === reader)))
})

test("Changing a catalog method, route, bridge, query or result consumer breaks the UI witness", () => {
  for (const [file, from, to] of [
    [app, "request({ method: 'GET', path,", "request({ method: 'POST', path,"],
    [app, "request({ method: 'GET', path,", "request({ method: 'GET', path: '/other',"],
    [app, "setOptions(readWebRemoteOptions(response.body))", "setOptions(null) // setOptions(readWebRemoteOptions(response.body))"],
    [reader, "path(base = '/companion/options')", "path(base = '/companion/other')"],
    [reader, "request(reader.path())", "request('/companion/options')"],
    [reader, "const VERSION = 1", "const VERSION = 3"],
    [reader, "return `${base}?textDelta=", "return `${base}?other="],
    [bridge + "policy.rs", 'route("companion-options", Upstream, "GET"', 'route("companion-options", Upstream, "POST"'],
    [bridge + "policy.rs", 'fixed("/api/codevalanche-desktop/agent/companion")', 'fixed("/api/codevalanche-desktop/agent/other")'],
    [bridge + "policy.rs", "Some(Box::new(move |_| path.to_owned()))", "Some(Box::new(move |_| String::new()))"],
    [bridge + "policy.rs", "(segments == words).then(Params::default)", "(segments != words).then(Params::default)"],
    [bridge + "policy/dispatch.rs", "match read_phone_text_delta_query(&query)", "match read_other_query(&query)"],
    [bridge + "events/text_delta.rs", 'versions != 1 || query.get("textDelta") != Some("1")', 'versions != 1 || query.get("textDelta") != Some("2")'],
    ["desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/dispatcher.rs",
      '"/api/codevalanche-desktop/agent/companion" if request.method == "GET"', '"/api/codevalanche-desktop/agent/companion" if request.method == "POST"'],
  ]) {
    const source = changed(file, from, to)
    assert.throws(() => inventory(source), /Composed HTTP witness/, file + " " + from)
  }
})

test("A dynamic retry and both recovery branches require the real base, parameter and POST call", () => {
  for (const [file, from, to] of [
    [cards, "/:param/projects/owner-cards", "/:param/projects/other"],
    [cards, "encodeURIComponent(id)", "encodeURIComponent(workspaceId)"],
    [cards, 'method: "POST"', 'method: "GET"'],
    [recovery, 'codevalancheRoutePath("/api/codevalanche-desktop/session-recovery")', 'codevalancheRoutePath("/api/other")'],
    [recovery, 'const endpoint = action === "continue_safely" ?', 'const endpoint = action === "end" ?'],
    [recovery, "RECOVERY_ENDPOINT}/end-run", "RECOVERY_ENDPOINT}/continue"],
    [recovery, "requestRouteWithin(endpoint,", "requestRouteWithin(RECOVERY_ENDPOINT,"],
    [recovery, 'method: "POST"', 'method: "POST", ...overrides'],
  ]) {
    const source = changed(file, from, to)
    assert.throws(() => inventory(source), /Composed HTTP witness/, file + " " + from)
  }
})
