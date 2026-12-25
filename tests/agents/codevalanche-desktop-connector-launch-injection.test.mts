/**
 * Step 5 and 6 of the connector contract: every Claude Code and Codex launch
 * gets a connected service with its credential — through a private channel,
 * never a command line — and an expiring token is refreshed at launch, one
 * refresh at a time, with "Sign in again" when the service says no.
 *
 * The launch is the REAL `prepareCodevalancheDesktopPluginLaunchArgs` reading
 * the real registry and connector store of a temporary profile, then the real
 * argv builders. The credential it hands over is then used against the
 * in-repo protected MCP endpoint, which accepts only the token it issued.
 * Where the bundled Codex CLI is present, `codex mcp list --json` is run with
 * exactly those arguments and that environment in an isolated CODEX_HOME to
 * show Codex itself reads the connector as the private stdio broker, and that
 * broker, started as Codex read it, reaches the service with the bearer (no
 * model call).
 */
import assert from "node:assert/strict"
import { once } from "node:events"
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildClaudeCliArgs } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"
import { getEnvironment } from "../../lib/config/environment.ts"
import { buildCodevalancheDesktopCodexCliAppServerArgs } from "../../lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts"
import {
  beginCodevalancheConnectorConnect,
  readCodevalancheConnectorStatuses,
  waitForCodevalancheConnectorConnect,
  type CodevalancheConnectorDefinition,
  type CodevalancheConnectorServiceDeps,
} from "../../lib/desktop/codevalancheDesktopConnectorService.ts"
import { readCodevalancheConnectorStore, resolveCodevalancheConnectorStorePath } from "../../lib/desktop/codevalancheDesktopConnectorStore.ts"
import {
  prepareCodevalancheDesktopPluginLaunchArgs,
  summarizeCodevalancheDesktopPluginLaunchForTrace,
} from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import {
  completeConnectorBrowserStep,
  startConnectorTestAuthServer,
  type ConnectorTestAuthServer,
  type ConnectorTestAuthServerOptions,
} from "../fixtures/codevalancheConnectorTestAuthServer.mts"
import {
  buildCodevalancheDesktopPluginCodexThreadConfig,
  readCodevalancheDesktopPluginRegistry,
  writeCodevalancheDesktopPluginRegistry,
  type CodevalancheDesktopPluginEntry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { stageCodevalancheTestSecretCustody } from "../_helpers/codevalancheTestSecretCustody.mts"
import { withEnv } from "../_helpers/sessionTestHelpers.mts"

// The connector service reaches the in-repo authorization server on 127.0.0.1
// through the egress door's loopback identity lane, which exists only under
// NODE_ENV development/test (the packaged app runs production and refuses it).
Object.assign(process.env, { NODE_ENV: process.env.NODE_ENV || "test" })


const ROOT = path.join(import.meta.dirname, "../..")
// The bundled CLI by default; CODEVALANCHE_TEST_CODEX_EXE points the live
// probe at another codex binary (the same variable the other live Codex probes read).
const BUNDLED_CODEX = getEnvironment().CODEVALANCHE_TEST_CODEX_EXE?.trim() || path.join(ROOT, ".creator", "codex-cli-package", "bin", "codex.exe")

type Context = {
  root: string
  privateDir: string
  server: ConnectorTestAuthServer
  deps: CodevalancheConnectorServiceDeps
}

async function withConnected(options: ConnectorTestAuthServerOptions, run: (context: Context) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-connector-launch-"))
  const privateDir = path.join(root, "harness-private")
  const server = await startConnectorTestAuthServer(options)
  const definition: CodevalancheConnectorDefinition = {
    id: "testsvc",
    name: "Test Service",
    resourceUrl: server.resourceUrl,
    iconId: "generic",
    sourceLabel: "127.0.0.1",
  }
  const custody = await stageCodevalancheTestSecretCustody(root)
  const deps: CodevalancheConnectorServiceDeps = {
    env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, ...custody },
    definitions: [definition],
    log: () => undefined,
  }
  try {
    // The launch reads process.env the way the sidecar does: point it at this
    // temporary profile only.
    await withEnv({
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: root,
      ...custody,
      CODEVALANCHE_DESKTOP_SETTINGS_PATH: undefined,
    }, async () => {
      const begun = await beginCodevalancheConnectorConnect({ connectorId: "testsvc" }, deps)
      assert.ok(begun.ok, JSON.stringify(begun))
      if (!begun.ok) return
      await completeConnectorBrowserStep(begun.authorizationUrl)
      const result = await waitForCodevalancheConnectorConnect({ pendingId: begun.pendingId, maxWaitMs: 5_000 }, deps)
      assert.equal(result.state, "connected")
      await mkdir(privateDir, { recursive: true })
      await run({ root, privateDir, server, deps })
    })
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) // connectors.log is appended fire-and-forget
  }
}

