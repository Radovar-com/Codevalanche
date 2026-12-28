import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { renderHarnessCatalog } from "../../scripts/contracts/generate-harness-catalog.mjs"
import {
  codevalancheHarnessCommandIdentity, fetchCodevalancheDesktopHarnessCommands,
} from "../../lib/desktop/codevalancheDesktopHarnessCommandsClient.ts"

const input = { workspaceRoot: "fixture", harnessId: "codex", driverId: "test", connectionId: "sample" }
const row = { name: "help", description: null, delivery: { kind: "native" }, provenance: "codex-pinned" }
const catalog = {
  schema: "codevalanche.harness-commands@2", status: "ready", harnessId: input.harnessId, connectionId: input.connectionId,
  identity: codevalancheHarnessCommandIdentity(input), commands: [row], observedAt: "2026-10-08T00:00:00.000Z",
  limitations: [], provenance: { kind: "codex-pinned", source: null },
}
async function inspect(value, http = { ok: true, status: 200 }, request = input) {
  const calls = []
  const result = await fetchCodevalancheDesktopHarnessCommands(request, {
    fetchImpl: async (url, init) => {
      calls.push([url.split("?")[0], init.method ?? "GET", init.body])
      return { ...http, json: async () => value }
    },
  })
  assert.deepEqual(calls, [["/api/codevalanche-desktop/harness-commands", "GET", undefined]])
  return result
}
function invalid(answer) {
  assert.equal(answer.status, "unavailable")
  assert.deepEqual(answer.commands, [])
  assert.deepEqual(answer.limitations, ["command-catalog-invalid"])
}

test("catalog keeps its older partial, unsupported and offline forms, including absent HTTP status", async () => {
  for (const body of [catalog, { ...catalog, status: "partial" },
    { ...catalog, status: "partial", limitations: ["fixture"], commands: [
      row, { ...row, name: "ui", delivery: { kind: "ui", target: "copy" }, provenance: "codevalanche-local" },
      { ...row, name: "custom", delivery: { kind: "prompt", sourceId: "a".repeat(64) }, provenance: "codex-custom-prompt" },
      { ...row, name: "disabled", delivery: { kind: "unsupported", reason: "fixture" } },
    ] },
    ...["unsupported", "unavailable"].map(status => ({ ...catalog, status, commands: [], observedAt: null,
      limitations: ["fixture"], provenance: { kind: "none", source: null } })),
  ]) {
    assert.deepEqual(await inspect(body), body)
    assert.deepEqual(await inspect(body, { ok: true }), body)
  }
})

test("catalog projects owned values without changing Windows path comparison or sharing input references", async () => {
  const request = { ...input, workspaceRoot: "E:/Fixture/", harnessVersion: "v" }
  const body = structuredClone({ ...catalog, identity: { ...codevalancheHarnessCommandIdentity(request),
    workspaceRoot: "e:\\fixture", runtimeVersion: "v", runtimeFingerprint: "a".repeat(64) } })
  const copy = structuredClone(body)
  const result = await inspect(body, undefined, request)
  assert.deepEqual(result, copy)
  body.commands[0].name = "replaced"
  body.commands[0].delivery.kind = "changed"
  body.identity.driverId = "changed"
  body.limitations.push("changed")
  body.provenance.kind = "changed"
  assert.deepEqual(result, copy)
})

test("catalog rejects coercible statuses, origins, extra fields and non-200 successes", async () => {
  for (const value of [
    { ...catalog, status: ["ready"] }, { ...catalog, provenance: { kind: "none", source: null } },
    { ...catalog, provenance: { kind: ["codex-pinned"], source: null } },
    { ...catalog, commands: [{ ...row, provenance: ["codex-pinned"] }] },
    { ...catalog, observedAt: "invalid" }, { ...catalog, error: "refused" }, { ...catalog, limitations: [5] },
    { ...catalog, identity: { ...catalog.identity, runtimeFingerprint: "bad" } },
    { ...catalog, identity: { ...catalog.identity, workspaceRoot: 8 } },
    { ...catalog, identity: { ...catalog.identity, driverId: "another" } },
    { ...catalog, connectionId: "other" }, { ...catalog, harnessId: "other" },
    { ...catalog, commands: [row, { ...row, name: "other", extra: true }] },
    { ...catalog, status: "unsupported" }, { ...catalog, status: "unavailable" },
  ]) invalid(await inspect(value))
  for (const status of [201, 202, 204, 206]) invalid(await inspect(catalog, { ok: true, status }))
})

