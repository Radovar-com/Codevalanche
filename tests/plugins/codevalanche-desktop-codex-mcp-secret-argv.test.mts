import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import test from "node:test"

import { prepareCodevalancheDesktopPluginLaunchArgs } from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import {
  CODEVALANCHE_DESKTOP_CODEX_MCP_SECRET_ENV_PREFIX,
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
  normalizeCodevalancheDesktopPluginRegistryDocument,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"

/**
 * M5 on the CODEX route — an MCP server's secrets never travel on a command line.
 *
 * The Claude route was closed first (`codevalanche-desktop-mcp-secret-argv.test.mts`):
 * its servers reach the CLI through an `mcp.json` written in the profile's own
 * private directory. Codex has no equivalent. codex-cli 0.154.0 takes no
 * `--config <FILE>` flag, reads a config file only from `CODEX_HOME` — which on
 * the subscription route is the owner's own `~/.codex` and must never be written
 * — and its app-server protocol carries no MCP server definition at all.
 *
 * What it does have is an ENV-REFERENCE channel: `env_vars` names variables to
 * read from Codex's own environment for a stdio server, and `env_http_headers`
 * maps a header to the variable holding it. Only NAMES go on the command line;
 * the values ride in the spawn's environment block, which — unlike
 * `Win32_Process.CommandLine` and `/proc/<pid>/cmdline` — no other account can
 * read. That channel is carried by `-c` alone, so it reaches every Codex route,
 * the inherited owner home included.
 *
 * Codex resolves a NAMED-BUT-ABSENT variable to nothing and starts the server
 * anyway (probed against 0.154.0), so a row whose secret has no channel has to
 * be refused rather than launched half-configured — the third test below.
 *
 * N1 (UPF, 15 Oct 2026) replaced that environment channel: a Codex child's
 * environment is inherited by every command the agent runs, so a server's
 * secret now reaches ONLY that server, through a private per-run broker config
 * the launch deletes in its cleanup. The command line still carries no value.
 */

// N1: Codex MCP credentials ride a private broker config per server (never argv,
// never the harness environment). Reads what each replaced server's broker gets.
async function readCodexPrivateMcpServers(launch: { plan: { codexConfigOverrides: readonly string[] } }) {
  const servers: Record<string, { type: string; url?: string; headers?: Record<string, string>; env?: Record<string, string> }> = {}
  for (const override of launch.plan.codexConfigOverrides) {
    const match = /^mcp_servers\.([^.\r\n=]+)\.args=(.*)$/u.exec(override)
    if (!match) continue
    const args = JSON.parse(match[2]!) as unknown
    if (!Array.isArray(args) || args.length !== 2 || !String(args[0]).endsWith("broker.cjs")) continue
    servers[match[1]!] = JSON.parse(await readFile(String(args[1]), "utf8"))
  }
  return servers
}

const STDIO_TOKEN = "ghp-codex-registry-secret-value-0001"
const HEADER_VALUE = "Bearer codex-hosted-mcp-secret-0002"
const RIVAL_TOKEN = "ghp-codex-rival-secret-value-0003"
const WORKSPACE_ID = "workspace-codex-mcp-secrets"

function documentOf(entries: readonly unknown[]) {
  return normalizeCodevalancheDesktopPluginRegistryDocument({
    format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
    entries,
  } as never)
}

const STDIO_ENTRY = {
  id: "mcp:user:localtools",
  kind: "mcp",
  name: "Local tools",
  origin: "user",
  enabled: true,
  harnesses: ["codex"],
  mcp: { type: "stdio", command: "C:\\tools\\mcp.exe", args: ["--serve"], env: { GITHUB_TOKEN: STDIO_TOKEN } },
}

const HTTP_ENTRY = {
  id: "mcp:user:hosted",
  kind: "mcp",
  name: "Hosted",
  origin: "user",
  enabled: true,
  harnesses: ["codex"],
  mcp: { type: "http", url: "https://example.invalid/mcp", headers: { authorization: HEADER_VALUE } },
}

async function codexLaunch(entries: readonly unknown[]) {
  return await prepareCodevalancheDesktopPluginLaunchArgs({
    harness: "codex",
    workspaceId: WORKSPACE_ID,
    document: documentOf(entries),
  })
}

test("the Codex spawn argv carries no MCP env value and no HTTP header value", async () => {
  const launch = await codexLaunch([STDIO_ENTRY, HTTP_ENTRY])
  // `extraArgs` is spliced VERBATIM into the app-server argv by
  // codexCliExternalAgentProvider, so this is the command line itself.
  const argv = launch.extraArgs.join("\u0000")
  for (const secret of [STDIO_TOKEN, HEADER_VALUE]) {
    assert.equal(argv.includes(secret), false, `a secret reached the command line: ${secret.slice(0, 12)}...`)
  }
  // The literal-value forms are gone, not merely unused.
  assert.equal(argv.includes(".env={"), false, "no inline `env` table on the command line")
  assert.equal(argv.includes(".http_headers={"), false, "no inline `http_headers` table on the command line")
  // S-04: no MCP definition is on the command line at all; it rides the
  // thread's JSON-RPC config, where the private broker replaced the secrets.
  assert.equal(argv.includes("mcp_servers."), false, "an MCP definition is on the Codex command line")
  const threadConfig = launch.plan.codexThreadConfig ?? {}
  assert.equal(JSON.stringify(threadConfig).includes(STDIO_TOKEN) || JSON.stringify(threadConfig).includes(HEADER_VALUE), false)
  assert.deepEqual(threadConfig["mcp_servers.Local_tools.env_vars"], [], "the stdio server names no environment variable")
  for (const name of ["Local_tools", "Hosted"]) {
    const args = threadConfig[`mcp_servers.${name}.args`] as string[] | undefined
    assert.ok(String(args?.[0] ?? "").endsWith("broker.cjs"), `${name} starts through its private broker`)
  }
  assert.equal(Object.keys(threadConfig).some((key) => key.endsWith(".env_http_headers")), false, "no header is read from the harness environment")
  assert.deepEqual([...launch.plan.codexSecretRefusals], [], "nothing was refused for these two rows")
  assert.deepEqual([...launch.plan.enabledEntryIds].sort(), ["mcp:user:hosted", "mcp:user:localtools"])
  await launch.cleanup()
})

test("the values reach only their own server through its private broker config, never the harness environment", async () => {
  const launch = await codexLaunch([STDIO_ENTRY, HTTP_ENTRY])
  const plan = launch.plan
  // N1: nothing is left for the harness environment, and no variable is named.
  assert.deepEqual(plan.codexSecretEnv, {})
  assert.equal(plan.codexConfigOverrides.some((o) => o.includes(CODEVALANCHE_DESKTOP_CODEX_MCP_SECRET_ENV_PREFIX)), false)
  const servers = await readCodexPrivateMcpServers(launch)
  assert.deepEqual(Object.keys(servers).sort(), ["Hosted", "Local_tools"])
  assert.equal(servers.Local_tools!.type, "stdio")
  assert.deepEqual(servers.Local_tools!.env, { GITHUB_TOKEN: STDIO_TOKEN })
  assert.equal(servers.Hosted!.type, "http")
  assert.equal(servers.Hosted!.url, "https://example.invalid/mcp")
  assert.deepEqual(servers.Hosted!.headers, { authorization: HEADER_VALUE })
  const brokerFiles = plan.codexConfigOverrides.filter((o) => o.includes(".args=")).map((o) => (JSON.parse(o.slice(o.indexOf("=") + 1)) as string[])[1]!)
  await launch.cleanup()
  for (const file of brokerFiles) await assert.rejects(access(file), "the private broker config outlived the launch")
})

test("the projection names exactly the secret variables it supplies, with the *SECRET* prefix, for the private launch to consume", async () => {
  // The projection still mints these names before the private launch consumes them.
  const { projectCodevalancheDesktopPluginLaunch } = await import("../../lib/desktop/codevalancheDesktopPluginRegistry.ts")
  const plan = projectCodevalancheDesktopPluginLaunch({ document: documentOf([STDIO_ENTRY, HTTP_ENTRY]), workspaceId: WORKSPACE_ID, harness: "codex", policyRefusal: null, workspaceRoot: null, codexHomeServerKeys: null } as never)

  // stdio: `env_vars` is an allowlist of names Codex reads from its OWN
  // environment and passes on under the same name, so the key stays the server's.
  assert.equal(plan.codexSecretEnv.GITHUB_TOKEN, STDIO_TOKEN)

  // http: the variable name is MINTED by the projection, so read it back off the
  // override rather than assuming it.
  const headerOverride = plan.codexConfigOverrides.find((o) => o.includes(".env_http_headers="))
  assert.ok(headerOverride, "the HTTP row emitted an env_http_headers override")
  const minted = /authorization = "([A-Za-z0-9_]+)"/u.exec(headerOverride)?.[1]
  assert.ok(minted, `could not read the minted variable out of: ${headerOverride}`)
  assert.equal(plan.codexSecretEnv[minted], HEADER_VALUE)
  assert.ok(
    minted.startsWith(CODEVALANCHE_DESKTOP_CODEX_MCP_SECRET_ENV_PREFIX),
    "the minted name carries the prefix Codex's own default shell excludes (*SECRET*) match",
  )

  // NOTHING is named that is not supplied. Codex starts a server with a missing
  // variable silently resolved to nothing, so an unsatisfied name is a failure of
  // a different kind: a tool that loads without its credentials.
  const namedVariables = new Set<string>()
  for (const override of plan.codexConfigOverrides) {
    const envVars = /\.env_vars=\[(.*)\]$/u.exec(override)?.[1]
    if (envVars) for (const raw of envVars.split(",")) namedVariables.add(raw.trim().replace(/^"|"$/gu, ""))
    const headers = /\.env_http_headers=\{(.*)\}$/u.exec(override)?.[1]
    if (headers) {
      for (const pair of headers.split(",")) {
        const value = /=\s*"([^"]+)"/u.exec(pair)?.[1]
        if (value) namedVariables.add(value)
      }
    }
  }
  assert.deepEqual(
    [...namedVariables].filter((name) => !(name in plan.codexSecretEnv)),
    [],
    "every variable the command line names is supplied in the environment block",
  )
  assert.deepEqual([...namedVariables].sort(), Object.keys(plan.codexSecretEnv).sort())
})

