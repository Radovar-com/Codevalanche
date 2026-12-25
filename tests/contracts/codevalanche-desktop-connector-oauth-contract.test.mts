/**
 * The connector contract, end to end, against the in-repo authorization server
 * and protected MCP resource (`tests/fixtures/codevalancheConnectorTestAuthServer.mts`):
 *
 *   Connect -> discovery (RFC 9728 / 8414) -> dynamic registration (RFC 7591)
 *   -> PKCE S256 + state + resource (RFC 8707) -> the browser step (an HTTP
 *   client follows the sign-in page's redirect to the 127.0.0.1 listener)
 *   -> token exchange -> private store -> registry row -> Disconnect (RFC 7009).
 *
 * Every test runs in its own temporary profile; nothing reads the owner's.
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  beginCodevalancheConnectorConnect,
  cancelCodevalancheConnectorConnect,
  disconnectCodevalancheConnector,
  readCodevalancheConnectorStatuses,
  waitForCodevalancheConnectorConnect,
  type CodevalancheConnectorDefinition,
  type CodevalancheConnectorLogEvent,
  type CodevalancheConnectorServiceDeps,
} from "../../lib/desktop/codevalancheDesktopConnectorService.ts"
import {
  CODEVALANCHE_CONNECTOR_STORE_DIRECTORY_NAME,
  readCodevalancheConnectorStore,
  resolveCodevalancheConnectorStorePath,
} from "../../lib/desktop/codevalancheDesktopConnectorStore.ts"
import { readCodevalancheDesktopPluginRegistry } from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { startCodevalancheConnectorLoopback, buildCodevalancheConnectorLoopbackCopy } from "../../lib/desktop/codevalancheDesktopConnectorLoopback.ts"
import {
  completeConnectorBrowserStep,
  startConnectorTestAuthServer,
  type ConnectorTestAuthServer,
  type ConnectorTestAuthServerOptions,
} from "../fixtures/codevalancheConnectorTestAuthServer.mts"
import { stageCodevalancheTestSecretCustody } from "../_helpers/codevalancheTestSecretCustody.mts"

// The connector service reaches the in-repo authorization server on 127.0.0.1
// through the egress door's loopback identity lane, which exists only under
// NODE_ENV development/test (the packaged app runs production and refuses it).
Object.assign(process.env, { NODE_ENV: process.env.NODE_ENV || "test" })


import { resolveCodevalancheDesktopConnectorDirectoryState } from "../../lib/desktop/codevalancheDesktopConnectorCatalog.ts"
import { listCodevalancheConnectorDefinitions } from "../../lib/desktop/codevalancheDesktopConnectorService.ts"

const ROOT = path.join(import.meta.dirname, "../..")

async function withProfile(
  serverOptions: ConnectorTestAuthServerOptions,
  run: (input: {
    root: string
    server: ConnectorTestAuthServer
    deps: CodevalancheConnectorServiceDeps
    logs: CodevalancheConnectorLogEvent[]
    definition: CodevalancheConnectorDefinition
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-connector-contract-"))
  const server = await startConnectorTestAuthServer(serverOptions)
  const logs: CodevalancheConnectorLogEvent[] = []
  const definition: CodevalancheConnectorDefinition = {
    id: "testsvc",
    name: "Test Service",
    resourceUrl: server.resourceUrl,
    iconId: "generic",
    sourceLabel: "127.0.0.1",
  }
  const deps: CodevalancheConnectorServiceDeps = {
    env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, ...await stageCodevalancheTestSecretCustody(root) },
    definitions: [definition],
    log: (event) => logs.push(event),
  }
  try {
    await run({ root, server, deps, logs, definition })
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) // connectors.log is appended fire-and-forget
  }
}

async function connect(deps: CodevalancheConnectorServiceDeps) {
  const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
  assert.equal(begun.ok, true, `connect did not start: ${JSON.stringify(begun)}`)
  if (!begun.ok) throw new Error("unreachable")
  const browser = await completeConnectorBrowserStep(begun.authorizationUrl)
  const result = await waitForCodevalancheConnectorConnect({ pendingId: begun.pendingId, maxWaitMs: 5_000 }, deps)
  return { begun, browser, result }
}

function canConnect(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })
}

test("the whole contract: discovery, registration, PKCE, loopback, token exchange, private store, registry row", async () => {
  await withProfile({ idTokenEmail: "person@example.test" }, async ({ root, server, deps, logs }) => {
    const { begun, browser, result } = await connect(deps)
    if (!begun.ok) return

    // The sign-in URL: the service's own page, with everything the spec asks for.
    const url = new URL(begun.authorizationUrl)
    assert.equal(`${url.origin}${url.pathname}`, `${server.origin}/oauth/authorize`)
    assert.equal(url.searchParams.get("response_type"), "code")
    assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    assert.match(url.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/u)
    assert.match(url.searchParams.get("state") ?? "", /^[A-Za-z0-9_-]{43}$/u, "state is 256 random bits")
    assert.equal(url.searchParams.get("resource"), server.resourceUrl, "RFC 8707 resource on the authorization request")
    assert.equal(url.searchParams.get("scope"), "projects:read offline")
    const redirectUri = url.searchParams.get("redirect_uri") ?? ""
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/u, "loopback redirect on 127.0.0.1 with a port")
    assert.notEqual(new URL(redirectUri).port, "0")

    // Discovery started from the 401 challenge; one native registration with exactly that redirect.
    assert.equal(server.counters.challenges, 1)
    assert.equal(server.counters.registrations, 1)
    assert.equal(server.registrationBodies[0]!.application_type, "native")
    assert.deepEqual(server.registrationBodies[0]!.redirect_uris, [redirectUri])
    assert.equal(server.registrationBodies[0]!.token_endpoint_auth_method, "none")

    // The browser tab says so, and the page learns it.
    assert.equal(browser.callbackStatus, 200)
    assert.match(browser.callbackPage, /Connected to Test Service/u)
    assert.deepEqual(result, { state: "connected", connectorId: "testsvc", accountLabel: "person@example.test" })

    // Token request carried the verifier, the exact redirect and the resource.
    const form = server.lastTokenForm!
    assert.equal(form.get("grant_type"), "authorization_code")
    assert.equal(form.get("redirect_uri"), redirectUri)
    assert.equal(form.get("resource"), server.resourceUrl)
    assert.match(form.get("code_verifier") ?? "", /^[A-Za-z0-9_-]{43}$/u)
    assert.equal(server.counters.codeGrants, 1)

    // Tokens: in <profile>/harness-private only.
    const storePath = resolveCodevalancheConnectorStorePath(deps.env)!
    assert.equal(storePath, path.join(root, "harness-private", "connector-tokens.json"))
    const read = await readCodevalancheConnectorStore({ env: deps.env })
    assert.equal(read.ok, true)
    const record = read.ok ? read.records.testsvc! : null
    assert.ok(record?.accessToken && server.isAccessTokenValid(record.accessToken), "the stored token is the one the service issued")
    assert.ok(record?.refreshToken)
    assert.equal(record?.state, "connected")
    assert.equal(record?.entryId, "mcp:catalog:test-service")
    assert.equal(record?.resourceUrl, server.resourceUrl)
    const storeText = await readFile(storePath, "utf8")
    assert.doesNotMatch(storeText, new RegExp(form.get("code_verifier")!, "u"), "the PKCE verifier is never written")
    assert.doesNotMatch(storeText, new RegExp(url.searchParams.get("state")!, "u"), "the state is never written")

    // The registry row: no header, no token. Since b1aed7f1d the public row
    // holds a placeholder URL and the real one is in private custody
    // (harness-private/plugin-secrets.json), restored by the registry reader.
    const registryText = await readFile(path.join(root, "plugins-registry.json"), "utf8")
    const registry = JSON.parse(registryText) as { entries: Array<{ id: string; mcp: { url?: string; headers?: Record<string, string> } | null; enabled: boolean }> }
    const row = registry.entries.find((entry) => entry.id === "mcp:catalog:test-service")!
    assert.deepEqual(row.mcp, { type: "http", url: "https://private-mcp.invalid/", headers: {} })
    assert.equal(row.enabled, true)
    const loaded = (await readCodevalancheDesktopPluginRegistry(deps.env)).document.entries.find((entry) => entry.id === "mcp:catalog:test-service")!
    assert.deepEqual(loaded.mcp, { type: "http", url: server.resourceUrl, headers: {} })
    const pluginSecretsText = await readFile(path.join(root, "harness-private", "plugin-secrets.json"), "utf8").catch(() => "")
    for (const secret of [record!.accessToken!, record!.refreshToken!]) {
      assert.doesNotMatch(registryText, new RegExp(secret, "u"), "a token reached plugins-registry.json")
      assert.doesNotMatch(pluginSecretsText, new RegExp(secret, "u"), "a connector token was put in the plugin secrets file")
    }

    // Logs: connector id, step, outcome, status class. Nothing else.
    const logText = JSON.stringify(logs)
    for (const secret of [record!.accessToken!, record!.refreshToken!, form.get("code_verifier")!, url.searchParams.get("state")!, form.get("code")!]) {
      assert.doesNotMatch(logText, new RegExp(secret, "u"))
    }
    for (const event of logs) {
      assert.deepEqual(Object.keys(event).filter((key) => !["connector", "step", "outcome", "status"].includes(key)), [])
      if (event.status) assert.match(event.status, /^(?:[2-5]xx|network)$/u)
    }
    assert.deepEqual(logs.map((event) => `${event.step}:${event.outcome}`), [
      "discovery:ok", "registration:ok", "authorize:ok", "callback:ok", "token:ok", "store:ok", "registry:ok",
    ])

    // Status for the page.
    const statuses = await readCodevalancheConnectorStatuses(deps)
    assert.equal(statuses.storeAvailable, true)
    assert.deepEqual(statuses.connectors.map((status) => [status.connectorId, status.state, status.accountLabel]), [
      ["testsvc", "connected", "person@example.test"],
    ])
    assert.deepEqual(statuses.pendingConnectorIds, [])

    // Single use: the listener is gone and the same callback cannot be replayed.
    assert.equal(await canConnect(Number(new URL(redirectUri).port), "127.0.0.1"), false, "the loopback listener is still open")
    await assert.rejects(fetch(browser.location), "a replayed callback reached a listener")
  })
})

test("the default log file holds connector id, step, outcome and status class only", async () => {
  await withProfile({}, async ({ root, deps }) => {
    const { log: _drop, ...withoutSink } = deps
    const { begun } = await connect(withoutSink)
    assert.equal(begun.ok, true)
    const read = await readCodevalancheConnectorStore({ env: deps.env })
    const record = read.ok ? read.records.testsvc! : null
    // appendRotatingLogLine is fire-and-forget; give it a moment.
    let text = ""
    for (let attempt = 0; attempt < 50 && !text.includes("\"registry\""); attempt += 1) {
      text = await readFile(path.join(root, "logs", "connectors.log"), "utf8").catch(() => "")
      if (!text.includes("\"registry\"")) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const lines = text.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.ok(lines.length >= 5)
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).filter((key) => !["time", "connector", "step", "outcome", "status"].includes(key)), [])
    }
    assert.doesNotMatch(text, new RegExp(`${record!.accessToken}|${record!.refreshToken}`, "u"))
  })
})

test("the loopback listener: 127.0.0.1 only, wrong state refused without ending the wait, closed after the one valid callback", async () => {
  const expectedState = "s".repeat(43)
  let handled = 0
  const handle = await startCodevalancheConnectorLoopback({
    expectedState,
    timeoutMs: 30_000,
    copy: buildCodevalancheConnectorLoopbackCopy("Test Service"),
    handleCallback: async () => {
      handled += 1
      return "connected"
    },
  })
  try {
    assert.match(handle.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/u)
    // Not on IPv6 loopback, not on any other interface of this machine.
    assert.equal(await canConnect(handle.port, "::1"), false, "the listener answers on ::1")
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family !== "IPv4" || address.internal) continue
        assert.equal(await canConnect(handle.port, address.address), false, `the listener answers on ${address.address}`)
      }
    }
    const base = `http://127.0.0.1:${handle.port}`
    for (const target of ["//", "///", "//:80", "//x@"]) {
      const statusLine = await new Promise<string>((resolve) => {
        const socket = net.connect(handle.port, "127.0.0.1")
        let received = ""
        const finish = () => { clearTimeout(timer); socket.destroy(); resolve(received.split("\r\n")[0]) }
        const timer = setTimeout(finish, 1000)
        socket.once("connect", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`))
        socket.on("data", (chunk) => { received += String(chunk) })
        socket.once("end", finish)
        socket.once("error", finish)
      })
      assert.match(statusLine, /^HTTP\/1\.1 400 /u, `unparseable OAuth target ${target} must answer400 without ending sign-in`)
      assert.equal(handled, 0)
    }
    const wrong = await fetch(`${base}/callback?code=abc&state=${"x".repeat(43)}`)
    assert.equal(wrong.status, 400)
    assert.match(await wrong.text(), /This sign-in link has expired/u)
    const noState = await fetch(`${base}/callback?code=abc`)
    assert.equal(noState.status, 400)
    const otherPath = await fetch(`${base}/other?code=abc&state=${expectedState}`)
    assert.equal(otherPath.status, 404)
    // Another host name that resolves here is not the browser's redirect.
    const rebound = await new Promise<number>((resolve, reject) => {
      const socket = net.connect({ port: handle.port, host: "127.0.0.1" }, () => {
        socket.write(`GET /callback?code=abc&state=${expectedState} HTTP/1.1\r\nHost: attacker.example:${handle.port}\r\nConnection: close\r\n\r\n`)
      })
      let data = ""
      socket.on("data", (chunk) => { data += chunk.toString() })
      socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d+)/u.exec(data)?.[1] ?? 0)))
      socket.on("error", reject)
    })
    assert.equal(rebound, 400)
    assert.equal(handled, 0, "a refused request reached the sign-in")

    const right = await fetch(`${base}/callback?code=abc&state=${expectedState}&iss=x`)
    assert.equal(right.status, 200)
    assert.equal(right.headers.get("referrer-policy"), "no-referrer")
    assert.equal(right.headers.get("cache-control"), "no-store")
    assert.match(right.headers.get("content-security-policy") ?? "", /default-src 'none'/u)
    const outcome = await handle.outcome
    assert.deepEqual(outcome, { kind: "completed", page: "connected" })
    assert.equal(handled, 1)
    assert.equal(await canConnect(handle.port, "127.0.0.1"), false, "still listening after the valid callback")
  } finally {
    handle.close()
  }
})

test("an idle sign-in times out: the listener closes and the page is told", async () => {
  await withProfile({}, async ({ deps, server }) => {
    const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, { ...deps, connectTimeoutMs: 80 })
    assert.equal(begun.ok, true)
    if (!begun.ok) return
    const result = await waitForCodevalancheConnectorConnect({ pendingId: begun.pendingId, maxWaitMs: 3_000 }, deps)
    assert.deepEqual(result, { state: "failed", connectorId: "testsvc", error: "timeout" })
    const port = Number(new URL(new URL(begun.authorizationUrl).searchParams.get("redirect_uri")!).port)
    assert.equal(await canConnect(port, "127.0.0.1"), false)
    // The browser arriving late finds nobody, and nothing is stored.
    await assert.rejects(completeConnectorBrowserStep(begun.authorizationUrl))
    const read = await readCodevalancheConnectorStore({ env: deps.env })
    assert.deepEqual(read, { ok: true, records: {} })
    assert.equal(server.counters.codeGrants, 0)
  })
})

test("cancel closes the listener; a second Connect replaces the first sign-in", async () => {
  await withProfile({}, async ({ deps }) => {
    const first = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
    const second = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
    assert.ok(first.ok && second.ok)
    if (!first.ok || !second.ok) return
    assert.deepEqual(
      await waitForCodevalancheConnectorConnect({ pendingId: first.pendingId, maxWaitMs: 2_000 }, deps),
      { state: "failed", connectorId: "testsvc", error: "cancelled" },
    )
    await assert.rejects(completeConnectorBrowserStep(first.authorizationUrl), "the replaced sign-in still accepted its callback")
    assert.equal(cancelCodevalancheConnectorConnect({ pendingId: second.pendingId }), true)
    assert.deepEqual(
      await waitForCodevalancheConnectorConnect({ pendingId: second.pendingId, maxWaitMs: 2_000 }, deps),
      { state: "failed", connectorId: "testsvc", error: "cancelled" },
    )
    assert.deepEqual(await waitForCodevalancheConnectorConnect({ pendingId: "nope", maxWaitMs: 10 }, deps), { state: "unknown" })
  })
})

test("a person who says no at the service: the tab says cancelled, nothing is stored or registered", async () => {
  await withProfile({ decision: "deny" }, async ({ root, deps }) => {
    const { browser, result } = await connect(deps)
    assert.equal(browser.callbackStatus, 400)
    assert.match(browser.callbackPage, /Sign-in cancelled/u)
    assert.deepEqual(result, { state: "failed", connectorId: "testsvc", error: "denied" })
    assert.deepEqual(await readCodevalancheConnectorStore({ env: deps.env }), { ok: true, records: {} })
    await assert.rejects(readFile(path.join(root, "plugins-registry.json")))
  })
})

test("a callback whose issuer is not the one the sign-in started with is refused (RFC 9207)", async () => {
  await withProfile({}, async ({ deps, server }) => {
    const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
    assert.ok(begun.ok)
    if (!begun.ok) return
    const authorize = await fetch(begun.authorizationUrl, { redirect: "manual" })
    const location = new URL(authorize.headers.get("location")!)
    location.searchParams.set("iss", "https://evil.example/oauth")
    const callback = await fetch(location)
    assert.equal(callback.status, 400)
    assert.deepEqual(
      await waitForCodevalancheConnectorConnect({ pendingId: begun.pendingId, maxWaitMs: 2_000 }, deps),
      { state: "failed", connectorId: "testsvc", error: "issuer_mismatch" },
    )
    assert.equal(server.counters.codeGrants, 0, "the code was exchanged anyway")
  })
})

test("a confidential registration (client_secret_basic, like Figma and Vercel) signs in with the issued secret", async () => {
  await withProfile({ tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"] }, async ({ deps, server }) => {
    const { result } = await connect(deps)
    assert.equal(result.state, "connected")
    assert.equal(server.registrationBodies[0]!.token_endpoint_auth_method, "client_secret_basic")
    assert.equal(server.lastTokenForm!.get("client_secret"), null, "the secret went in the Basic header, not the body")
    const read = await readCodevalancheConnectorStore({ env: deps.env })
    assert.ok(read.ok && read.records.testsvc!.clientSecret, "the per-installation secret is kept, privately, for refresh and revoke")
  })
})

test("discovery refuses what the contract cannot do: no registration, no S256, a metadata document for another resource", async () => {
  for (const [options, expected] of [
    [{ offerRegistration: false }, "not_supported"],
    [{ offerS256: false }, "not_supported"],
    [{ prmResourceOverride: "http://127.0.0.1:9/elsewhere" }, "discovery_failed"],
  ] as const) {
    await withProfile(options, async ({ deps, server }) => {
      const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
      assert.deepEqual(begun, { ok: false, error: expected }, JSON.stringify(options))
      assert.equal(server.counters.registrations, 0)
    })
  }
})

test("Disconnect revokes at the service, then deletes the tokens and the registry row", async () => {
  await withProfile({}, async ({ root, deps, server }) => {
    await connect(deps)
    const read = await readCodevalancheConnectorStore({ env: deps.env })
    const record = read.ok ? read.records.testsvc! : null
    assert.ok(record?.accessToken && server.isAccessTokenValid(record.accessToken))
    const result = await disconnectCodevalancheConnector({ connectorId: "testsvc" }, deps)
    assert.deepEqual(result, { ok: true, revoked: "yes" })
    assert.equal(server.counters.revocations, 2, "refresh token and access token are both revoked")
    assert.equal(server.isAccessTokenValid(record!.accessToken!), false, "the token still works at the service")
    await assert.rejects(stat(path.join(root, CODEVALANCHE_CONNECTOR_STORE_DIRECTORY_NAME, "connector-tokens.json")), "the token file is still there")
    const registry = JSON.parse(await readFile(path.join(root, "plugins-registry.json"), "utf8")) as { entries: Array<{ id: string }> }
    assert.equal(registry.entries.some((entry) => entry.id === "mcp:catalog:test-service"), false)
    assert.deepEqual((await readCodevalancheConnectorStatuses(deps)).connectors, [])
  })
})

test("Disconnect without a revocation endpoint still deletes, and says the service was not told", async () => {
  await withProfile({ offerRevocation: false }, async ({ deps, server }) => {
    await connect(deps)
    assert.deepEqual(await disconnectCodevalancheConnector({ connectorId: "testsvc" }, deps), { ok: true, revoked: "not_offered" })
    assert.equal(server.counters.revocations, 0)
    assert.deepEqual(await readCodevalancheConnectorStore({ env: deps.env }), { ok: true, records: {} })
  })
})

test("no profile, no sign-in: without CODEVALANCHE_DESKTOP_USER_DATA_DIR nothing falls back to a default folder", async () => {
  assert.equal(resolveCodevalancheConnectorStorePath({}), null)
  assert.equal(resolveCodevalancheConnectorStorePath({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: "relative/dir" }), null)
  const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, {
    env: {},
    definitions: [{ id: "testsvc", name: "Test", resourceUrl: "http://127.0.0.1:9/mcp", iconId: "generic", sourceLabel: "" }],
    log: () => undefined,
  })
  assert.deepEqual(begun, { ok: false, error: "store_unavailable" })
})

/**
 * The public metadata the five hosted services published on 2026-09-23
 * (unauthenticated GETs; trimmed to the fields discovery reads). Replayed
 * through the real discovery code so the verdicts in
 * `codevalancheDesktopConnectorCatalog.ts` are tied to what the services say.
 */