async function storedRecord(deps: CodevalancheConnectorServiceDeps) {
  const read = await readCodevalancheConnectorStore({ env: deps.env })
  assert.ok(read.ok)
  return read.ok ? read.records.testsvc ?? null : null
}

/** Moves the stored expiry to `msFromNow`, as if time had passed. */
async function setStoredExpiry(deps: CodevalancheConnectorServiceDeps, msFromNow: number): Promise<void> {
  const storePath = resolveCodevalancheConnectorStorePath(deps.env)!
  const document = JSON.parse(await readFile(storePath, "utf8")) as { connectors: Record<string, Record<string, unknown>> }
  document.connectors.testsvc!.expiresAt = new Date(Date.now() + msFromNow).toISOString()
  await writeFile(storePath, JSON.stringify(document), "utf8")
}

async function callMcp(server: ConnectorTestAuthServer, authorization: string | null): Promise<number> {
  const response = await fetch(server.resourceUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  })
  await response.body?.cancel()
  return response.status
}

async function claudeLaunch(context: Context) {
  const launch = await prepareCodevalancheDesktopPluginLaunchArgs({
    harness: "claude-code",
    workspaceId: "ws-1",
    tmpDir: context.privateDir,
    workspaceRoot: context.root,
  })
  const index = launch.extraArgs.indexOf("--mcp-config")
  const configPath = index >= 0 ? launch.extraArgs[index + 1]! : null
  const config = configPath
    ? JSON.parse(await readFile(configPath, "utf8")) as { mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }> }
    : null
  return { launch, configPath, config }
}

async function codexLaunch() {
  return prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: "ws-1", workspaceRoot: null })
}

// N1: Codex MCP credentials ride a private broker config per server (never argv,
// never the harness environment). Reads what each replaced server's broker gets.
async function readCodexPrivateMcpServers(launch: { plan: { codexThreadConfig?: Readonly<Record<string, unknown>> } }) {
  const servers: Record<string, { type: string; url?: string; headers?: Record<string, string>; env?: Record<string, string> }> = {}
  for (const [key, args] of Object.entries(launch.plan.codexThreadConfig ?? {})) {
    const match = /^mcp_servers\.(.+)\.args$/u.exec(key)
    if (!match) continue
    if (!Array.isArray(args) || args.length !== 2 || !String(args[0]).endsWith("broker.cjs")) continue
    servers[match[1]!] = JSON.parse(await readFile(String(args[1]), "utf8"))
  }
  return servers
}

test("Claude Code: the header travels in the per-run mcp.json inside harness-private, and the argv carries only its path", async () => {
  await withConnected({}, async (context) => {
    const record = await storedRecord(context.deps)
    const { launch, configPath, config } = await claudeLaunch(context)
    assert.ok(configPath, "no --mcp-config on the launch")
    assert.equal(path.dirname(path.dirname(configPath!)), context.privateDir, "the mcp.json is not in the private directory")
    assert.deepEqual(config!.mcpServers["Test Service"], {
      type: "http",
      url: context.server.resourceUrl,
      headers: { Authorization: `Bearer ${record!.accessToken}` },
    })
    const argv = buildClaudeCliArgs({ model: "claude-sonnet-5", sessionId: "s-1", resume: false, streamInput: true, extraArgs: launch.extraArgs })
    assert.ok(argv.includes("--mcp-config"))
    assert.doesNotMatch(argv.join(" "), new RegExp(record!.accessToken!, "u"), "a token is on the Claude Code command line")
    // The credential the harness gets is one the protected MCP server accepts.
    assert.equal(await callMcp(context.server, config!.mcpServers["Test Service"]!.headers!.Authorization!), 200)
    assert.equal(await callMcp(context.server, null), 401)
    // Counts only in the run trace.
    const summary = summarizeCodevalancheDesktopPluginLaunchForTrace({ harness: "claude-code", launch })
    assert.equal(summary.connectorsConnected, 1)
    assert.equal(summary.connectorsNeedingSignIn, 0)
    assert.doesNotMatch(JSON.stringify(summary), new RegExp(`${record!.accessToken}|Test Service|127\\.0\\.0\\.1`, "u"))
    await launch.cleanup()
    assert.equal(existsSync(configPath!), false, "the per-run mcp.json outlived the run")
  })
})

