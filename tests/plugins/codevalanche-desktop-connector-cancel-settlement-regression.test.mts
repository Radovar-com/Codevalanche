import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import test, { mock } from "node:test"
import { stageCodevalancheTestSecretCustody } from "../_helpers/codevalancheTestSecretCustody.mts"
import {
  buildCodevalancheConnectorLoopbackCopy,
  type CodevalancheConnectorLoopbackCallback,
  type CodevalancheConnectorLoopbackOutcome,
} from "../../lib/desktop/codevalancheDesktopConnectorLoopback.ts"

// Only the browser callback/listener and outbound HTTP are controlled.
// Service, OAuth parsing, locks, token-store writes and plugin registry are real.
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
type Callback = (callback: CodevalancheConnectorLoopbackCallback) => Promise<"connected" | "denied" | "failed">
const listeners: { callback: Callback; close: () => void }[] = []
mock.module(new URL("../../lib/desktop/codevalancheDesktopConnectorLoopback.ts", import.meta.url).href, {
  exports: {
    buildCodevalancheConnectorLoopbackCopy,
    startCodevalancheConnectorLoopback: async (input: { handleCallback: Callback }) => {
      const outcome = deferred<CodevalancheConnectorLoopbackOutcome>()
      const close = () => outcome.resolve({ kind: "closed" })
      listeners.push({ callback: input.handleCallback, close })
      return { redirectUri: "http://127.0.0.1:49001/callback", port: 49001, outcome: outcome.promise, close }
    },
  },
})
const service = await import("../../lib/desktop/codevalancheDesktopConnectorService.ts")
const { readCodevalancheConnectorStore } = await import("../../lib/desktop/codevalancheDesktopConnectorStore.ts")
const { readCodevalancheDesktopPluginRegistry } = await import("../../lib/desktop/codevalancheDesktopPluginRegistry.ts")

async function harness(t: test.TestContext) {
  const scratch = path.join(os.tmpdir(), "fix7-z22")
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(path.join(scratch, "connector-cancel-"))
  // All credentials here are deliberately fabricated, under this zone only.
  t.after(() => rm(root, { recursive: true, force: true }))
  const gate = deferred<void>()
  const tokenStarted = deferred<void>()
  const issuer = "https://issuer.example.test"
  const resourceUrl = "https://mcp.example.test/mcp"
  const env = { ...await stageCodevalancheTestSecretCustody(root), CODEVALANCHE_DESKTOP_USER_DATA_DIR: root,
    CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(root, "settings.json") }
  const deps = {
    env, definitions: [{ id: "hunt-z22", name: "Hunt Z22 Connector", resourceUrl,
      iconId: "generic", sourceLabel: "fake service" }],
    log: () => {},
    fetch: async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === resourceUrl) return new Response(null, { status: 401 })
      if (url.includes("oauth-protected-resource")) return Response.json({
        resource: resourceUrl, authorization_servers: [issuer], scopes_supported: ["read"],
      })
      if (url.includes("oauth-authorization-server")) return Response.json({
        issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        registration_endpoint: issuer + "/register", code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"], response_types_supported: ["code"],
      })
      if (url === issuer + "/register") return Response.json({ client_id: "fake-client", token_endpoint_auth_method: "none" })
      if (url === issuer + "/token") {
        tokenStarted.resolve()
        // Honor cancellation if a future repair passes the correct signal.
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal
          if (signal?.aborted) { reject(new Error("aborted")); return }
          const abort = () => reject(new Error("aborted"))
          signal?.addEventListener("abort", abort, { once: true })
          gate.promise.then(() => { signal?.removeEventListener("abort", abort); resolve() })
        })
        return Response.json({ access_token: "fake-hunt-access", refresh_token: "fake-hunt-refresh", token_type: "Bearer", expires_in: 3600 })
      }
      throw new Error("unexpected fake endpoint")
    },
  }
  const index = listeners.length
  const begun = await service.beginCodevalancheConnectorConnect({ connectorId: "hunt-z22" }, deps)
  assert.equal(begun.ok, true, "the normal sign-in must begin successfully")
  if (!begun.ok) throw new Error(begun.error)
  const listener = listeners[index]!
  t.after(listener.close)
  t.after(() => gate.resolve())
  return { root, env, deps, begun, listener, gate, tokenStarted,
    startCallback: () => listener.callback({ kind: "code", code: "fake-authorization-code", iss: issuer }) }
}

// 60 s: on a hosted Windows runner the first atomic writes in a fresh profile can be slow.
test("control: a normal callback stores a token and registers the connector", { timeout: 60_000 }, async (t) => {
  const h = await harness(t)
  const completion = h.startCallback()
  await h.tokenStarted.promise
  h.gate.resolve()
  assert.equal(await completion, "connected")
  const store = await readCodevalancheConnectorStore({ env: h.env })
  assert.ok(store.ok && store.records["hunt-z22"]?.state === "connected")
  const registry = await readCodevalancheDesktopPluginRegistry(h.env)
  assert.ok(registry.document.entries.some((entry) => entry.catalogId === "hunt-z22"))
})

for (const action of ["cancel", "disconnect"] as const) {
  test(`H-Z22-01: ${action} while the token exchange is pending prevents late sign-in persistence`, { timeout: 60_000 }, async (t) => {
    const h = await harness(t)
    const completion = h.startCallback()
    await h.tokenStarted.promise
    if (action === "cancel") {
      assert.equal(service.cancelCodevalancheConnectorConnect({ pendingId: h.begun.pendingId }), true)
    } else {
      const disconnected = await service.disconnectCodevalancheConnector({ connectorId: "hunt-z22" }, h.deps)
      assert.equal(disconnected.ok, true)
    }
    await Promise.resolve()
    const status = await service.waitForCodevalancheConnectorConnect({ pendingId: h.begun.pendingId, maxWaitMs: 0 }, h.deps)
    assert.equal(status.state, "failed", "control: the pending sign-in is reported cancelled")
    h.gate.resolve()
    await completion
    const store = await readCodevalancheConnectorStore({ env: h.env })
    assert.ok(store.ok, "control: the isolated store is readable")
    if (!store.ok) return
    assert.equal(store.records["hunt-z22"], undefined, "cancel/disconnect must retire the pending exchange's authority to recreate a connected token record")
    const registry = await readCodevalancheDesktopPluginRegistry(h.env)
    assert.equal(registry.document.entries.some((entry) => entry.catalogId === "hunt-z22"), false,
      "a cancelled callback must not recreate the plugin registry entry")
  })
}

test("H-Z22-01: cancellation between token-store settlement and registry publication rolls back the attempt", { timeout: 60_000 }, async (t) => {
  const h = await harness(t)
  let cancelled = false
  h.deps.log = (...args: unknown[]) => {
    const event = args[0] as { step?: string; outcome?: string }
    if (event.step === "store" && event.outcome === "ok" && !cancelled) {
      cancelled = true
      assert.equal(service.cancelCodevalancheConnectorConnect({ pendingId: h.begun.pendingId }), true)
    }
  }
  const completion = h.startCallback()
  await h.tokenStarted.promise
  h.gate.resolve()
  await completion
  assert.equal(cancelled, true, "the real store completion boundary was reached")
  const store = await readCodevalancheConnectorStore({ env: h.env })
  assert.ok(store.ok)
  if (store.ok) assert.equal(store.records["hunt-z22"], undefined)
  const registry = await readCodevalancheDesktopPluginRegistry(h.env)
  assert.equal(registry.document.entries.some((entry) => entry.catalogId === "hunt-z22"), false)
})