test("duplicate names, malformed delivery and sparse rows never select a winner", async () => {
  for (const commands of [
    [row, row], [row, { ...row, delivery: { kind: "ui", target: "copy" } }],
    [row, { ...row, name: "other", delivery: { kind: "ui", target: "unknown" } }],
    [row, { ...row, name: "other", delivery: { kind: "prompt", sourceId: "short" } }],
    [row, { ...row, name: "other", delivery: { kind: "native", target: "copy" } }],
    [row, { ...row, name: "other", delivery: null }], [row, null], Array(2),
  ]) invalid(await inspect({ ...catalog, commands }))
  invalid(await inspect({ ...catalog, limitations: Array(1) }))
})

test("catalog rejects accessors without running them", async () => {
  let touched = false
  const get = () => { touched = true; return "ready" }
  invalid(await inspect(Object.defineProperty({ ...catalog }, "status", { get })))
  invalid(await inspect({ ...catalog, identity: Object.defineProperty({ ...catalog.identity }, "workspaceRoot", { get }) }))
  invalid(await inspect({ ...catalog, commands: [Object.defineProperty({ ...row }, "description", { get })] }))
  invalid(await inspect({ ...catalog, commands: [{ ...row, delivery: Object.defineProperty({}, "kind", { get, enumerable: true }) }] }))
  assert.equal(touched, false)
})

test("catalog keeps the native row and Unicode name limits", async () => {
  const commands = Array.from({ length: 1000 }, (_, i) => ({ ...row, name: "item" + i }))
  const full = { ...catalog, commands }
  assert.deepEqual(await inspect(full), full)
  invalid(await inspect({ ...catalog, commands: [...commands, row] }))
  const exact = { ...catalog, commands: [{ ...row, name: "🧪".repeat(128) }] }
  assert.deepEqual(await inspect(exact), exact)
  for (const name of ["🧪".repeat(129), "a\u0085b", "", "/bad", "bad\\name", "a\tb", "a b", "a\u0001b"]) {
    invalid(await inspect({ ...catalog, commands: [{ ...row, name }] }))
  }
})

test("the existing GET transport refusals stay distinct", async () => {
  for (const status of [400, 401, 403, 503]) {
    const result = await inspect(catalog, { ok: false, status })
    assert.deepEqual(result.commands, [])
    assert.deepEqual(result.limitations, [status === 503 ? "native-command-discovery-unavailable" : "command-catalog-refused"])
  }
})

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
test("catalog generation follows the native envelope, limits, GET and serializable identity", () => {
  const root = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
  const expected = read("lib/generated/contracts/workspace-routes/harness-catalog.ts")
  assert.equal(renderHarnessCatalog(read), expected)
  function change(file, before, after) {
    const source = read(root + file)
    assert.equal(source.split(before).length, 2, before)
    return () => renderHarnessCatalog(path => path === root + file ? source.replace(before, after) : read(path))
  }
  for (const [file, before, after] of [
    ["bindings.rs", 'path: "/api/codevalanche-desktop/harness-commands"', '/* path: "/api/codevalanche-desktop/harness-commands", methods: &[("GET", "workspace.read"), */ path: "/other"'],
    ["bindings.rs", 'path: "/api/codevalanche-desktop/harness-commands"', 'path: "/other"'],
    ["metadata/dispatcher.rs", '"/api/codevalanche-desktop/harness-commands" =>', '"/other" =>'],
    ["metadata/commands.rs", '"workspaceRoot":input.workspace_root,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":lease.runtime_version()', '"workspaceRoot":input.connection_id,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":lease.runtime_version()'],
    ["metadata/commands.rs", '"runtimeFingerprint":lease.runtime_fingerprint()', '"fingerprint":lease.runtime_fingerprint()'],
    ["metadata/commands.rs", '"commands":commands,"observedAt":now', '"rows":commands,"observedAt":now'],
    ["metadata/commands.rs", '"commands":[],"observedAt":null', '"commands":null,"observedAt":null'],
    ["metadata/commands.rs", 'c.is_whitespace()', "false"],
    ["metadata/commands.rs", '!seen.insert(name.to_owned())', "false"],
    ["metadata/commands.rs", '"delivery":{"kind":"native"},"provenance":"claude-native"', '"action":{"kind":"native"},"provenance":"claude-native"'],
  ]) assert.throws(change(file, before, after))
  assert.notEqual(change("metadata/commands.rs", "if rows.len() > 1000", "if rows.len() > 999")(), expected)
  assert.notEqual(change("metadata/commands.rs", "name.chars().count() > 128", "name.chars().count() > 127")(), expected)
})