test("Claude Code: no private directory, no credential — the header never goes to the shared temp folder", async () => {
  await withConnected({}, async () => {
    const launch = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "claude-code", workspaceId: "ws-1" })
    const index = launch.extraArgs.indexOf("--mcp-config")
    const config = JSON.parse(await readFile(launch.extraArgs[index + 1]!, "utf8")) as { mcpServers: Record<string, { headers?: Record<string, string> }> }
    assert.equal(config.mcpServers["Test Service"]!.headers, undefined)
    await launch.cleanup()
  })
})

test("Codex: the header rides the connector's private broker config, never argv or the harness environment", async () => {
  await withConnected({}, async (context) => {
    const record = await storedRecord(context.deps)
    const launch = await codexLaunch()
    // N1: no variable is named for the harness environment any more.
    assert.deepEqual(launch.plan.codexSecretEnv, {})
    const server = (await readCodexPrivateMcpServers(launch)).Test_Service
    assert.ok(server, "no private broker config for the connector")
    assert.equal(server!.url, context.server.resourceUrl)
    assert.deepEqual(server!.headers, { Authorization: `Bearer ${record!.accessToken}` })
    // S-04: the broker definition travels over the thread's JSON-RPC config, not argv.
    const threadConfig = buildCodevalancheDesktopPluginCodexThreadConfig(launch.plan)
    assert.equal(threadConfig["mcp_servers.Test_Service.env_http_headers"], undefined)
    assert.equal(threadConfig["mcp_servers.Test_Service.url"], undefined)
    assert.doesNotMatch(launch.extraArgs.join(" "), /mcp_servers\./u, "an MCP definition is on the Codex command line")
    const argv = [...buildCodevalancheDesktopCodexCliAppServerArgs(), ...launch.extraArgs]
    assert.doesNotMatch(argv.join(" "), new RegExp(record!.accessToken!, "u"), "a token is on the Codex command line")
    assert.equal(await callMcp(context.server, server!.headers!.Authorization!), 200)
    assert.equal(summarizeCodevalancheDesktopPluginLaunchForTrace({ harness: "codex", launch }).connectorsConnected, 1)
    await launch.cleanup()
  })
})