const RECORDED_20260923: Record<string, { status: number; json?: unknown; challenge?: string }> = {
  "POST https://mcp.lovable.dev": { status: 405 },
  "GET https://mcp.lovable.dev/.well-known/oauth-protected-resource": { status: 200, json: { resource: "https://mcp.lovable.dev", authorization_servers: ["https://lovable.dev/oauth"], bearer_methods_supported: ["header"], scopes_supported: ["offline", "projects:read", "projects:write", "workspaces:read", "workspaces:write"] } },
  "GET https://lovable.dev/.well-known/oauth-authorization-server/oauth": { status: 200, json: { issuer: "https://lovable.dev/oauth", authorization_endpoint: "https://lovable.dev/oauth/authorize", token_endpoint: "https://lovable.dev/oauth/token", registration_endpoint: "https://lovable.dev/oauth/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"], revocation_endpoint: "https://lovable.dev/oauth/revoke", scopes_supported: ["offline", "openid", "email", "profile", "projects:create", "projects:read", "projects:write", "workspaces:create", "workspaces:read", "workspaces:write"], authorization_response_iss_parameter_supported: true } },
  "POST https://api.githubcopilot.com/mcp/": { status: 401, challenge: "Bearer error=\"invalid_request\", error_description=\"No access token was provided in this request\", resource_metadata=\"https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/\"" },
  "GET https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/": { status: 200, json: { resource: "https://api.githubcopilot.com/mcp/", authorization_servers: ["https://github.com/login/oauth"], scopes_supported: ["repo", "read:org"], bearer_methods_supported: ["header"] } },
  "GET https://github.com/.well-known/oauth-authorization-server/login/oauth": { status: 200, json: { issuer: "https://github.com/login/oauth", authorization_endpoint: "https://github.com/login/oauth/authorize", token_endpoint: "https://github.com/login/oauth/access_token", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true } },
  "POST https://drivemcp.googleapis.com/mcp/v1": { status: 400 },
  "GET https://drivemcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1": { status: 200, json: { authorization_servers: ["https://accounts.google.com/"], bearer_methods_supported: ["header"], resource: "https://drivemcp.googleapis.com/mcp/v1", scopes_supported: ["https://www.googleapis.com/auth/drive.readonly"] } },
  "GET https://accounts.google.com/.well-known/oauth-authorization-server": { status: 200, json: { issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth2.googleapis.com/token", revocation_endpoint: "https://oauth2.googleapis.com/revoke", response_types_supported: ["code"], code_challenge_methods_supported: ["plain", "S256"] } },
  "POST https://mcp.figma.com/mcp": { status: 405 },
  "GET https://mcp.figma.com/.well-known/oauth-protected-resource/mcp": { status: 200, json: { resource: "https://mcp.figma.com/mcp", authorization_servers: ["https://api.figma.com"], bearer_methods_supported: ["header"], scopes_supported: ["mcp:connect"] } },
  "GET https://api.figma.com/.well-known/oauth-authorization-server": { status: 200, json: { issuer: "https://api.figma.com", authorization_endpoint: "https://www.figma.com/oauth/mcp", token_endpoint: "https://api.figma.com/v1/oauth/token", registration_endpoint: "https://api.figma.com/v1/oauth/mcp/register", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"], scopes_supported: ["mcp:connect"], authorization_response_iss_parameter_supported: true } },
  "POST https://mcp.vercel.com": { status: 401, challenge: "Bearer error=\"invalid_token\", error_description=\"No authorization provided\", resource_metadata=\"https://mcp.vercel.com/.well-known/oauth-protected-resource\"" },
  "GET https://mcp.vercel.com/.well-known/oauth-protected-resource": { status: 200, json: { resource: "https://mcp.vercel.com/", authorization_servers: ["https://vercel.com"], scopes_supported: ["openid"] } },
  "GET https://vercel.com/.well-known/oauth-authorization-server": { status: 200, json: { issuer: "https://vercel.com", authorization_endpoint: "https://vercel.com/oauth/authorize", token_endpoint: "https://api.vercel.com/login/oauth/token", revocation_endpoint: "https://api.vercel.com/login/oauth/token/revoke", registration_endpoint: "https://api.vercel.com/login/oauth/register", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "client_secret_jwt", "private_key_jwt"], scopes_supported: ["openid", "email", "profile", "offline_access"] } },
}

const recordedFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const recorded = RECORDED_20260923[`${init?.method ?? "GET"} ${input}`]
  if (!recorded) return new Response("{\"error\":\"Not Found\"}", { status: 404 })
  return new Response(recorded.json === undefined ? null : JSON.stringify(recorded.json), {
    status: recorded.status,
    headers: recorded.challenge ? { "www-authenticate": recorded.challenge } : {},
  })
}

test("the services' real metadata (2026-09-23): Lovable fits; GitHub and Google have no registration; Figma and Vercel advertise it", async () => {
  const { discoverCodevalancheConnector } = await import("../../lib/desktop/codevalancheDesktopConnectorOAuth.ts")
  const lovable = await discoverCodevalancheConnector({ resourceUrl: "https://mcp.lovable.dev", fetch: recordedFetch })
  assert.equal(lovable.resource, "https://mcp.lovable.dev")
  assert.equal(lovable.authorizationServer.issuer, "https://lovable.dev/oauth")
  assert.equal(lovable.authorizationServer.registrationEndpoint, "https://lovable.dev/oauth/register")
  assert.ok(lovable.authorizationServer.tokenEndpointAuthMethodsSupported.includes("none"), "Lovable takes a public client")
  assert.deepEqual(lovable.scopes, ["offline", "projects:read", "projects:write", "workspaces:read", "workspaces:write"])
  assert.equal(lovable.authorizationServer.revocationEndpoint, "https://lovable.dev/oauth/revoke")

  for (const resourceUrl of ["https://api.githubcopilot.com/mcp/", "https://drivemcp.googleapis.com/mcp/v1"]) {
    await assert.rejects(
      discoverCodevalancheConnector({ resourceUrl, fetch: recordedFetch }),
      (error: Error & { code?: string }) => error.code === "not_supported",
      `${resourceUrl} offers no dynamic registration, so the contract cannot complete`,
    )
  }
  // Figma and Vercel publish everything the protocol needs; they are hidden
  // because their own documentation admits only clients they approved.
  const figma = await discoverCodevalancheConnector({ resourceUrl: "https://mcp.figma.com/mcp", fetch: recordedFetch })
  assert.equal(figma.authorizationServer.registrationEndpoint, "https://api.figma.com/v1/oauth/mcp/register")
  const vercel = await discoverCodevalancheConnector({ resourceUrl: "https://mcp.vercel.com", fetch: recordedFetch })
  assert.equal(vercel.resource, "https://mcp.vercel.com/")
  assert.ok(vercel.scopes.includes("offline_access"), "Vercel's refresh scope is asked for")
})

test("the store directory is one the shell makes owner-only at boot", async () => {
  const rust = await readFile(path.join(ROOT, "desktop", "native", "rust", "codevalanche-account-credential-authority", "src", "profile_acl.rs"), "utf8")
  const list = /PRIVATE_PROFILE_DIRECTORIES: &\[&str\] = &\[([\s\S]*?)\];/u.exec(rust)?.[1] ?? ""
  assert.match(list, new RegExp(`"${CODEVALANCHE_CONNECTOR_STORE_DIRECTORY_NAME}"`, "u"))
})

test("switching accounts revokes the previous account while keeping only the new account connected", async () => {
  await withProfile({ idTokenEmail: "first@example.test" }, async ({ deps, server }) => {
    assert.equal((await connect(deps)).result.state, "connected")
    const first = await readCodevalancheConnectorStore({ env: deps.env })
    assert.ok(first.ok)
    const firstToken = first.records.testsvc!.accessToken!
    assert.equal(server.isAccessTokenValid(firstToken), true)

    server.options.idTokenEmail = "second@example.test"
    const second = await connect(deps)
    assert.deepEqual(second.result, { state: "connected", connectorId: "testsvc", accountLabel: "second@example.test" })
    const stored = await readCodevalancheConnectorStore({ env: deps.env })
    assert.ok(stored.ok)
    assert.deepEqual(Object.keys(stored.records), ["testsvc"])
    assert.notEqual(stored.records.testsvc!.accessToken, firstToken)
    assert.equal(server.isAccessTokenValid(stored.records.testsvc!.accessToken!), true)
    assert.equal(server.isAccessTokenValid(firstToken), false, "the replaced account must no longer authorize MCP calls")
    assert.equal(server.counters.revocations, 2, "revoke both the old refresh and access tokens")
    assert.deepEqual((await readCodevalancheConnectorStatuses(deps)).connectors.map(row => row.accountLabel), ["second@example.test"])

    assert.deepEqual(await disconnectCodevalancheConnector({ connectorId: "testsvc" }, deps), { ok: true, revoked: "yes" })
    assert.equal(server.isAccessTokenValid(stored.records.testsvc!.accessToken!), false)
  })
})

test("declining an account switch preserves the current account and its service grant", async () => {
  await withProfile({ idTokenEmail: "first@example.test" }, async ({ deps, server }) => {
    assert.equal((await connect(deps)).result.state, "connected")
    const first = await readCodevalancheConnectorStore({ env: deps.env })
    assert.ok(first.ok)
    server.options.decision = "deny"
    assert.deepEqual((await connect(deps)).result, { state: "failed", connectorId: "testsvc", error: "denied" })
    assert.deepEqual(await readCodevalancheConnectorStore({ env: deps.env }), first)
    assert.equal(server.isAccessTokenValid(first.records.testsvc!.accessToken!), true)
    assert.equal(server.counters.revocations, 0)
  })
})


for (const id of ["notion", "cloudflare"]) {
  test(`${id}: unqualified native OAuth keeps the service hidden and prevents network sign-in`, async () => {
    assert.deepEqual(resolveCodevalancheDesktopConnectorDirectoryState(id), { state: "hidden", reason: "native_oauth_unverified" })
    assert.equal(listCodevalancheConnectorDefinitions().some((definition) => definition.id === id), false)
    const result = await beginCodevalancheConnectorConnect({ connectorId: id }, {
      fetch: async () => { throw new Error("A hidden connector must never request registration") },
    })
    assert.deepEqual(result, { ok: false, error: "unknown_connector" })
  })
}

test("a committed account switch cannot report Cancelled while the previous grant is being revoked", async () => {
  await withProfile({ idTokenEmail: "first@example.test" }, async ({ deps, server }) => {
    assert.equal((await connect(deps)).result.state, "connected")
    const first = await readCodevalancheConnectorStore({ env: deps.env })
    assert.ok(first.ok)
    server.options.idTokenEmail = "second@example.test"
    let entered!: () => void
    let release!: () => void
    const revoking = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let held = false
    const switchingDeps = { ...deps, fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth/revoke") && !held) {
        held = true
        entered()
        await gate
      }
      return fetch(url, init)
    } }
    const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, switchingDeps)
    assert.ok(begun.ok)
    const browser = completeConnectorBrowserStep(begun.authorizationUrl).catch(() => null)
    let barrierTimeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([revoking, new Promise<never>((_, reject) => {
        barrierTimeout = setTimeout(() => reject(new Error("account switch did not attempt revocation")), 5_000)
      })])
      assert.equal(cancelCodevalancheConnectorConnect({ pendingId: begun.pendingId }), false,
        "after commit, cancellation must not promise to undo an account switch")
      assert.deepEqual(await waitForCodevalancheConnectorConnect({ pendingId: begun.pendingId, maxWaitMs: 10 }, switchingDeps),
        { state: "connected", connectorId: "testsvc", accountLabel: "second@example.test" })
    } finally {
      clearTimeout(barrierTimeout)
      release()
      await browser
    }
    assert.equal(server.isAccessTokenValid(first.records.testsvc!.accessToken!), false)
    assert.deepEqual((await readCodevalancheConnectorStatuses(deps)).connectors.map(row => row.accountLabel), ["second@example.test"])
  })
})

test("metadata is checked again on every sign-in; removed registration is refused before another client or token is issued", async () => {
  await withProfile({}, async ({ deps, server }) => {
    const initial = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
    assert.ok(initial.ok)
    assert.equal(cancelCodevalancheConnectorConnect({ pendingId: initial.pendingId }), true)
    server.options.offerRegistration = false
    assert.deepEqual(await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps), { ok: false, error: "not_supported" })
    assert.equal(server.counters.registrations, 1)
    assert.equal(server.counters.codeGrants, 0)
    assert.deepEqual(await readCodevalancheConnectorStore({ env: deps.env }), { ok: true, records: {} })
  })
})
