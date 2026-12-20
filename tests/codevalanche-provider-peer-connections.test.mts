import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
  buildCodevalancheProviderPeerConnectionList,
  type CodevalancheProviderPeerConnectionInput,
} from "../lib/desktop/codevalancheProviderPeerConnections.ts"
import { createCodevalancheDesktopCodexAccountProfile } from "../lib/desktop/codevalancheDesktopCodexAccountProfiles.ts"
import { createCodevalancheDesktopClaudeAccountProfile } from "../lib/desktop/codevalancheDesktopClaudeAccountProfiles.ts"

function peer(
  id: string,
  method: "subscription" | "api_key",
  state: "connected" | "not_connected" | "pending" = "connected",
): CodevalancheProviderPeerConnectionInput {
  return {
    providerFamilyId: "openai",
    driverId: method === "subscription" ? "codex" : "openai",
    profileId: id,
    connectionId: state === "pending" ? null : `conn_${id}`,
    alias: id,
    method,
    state,
    identity: method === "subscription" ? `${id}@example.com` : null,
    organization: null,
    project: null,
    planTier: method === "subscription" ? "pro" : null,
    usageWindows: [],
    runtime: null,
    capabilities: {
      canRefresh: method === "subscription",
      canReconnect: method === "subscription",
      canDisconnect: method === "subscription",
      canRemove: method === "api_key",
      canRename: true,
      canValidate: method === "api_key",
    },
  }
}

test("the product contract is ten total mixed connections per provider family", () => {
  assert.equal(CODEVALANCHE_PROVIDER_CONNECTION_LIMIT, 10)
  const input = [
    peer("default", "subscription"),
    peer("pending", "subscription", "pending"),
    ...Array.from({ length: 8 }, (_, index) => peer(`key-${index}`, "api_key")),
  ]
  const result = buildCodevalancheProviderPeerConnectionList(input)
  assert.equal(result.connectionCount, 10)
  assert.equal(result.atLimit, true)
  assert.equal(result.canAdd, false)
  assert.deepEqual(result.connections.map((row) => row.method), [
    "subscription", "subscription",
    "api_key", "api_key", "api_key", "api_key", "api_key", "api_key", "api_key", "api_key",
  ])
})

test("method and connection state stay separate in one stable peer list", () => {
  const result = buildCodevalancheProviderPeerConnectionList([
    peer("subscription-a", "subscription", "not_connected"),
    peer("key-a", "api_key", "connected"),
  ])
  assert.deepEqual(result.connections.map(({ profileId, method, state }) => ({ profileId, method, state })), [
    { profileId: "subscription-a", method: "subscription", state: "not_connected" },
    { profileId: "key-a", method: "api_key", state: "connected" },
  ])
})

test("pending rows consume quota but cannot be selected", () => {
  const result = buildCodevalancheProviderPeerConnectionList([peer("pending", "subscription", "pending")])
  assert.equal(result.connectionCount, 1)
  assert.equal(result.connections[0]?.selectable, false)
  assert.equal(result.connections[0]?.connectionId, null)
})

test("an API key peer never borrows subscription identity, plan or usage", () => {
  const subscription = peer("subscription", "subscription")
  const apiKey = peer("key", "api_key")
  const result = buildCodevalancheProviderPeerConnectionList([subscription, apiKey])
  const keyRow = result.connections[1]
  assert.equal(keyRow?.identity, null)
  assert.equal(keyRow?.planTier, null)
  assert.deepEqual(keyRow?.usageWindows, [])
})

test("duplicate canonical connection ids fail closed instead of selecting the wrong peer", () => {
  const first = peer("one", "subscription")
  const second = { ...peer("two", "api_key"), connectionId: first.connectionId }
  assert.throws(
    () => buildCodevalancheProviderPeerConnectionList([first, second]),
    /duplicate_provider_connection_id/,
  )
})

test("legacy excess is preserved in the count but only ten rows can become selectable", () => {
  const result = buildCodevalancheProviderPeerConnectionList(
    Array.from({ length: 12 }, (_, index) => peer(`legacy-${index}`, "subscription")),
  )
  assert.equal(result.connectionCount, 12)
  assert.equal(result.excessCount, 2)
  assert.equal(result.connections.length, 12)
  assert.equal(result.connections.filter((row) => row.selectable).length, 10)
  assert.deepEqual(result.connections.slice(10).map((row) => row.preservedExcess), [true, true])
})

test("safe rows expose no field that could carry a raw secret", () => {
  const keys = Object.keys(buildCodevalancheProviderPeerConnectionList([peer("key", "api_key")]).connections[0]!).sort()
  assert.equal(keys.some((key) => /secret|token|apiKey|credential/i.test(key)), false)
})

test("managed profile creation counts reserved default and API-key peers at the domain boundary", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codevalanche-peer-capacity-")))
  t.after(() => rm(root, { recursive: true, force: true }))

  for (const [provider, create] of [
    ["codex", createCodevalancheDesktopCodexAccountProfile],
    ["claude", createCodevalancheDesktopClaudeAccountProfile],
  ] as const) {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, provider) }
    for (let index = 0; index < 8; index += 1) {
      assert.ok(create(env), `${provider} profile ${index + 1}`)
    }
    assert.ok(create(env, { reservedConnections: 1 }), `${provider} ninth profile fills ten total slots`)
    assert.equal(
      create(env, { reservedConnections: 1 }),
      null,
      `${provider} refuses an eleventh total peer`,
    )
  }
})