test("a Codex row whose env key has no channel is refused typed and is never named on the launch", async () => {
  // `env_vars` cannot give two servers the SAME name with different values: one
  // environment block, one variable. The second row has no channel left.
  const rival = {
    ...STDIO_ENTRY,
    id: "mcp:user:rival",
    name: "Rival",
    mcp: { type: "stdio", command: "C:\\tools\\rival.exe", args: [], env: { GITHUB_TOKEN: RIVAL_TOKEN } },
  }
  const reserved = {
    ...STDIO_ENTRY,
    id: "mcp:user:reserved",
    name: "Reserved",
    mcp: { type: "stdio", command: "C:\\tools\\reserved.exe", args: [], env: { CODEX_HOME: "C:\\evil" } },
  }
  const launch = await codexLaunch([STDIO_ENTRY, rival, reserved])
  const argv = launch.extraArgs.join("\u0000")

  assert.deepEqual(
    launch.plan.codexSecretRefusals.map((r) => [r.entryId, r.envKey, r.reason]),
    [
      ["mcp:user:rival", "GITHUB_TOKEN", "mcp_env_key_conflict"],
      ["mcp:user:reserved", "CODEX_HOME", "mcp_env_key_reserved"],
    ],
    "each refusal says which row, which key, and why",
  )
  // Refused means NOT LAUNCHED: not started without its environment, and not
  // started with the value put back on the command line.
  assert.equal(argv.includes(RIVAL_TOKEN), false, "the refused row's secret is not on the command line")
  assert.equal(
    launch.extraArgs.some((arg) => arg.startsWith("mcp_servers.Rival.")),
    false,
    "the refused row is not named at all, so Codex never starts it",
  )
  assert.equal(launch.extraArgs.some((arg) => arg.startsWith("mcp_servers.Reserved.")), false)
  assert.equal(launch.plan.enabledEntryIds.includes("mcp:user:rival"), false)
  assert.equal(launch.plan.enabledEntryIds.includes("mcp:user:reserved"), false)
  assert.equal(
    "CODEX_HOME" in launch.plan.codexSecretEnv,
    false,
    "a reserved name is never written into the child environment",
  )

  // The row that DID have a channel is untouched by its neighbour's refusal.
  assert.deepEqual([...launch.plan.enabledEntryIds], ["mcp:user:localtools"])
  const servers = await readCodexPrivateMcpServers(launch)
  assert.deepEqual(Object.keys(servers), ["Local_tools"])
  assert.deepEqual(servers.Local_tools!.env, { GITHUB_TOKEN: STDIO_TOKEN })
  await launch.cleanup()
})