test("the bundled Codex CLI reads that launch as the private stdio broker, and the broker it starts carries the bearer (isolated CODEX_HOME, no model call)", {
  skip: process.platform !== "win32" || !existsSync(BUNDLED_CODEX) ? "bundled codex.exe not present" : false,
  timeout: 60_000,
}, async () => {
  await withConnected({}, async (context) => {
    const launch = await codexLaunch()
    try {
      const codexHome = path.join(context.root, "codex-home-probe")
      await mkdir(codexHome, { recursive: true })
      // The probe's own argv: the TOML projection of the definition the launch
      // sends over JSON-RPC, so `mcp list` reads the same server.
      const args = ["mcp", "list", "--json", ...launch.plan.codexConfigOverrides.flatMap((value) => ["-c", value])]
      const env: Record<string, string> = {
        SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows",
        PATH: path.join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32"),
        CODEX_HOME: codexHome,
        USERPROFILE: codexHome,
        HOME: codexHome,
        ...launch.plan.codexSecretEnv,
      }
      const output = await new Promise<string>((resolve, reject) => {
        execFile(BUNDLED_CODEX, args, { env, timeout: 45_000, windowsHide: true }, (error, stdout) => {
          if (error) reject(error)
          else resolve(stdout)
        })
      })
      const servers = JSON.parse(output.slice(output.indexOf("["))) as Array<{
        name: string
        enabled: boolean
        transport: { type: string; command?: string; args?: string[]; env?: Record<string, string> | null; env_vars?: string[]; url?: string }
        auth_status: string
      }>
      const server = servers.find((candidate) => candidate.name === "Test_Service")
      assert.ok(server, output)
      assert.equal(server!.enabled, true)
      // N1 (15 Oct 2026): Codex no longer gets the URL and a header variable;
      // it starts a private broker over stdio that alone holds the credential.
      assert.equal(server!.transport.type, "stdio", "Codex reads the connector as a direct HTTP server, not the private broker")
      assert.equal(server!.transport.url, undefined)
      assert.equal(server!.transport.command, process.execPath)
      const brokerArgs = server!.transport.args ?? []
      assert.equal(brokerArgs.length, 2, output)
      assert.equal(path.basename(brokerArgs[0]!), "broker.cjs")
      assert.equal(path.dirname(brokerArgs[1]!), path.dirname(brokerArgs[0]!), "the broker config is not in the launch's private folder")
      assert.equal(server!.transport.env ?? null, null, "Codex hands the broker an environment block")
      assert.deepEqual(server!.transport.env_vars ?? [], [], "Codex forwards a credential variable to the broker")
      assert.notEqual(server!.auth_status, "not_logged_in", "Codex would try its own sign-in instead of the broker's header")
      const record = await storedRecord(context.deps)
      assert.doesNotMatch(args.join(" "), new RegExp(record!.accessToken!, "u"))
      assert.doesNotMatch(output, new RegExp(record!.accessToken!, "u"), "Codex sees the token")

      // Start the broker exactly as Codex read it, with no credential in its
      // environment, and speak MCP to it over stdio: the protected endpoint
      // must see the stored bearer.
      const authorizedBefore = context.server.counters.mcpAuthorized
      const rejectedBefore = context.server.counters.mcpRejected
      const broker = spawn(server!.transport.command!, brokerArgs, {
        env: { SYSTEMROOT: env.SYSTEMROOT!, PATH: env.PATH! },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
      try {
        const reply = await new Promise<string>((resolve, reject) => {
          let buffered = "", errors = ""
          const timer = setTimeout(() => reject(new Error(`no reply from the broker: ${errors}`)), 20_000)
          broker.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString("utf8") })
          broker.stdout.on("data", (chunk: Buffer) => {
            buffered += chunk.toString("utf8")
            const end = buffered.indexOf("\n")
            if (end >= 0) { clearTimeout(timer); resolve(buffered.slice(0, end)) }
          })
          broker.on("error", (error) => { clearTimeout(timer); reject(error) })
          broker.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`)
        })
        const message = JSON.parse(reply) as { id: number; result?: { serverInfo?: { name: string } }; error?: unknown }
        assert.equal(message.error, undefined, reply)
        assert.equal(message.result?.serverInfo?.name, "connector-test", reply)
        assert.equal(context.server.counters.mcpAuthorized, authorizedBefore + 1, "the broker did not reach the service with the bearer")
        assert.equal(context.server.counters.mcpRejected, rejectedBefore, "the service refused the broker's credential")
        assert.equal(context.server.acceptedBearers.at(-1), `Bearer ${record!.accessToken}`)
      } finally {
        broker.stdin.end()
        // Closing stdin ends the broker; one that is still running after 5 s is killed.
        if (broker.exitCode === null && broker.signalCode === null) {
          await once(broker, "exit", { signal: AbortSignal.timeout(5_000) }).catch(async () => {
            broker.kill()
            if (broker.exitCode === null && broker.signalCode === null) await once(broker, "exit")
          })
        }
      }
    } finally {
      await launch.cleanup()
    }
  })
})

test("a token about to end is refreshed at launch; concurrent launches share ONE refresh; the rotated refresh token is kept", async () => {
  await withConnected({}, async (context) => {
    const before = await storedRecord(context.deps)
    await setStoredExpiry(context.deps, 60_000)
    const launches = await Promise.all(Array.from({ length: 5 }, () => codexLaunch()))
    assert.equal(context.server.counters.refreshGrants, 1, "the refresh was not serialized")
    const bearers = new Set(await Promise.all(launches.map(async (launch) => (await readCodexPrivateMcpServers(launch)).Test_Service?.headers?.Authorization)))
    await Promise.all(launches.map((launch) => launch.cleanup()))
    assert.equal(bearers.size, 1, "concurrent launches got different tokens")
    const after = await storedRecord(context.deps)
    assert.notEqual(after!.accessToken, before!.accessToken)
    assert.notEqual(after!.refreshToken, before!.refreshToken, "the rotated refresh token was not stored")
    assert.equal(context.server.lastTokenForm!.get("resource"), context.server.resourceUrl, "RFC 8707 resource on the refresh")
    assert.equal([...bearers][0], `Bearer ${after!.accessToken}`)
    assert.equal(await callMcp(context.server, [...bearers][0]!), 200)
    // A fresh token is not refreshed again.
    await codexLaunch()
    assert.equal(context.server.counters.refreshGrants, 1)
  })
})

test("a refresh the service rejects: no credential on the launch, the row says Sign in again, dead tokens are dropped", async () => {
  await withConnected({}, async (context) => {
    context.server.revokeAllRefreshTokens()
    await setStoredExpiry(context.deps, -1_000)
    const { launch, config } = await claudeLaunch(context)
    assert.deepEqual(config!.mcpServers["Test Service"], { type: "http", url: context.server.resourceUrl },
      "the server stays on the launch without a header, so the harness reports it as needing sign-in")
    assert.deepEqual(launch.connectors, { connected: 0, needsSignIn: 1, unavailable: 0 })
    assert.equal(summarizeCodevalancheDesktopPluginLaunchForTrace({ harness: "claude-code", launch }).connectorsNeedingSignIn, 1)
    await launch.cleanup()
    const record = await storedRecord(context.deps)
    assert.equal(record!.state, "needs_sign_in")
    assert.equal(record!.accessToken, null)
    assert.equal(record!.refreshToken, null)
    const statuses = await readCodevalancheConnectorStatuses(context.deps)
    assert.deepEqual(statuses.connectors.map((status) => status.state), ["needs_sign_in"])
    // No retry storm: the next launch does not ask the service again.
    const refreshes = context.server.counters.refreshGrants
    await codexLaunch()
    assert.equal(context.server.counters.refreshGrants, refreshes)
  })
})

test("a service that is down during refresh: the launch goes without the header, the sign-in is kept for next time", async () => {
  await withConnected({}, async (context) => {
    context.server.failTokenEndpoint = 503
    await setStoredExpiry(context.deps, -1_000)
    const launch = await codexLaunch()
    assert.deepEqual(launch.plan.codexSecretEnv, {})
    assert.deepEqual(await readCodexPrivateMcpServers(launch), {}, "no credential travels without a header")
    assert.deepEqual(launch.connectors, { connected: 0, needsSignIn: 0, unavailable: 1 })
    assert.equal((await storedRecord(context.deps))!.state, "connected", "a transient failure signed the person out")
    context.server.failTokenEndpoint = null
    const recovered = await codexLaunch()
    assert.equal(recovered.connectors!.connected, 1)
    await recovered.cleanup()
  })
})

test("a still-valid token is used when the refresh cannot be reached", async () => {
  await withConnected({}, async (context) => {
    context.server.failTokenEndpoint = 503
    await setStoredExpiry(context.deps, 60_000)
    const launch = await codexLaunch()
    const record = await storedRecord(context.deps)
    assert.equal((await readCodexPrivateMcpServers(launch)).Test_Service?.headers?.Authorization, `Bearer ${record!.accessToken}`)
    await launch.cleanup()
  })
})

test("the token goes only to the URL it was issued for, and only to rows the launch starts", async () => {
  await withConnected({}, async (context) => {
    // The row's URL now lives in private custody (S-01, 17 Oct 2026), so it
    // moves through the registry's own reader/writer, not a raw file edit.
    const env = context.deps.env!
    const rewrite = async (change: (entry: CodevalancheDesktopPluginEntry) => CodevalancheDesktopPluginEntry) => {
      const { document } = await readCodevalancheDesktopPluginRegistry(env)
      const next = { ...document, entries: document.entries.map((entry) => entry.id === "mcp:catalog:test-service" ? change(entry) : entry) }
      assert.equal((await writeCodevalancheDesktopPluginRegistry(next, env)).ok, true)
    }
    await rewrite((entry) => ({ ...entry, mcp: { ...(entry.mcp as { type: "http"; url: string }), url: "https://elsewhere.example/mcp" } }))
    const moved = await codexLaunch()
    assert.deepEqual(moved.plan.codexSecretEnv, {}, "the token followed the row to another URL")
    assert.deepEqual(await readCodexPrivateMcpServers(moved), {}, "the token followed the row to another URL")

    await rewrite((entry) => ({ ...entry, enabled: false, mcp: { ...(entry.mcp as { type: "http"; url: string }), url: context.server.resourceUrl } }))
    await setStoredExpiry(context.deps, -1_000)
    const disabled = await codexLaunch()
    assert.deepEqual(disabled.plan.codexSecretEnv, {})
    assert.deepEqual(await readCodexPrivateMcpServers(disabled), {})
    assert.equal(context.server.counters.refreshGrants, 0, "a switched-off row was refreshed")
  })
})

test("with no connector store the launch is exactly what it was", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-connector-none-"))
  try {
    await withEnv({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, CODEVALANCHE_DESKTOP_SETTINGS_PATH: undefined }, async () => {
      const launch = await codexLaunch()
      assert.deepEqual(launch.extraArgs, [])
      assert.deepEqual(launch.connectors, { connected: 0, needsSignIn: 0, unavailable: 0 })
    })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) // connectors.log is appended fire-and-forget
  }
})
