// L5d: ACP connections (acp-connections.json) for
// desktop/native/rust/codevalanche-agent-runtime/src/acp_connections. Runs
// Node's real reader, policy, environment builders and executable check over
// synthetic documents in a temp profile; no real agent, key or network.
// Writes tests/fixtures/fn3-agent-runtime/acp-connections-node.json.
//
//   node scripts/fn3/acp-connections-oracle.mts
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createCodevalancheDesktopAcpConnections } from "../../lib/desktop/codevalancheDesktopAcpConnections.ts"
import { codevalancheAcpAllowedAuthenticationMethods, codevalancheAcpAuthenticationPermitted, codevalancheAcpInstalledArtifactAllowed } from "../../lib/desktop/codevalancheAcpAuthPolicy.ts"
import { codevalancheAcpOptionsAvailable } from "../../lib/desktop/codevalancheDesktopAcpConfiguredConnections.ts"
import { createCodevalancheAcpEnvironment } from "../../lib/desktop/codevalancheAcpEnvironment.ts"
import { createCodevalancheDedicatedAgentEnvironment } from "../../lib/desktop/codevalancheDedicatedAgentEnvironment.ts"
import { assertCodevalancheDedicatedAgentExecutable } from "../../lib/desktop/codevalancheDedicatedAgentInstall.ts"
import { readCodevalancheRunModelChoice } from "../../lib/ai/codevalancheAgentDefaultChoice.ts"
import { codevalancheExternalAgentRoute } from "../../lib/desktop/codevalancheDedicatedAcpAgent.ts"

assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/acp-connections-node.json")
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-oracle-")))

const id = (n: number) => `cvconn_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const request = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`
const hash = "a".repeat(64)
const probe = (extra: Record<string, unknown> = {}) => ({ protocolVersion: 1, agentInfo: { name: "x", version: "1" }, agentCapabilities: { loadSession: true },
  authMethods: [], observedAt: 1, sessionCreated: true, ...extra })
const entry = (n: number, extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, requestId: request(n), agentId: "manual:agent", label: "  Agent  ", registryRevision: null,
  requestFingerprint: hash, connectionId: id(n), revision: 1, enabledForNewRuns: true, state: "initialized", detached: false,
  launch: { command: "/opt/agent", args: ["--acp"], environment: { MODE: "x" }, credentialConnectionId: null },
  installation: null, probe: probe(), error: null, ...extra })

const documents: Record<string, string> = {
  empty: JSON.stringify({ schemaVersion: 1, entries: [] }),
  one: JSON.stringify({ schemaVersion: 1, entries: [entry(1)], extra: { kept: true } }),
  several: JSON.stringify({ schemaVersion: 1, entries: [entry(1), entry(2, { detached: true, launch: null, probe: null, enabledForNewRuns: false }),
    entry(3, { agentId: "dedicated:grok-build", launch: { command: "/opt/grok", args: [], environment: {}, credentialConnectionId: null, dedicatedAgent: "grok-build" } })] }),
  passthrough_entry: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { futureField: [1, 2], launch: { command: "/opt/a", args: [], environment: {}, credentialConnectionId: null, future: 1 } })] }),
  detached_default: JSON.stringify({ schemaVersion: 1, entries: [(({ detached, ...rest }) => rest)(entry(1))] }),
  duplicate_connection: JSON.stringify({ schemaVersion: 1, entries: [entry(1), entry(1, { requestId: request(9) })] }),
  duplicate_request: JSON.stringify({ schemaVersion: 1, entries: [entry(1), entry(2, { requestId: request(1) })] }),
  wrong_schema: JSON.stringify({ schemaVersion: 2, entries: [] }),
  bad_agent: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { agentId: "other:x" })] }),
  bad_state: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { state: "ready" })] }),
  bad_revision: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { revision: 0 })] }),
  bad_connection_id: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { connectionId: "cvconn_nope" })] }),
  relative_command: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "agent", args: [], environment: {}, credentialConnectionId: null } })] }),
  credential_arg: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "/a", args: ["--api-key=abc"], environment: {}, credentialConnectionId: null } })] }),
  credential_value_arg: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "/a", args: ["x", "sk-abcdefghijklmnop"], environment: {}, credentialConnectionId: null } })] }),
  secret_env_name: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "/a", args: [], environment: { MY_TOKEN: "x" }, credentialConnectionId: null } })] }),
  missing_credential_field: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "/a", args: [], environment: {} } })] }),
  bad_provider: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { launch: { command: "/a", args: [], environment: {}, credentialConnectionId: id(7), credentialProviderId: "nope" } })] }),
  probe_bad_version: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { probe: probe({ protocolVersion: 2 }) })] }),
  probe_no_capabilities: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { probe: (({ agentCapabilities, ...rest }) => rest)(probe()) })] }),
  probe_bad_auth_method: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { probe: probe({ authMethods: [{ id: 1, name: null }] }) })] }),
  probe_auth_type: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { probe: probe({ authMethods: [{ id: "a", name: null, type: "agent" }, { id: "b", name: "B", type: null }, { id: "c", name: "C" }] }) })] }),
  bad_error_code: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { state: "failed", error: "Bad Code" })] }),
  failed_ok: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { state: "failed", error: "acp_initialize_failed" })] }),
  empty_label: JSON.stringify({ schemaVersion: 1, entries: [entry(1, { label: "   " })] }),
  not_json: "{",
  array: "[]",
}
const store: unknown[] = []
for (const [name, text] of Object.entries(documents)) {
  const profile = fs.mkdtempSync(path.join(tmp, "p-"))
  fs.writeFileSync(path.join(profile, "acp-connections.json"), text)
  let list: unknown = null, error: string | null = null
  try { list = createCodevalancheDesktopAcpConnections(profile).list() } catch (e) { error = (e as Error).message }
  store.push({ name, text, list, error })
}
// A file Node refuses to open: a symlink, a directory, a missing profile.
{
  const profile = fs.mkdtempSync(path.join(tmp, "p-"))
  fs.writeFileSync(path.join(profile, "real.json"), documents.one)
  fs.symlinkSync(path.join(profile, "real.json"), path.join(profile, "acp-connections.json"))
  let error: string | null = null
  try { createCodevalancheDesktopAcpConnections(profile).list() } catch (e) { error = (e as Error).message }
  store.push({ name: "symlink", text: null, list: null, error })
  const none = fs.mkdtempSync(path.join(tmp, "p-"))
  store.push({ name: "missing_file", text: null, list: createCodevalancheDesktopAcpConnections(none).list(), error: null })
}

// Policy.
const methods = [
  [], [{ id: "login", type: "terminal" }], [{ id: "login" }], [{ id: "login", type: "agent" }],
  [{ id: "grok.com", type: "agent" }], [{ id: "grok.com" }], [{ id: "grok.com", type: "terminal" }], [{ id: "xai.api_key", type: "agent" }], [{ id: "xai.api_key" }],
  [{ id: "opencode:oauth:openai:0", type: "oauth" }, { id: "opencode:oauth:openai:0", type: "oauth" }, { id: "opencode:oauth:github-copilot:31" }, { id: "opencode:oauth:openai:32", type: "oauth" }, { id: "opencode:oauth:other:1" }],
  [{ id: "sigit", type: "agent" }], [{ id: "none", type: "agent" }], [{ id: "none", type: "terminal" }], [{ id: "none" }, { id: "x" }],
] as { id: string; type?: string | null }[][]
const agents = ["registry:sigit", "registry:crow-cli", "registry:other", "manual:x", "dedicated:grok-build", "dedicated:kimi-code", "dedicated:opencode", "dedicated:pi", "dedicated:muse", "dedicated:cursor"]
const authentication: unknown[] = []
for (const agent of agents) for (const reported of methods) {
  const entryAllowed = codevalancheAcpAllowedAuthenticationMethods(agent, reported)
  const listless = codevalancheAcpAllowedAuthenticationMethods(agent)
  const permitted: Record<string, boolean> = {}
  for (const authenticated of [undefined, "login", "grok.com", "xai.api_key", "sigit", "none", "opencode:oauth:openai:0", "opencode:oauth:github-copilot:31"]) for (const provider of [undefined, "grok"]) {
    permitted[`${authenticated ?? "-"}|${provider ?? "-"}`] = codevalancheAcpAuthenticationPermitted(agent, reported, authenticated, provider)
  }
  authentication.push({ agent, reported, allowed: entryAllowed, listless, permitted })
}
const pins = {
  "grok-build": { version: "1.0.62", source: "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-win32-x64-1.0.62.tgz", publisherManifest: "https://registry.npmjs.org/@xai-official%2Fgrok-win32-x64/1.0.62", algorithm: "sha512", hex: "cb4dd1815c20d77ae35cf4cf56ba0398028ff47fa024afb6302f3126034a470f5a577c12e1e10ca961f7914cb1c81c3ddf39403ef0d60a048d9838358f577663" },
  kimi: { version: "2.3.0", source: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip", publisherManifest: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip.sha256", algorithm: "sha256", hex: "12ea32ea0cc0f878628c6dc64d007df5ec4f24abb5563136946007e4b7b02dff" },
}
const good = (agentId: string, pin: typeof pins["grok-build"]) => ({ agentId, version: pin.version, source: pin.source, publisherManifest: pin.publisherManifest,
  checksum: { algorithm: pin.algorithm, hex: pin.hex }, integrity: "verified_publisher_checksum" })
const installations: [string, string, unknown][] = [
  ["dedicated:grok-build", "grok_ok", good("grok-build", pins["grok-build"])],
  ["dedicated:grok-build", "grok_wrong_version", { ...good("grok-build", pins["grok-build"]), version: "9" }],
  ["dedicated:grok-build", "grok_no_integrity", { ...good("grok-build", pins["grok-build"]), integrity: "package_manager_source" }],
  ["dedicated:grok-build", "grok_wrong_hex", { ...good("grok-build", pins["grok-build"]), checksum: { algorithm: "sha512", hex: "0" } }],
  ["dedicated:grok-build", "grok_null", null],
  ["dedicated:kimi-code", "kimi_ok", good("kimi-code", pins.kimi)],
  ["dedicated:kimi-code", "kimi_as_grok", good("grok-build", pins["grok-build"])],
  ["dedicated:pi", "pi_ok", { agentId: "pi", version: "1.3.0", source: "@earendil-works/pi-coding-agent@1.3.0", distribution: "npx", installScripts: "disabled" }],
  ["dedicated:pi", "pi_scripts", { agentId: "pi", version: "1.3.0", source: "@earendil-works/pi-coding-agent@1.3.0", distribution: "npx", installScripts: "package_manager" }],
  ["dedicated:unknown", "unknown_agent", good("grok-build", pins["grok-build"])],
  ["registry:a", "registry_binary", { integrity: "verified_publisher_checksum" }],
  ["registry:a", "registry_npx", { distribution: "npx" }],
  ["registry:a", "registry_uvx", { distribution: "uvx" }],
  ["registry:a", "registry_none", null],
  ["registry:a", "registry_package_source", { integrity: "package_manager_source" }],
  ["manual:a", "manual_none", null],
]
const artifacts = installations.map(([agent, name, installation]) => ({ agent, name, installation, allowed: codevalancheAcpInstalledArtifactAllowed(agent, installation as Record<string, unknown> | null) }))

// Observed options (modes).
const rowFor = (agentId: string, probeExtra: Record<string, unknown>, state = "initialized") => ({ ...entry(1, { agentId, state, probe: probe(probeExtra) }) })
const modeCases: [string, Record<string, unknown>, string][] = [
  ["legacy_modes", { modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "code", name: "Code" }, { id: "ask", name: "Again" }, { id: "", name: "Empty" }, { id: "x", name: " padded " }] } }, "initialized"],
  ["modern_modes", { configOptions: [{ id: "m", category: "mode", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { group: "g", options: [{ value: "b", name: "B" }] }] }] }, "initialized"],
  ["modern_wins_over_legacy", { configOptions: [{ id: "m", category: "mode", type: "select", options: [{ value: "a", name: "A" }] }], modes: { availableModes: [{ id: "legacy", name: "L" }] } }, "initialized"],
  ["modern_not_select", { configOptions: [{ id: "m", category: "mode", type: "boolean", options: [{ value: "a", name: "A" }] }] }, "initialized"],
  ["no_modes", {}, "initialized"],
  ["not_initialized", { modes: { availableModes: [{ id: "ask", name: "Ask" }] } }, "failed"],
  ["session_not_created", { sessionCreated: false, modes: { availableModes: [{ id: "ask", name: "Ask" }] } }, "initialized"],
]
const options: unknown[] = []
for (const [name, extra, state] of modeCases) for (const agentId of ["manual:a", "dedicated:pi", "dedicated:opencode"]) {
  const results: Record<string, boolean> = {}
  for (const [label, value] of Object.entries({ none: {}, ask: { modeId: "ask" }, a: { modeId: "a" }, b: { modeId: "b" }, legacy: { modeId: "legacy" }, other: { other: 1 }, number: { modeId: 1 } })) {
    results[label] = codevalancheAcpOptionsAvailable(rowFor(agentId, extra, state) as never, value)
  }
  options.push({ name, agentId, state, probe: extra, results })
}

// Child environment.
const source = { PATH: "/usr/bin", HOME: "/home/real", LANG: "C", GITHUB_TOKEN: "ghp_secret", AWS_ACCESS_KEY_ID: "a", NPM_TOKEN: "n", MY_API_KEY: "k", OPENAI_API_KEY: "o",
  OPENAI_BASE_URL: "http://x", KIMI_API_KEY: "k", PI_X: "1", CURSOR_Y: "1", NODE_COMPILE_CACHE: "/c", CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/profile",
  CREATOR_X: "1", NODE_OPTIONS: "--x", ELECTRON_RUN_AS_NODE: "1", NEXT_PRIVATE_X: "1", NODE_ENV: "production", AZURE_CLIENT_SECRET: "z", AZURE_REGION: "west",
  CLAUDE_CONFIG_DIR: "/c", TEMP: "/t", DATABASE_URL: "postgres://x", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: JSON.stringify({ v: 1, added: ["OPENAI_API_KEY", "NODE_ENV"], original: {} }) }
const home = "/profile/acp-homes/" + id(1)
const environment: unknown[] = []
const generic = (overrides: Record<string, string>) => { try { return { env: createCodevalancheAcpEnvironment({ source, home, overrides, platform: "linux" }) } } catch (e) { return { error: (e as Error).message } } }
for (const [name, overrides] of Object.entries({ none: {}, mode: { MODE: "fast", PATH: "/custom" }, forbidden: { CLAUDE_CONFIG_DIR: "/x" }, profile: { HOME: "/x" }, own: { CODEVALANCHE_X: "1" }, node_options: { NODE_OPTIONS: "x" },
  bad_name: { "1X": "x" }, nul: { X: "a\0b" } })) environment.push({ kind: "generic", name, overrides, ...generic(overrides) })
for (const [agent, native] of [["cursor", undefined], ["grok-build", undefined], ["pi", undefined], ["muse", undefined], ["kimi-code", undefined], ["opencode", "openai"], ["opencode", "github-copilot"], ["opencode", "other"], ["opencode", undefined], ["nope", undefined]] as const) {
  let value: unknown
  try { value = { env: createCodevalancheDedicatedAgentEnvironment({ agentId: agent, home, source: Object.fromEntries(Object.entries(source).filter(([k]) => !/^(?:CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA)$/.test(k) || true)), nativeProviderId: native }) } } catch (e) { value = { error: (e as Error).message } }
  environment.push({ kind: "dedicated", agent, native: native ?? null, ...(value as object) })
}
// Same sources with Windows-style names are covered by the platform flag in the Rust helpers.

// Run choices.
const choiceValues: [string, unknown][] = [
  ["default", { kind: "agent_default", connectionId: id(1), driverId: "acp", harnessId: "acp" }],
  ["default_options", { kind: "agent_default", connectionId: id(1), driverId: "acp", harnessId: "acp", options: { modeId: "ask" } }],
  ["default_extra_field", { kind: "agent_default", connectionId: id(1), driverId: "acp", harnessId: "acp", model: "x" }],
  ["default_other_driver", { kind: "agent_default", connectionId: id(1), driverId: "codex", harnessId: "codex" }],
  ["default_mismatched_harness_connection", { kind: "agent_default", connectionId: id(1), driverId: "acp", harnessId: "acp", harnessConnectionId: id(2) }],
  ["default_bad_revision", { kind: "agent_default", connectionId: id(1), driverId: "acp", harnessId: "acp", configurationRevision: 0 }],
  ["exact", { connectionId: id(1), driverId: "acp", modelId: "m1", harnessId: "acp" }],
  ["exact_no_harness", { connectionId: id(1), driverId: "acp", modelId: "m1" }],
  ["exact_options", { connectionId: id(1), driverId: "acp", modelId: "m1", harnessId: "acp", options: { modeId: "ask" } }],
  ["exact_auto", { connectionId: id(1), driverId: "acp", modelId: "Auto", harnessId: "acp" }],
  ["exact_default_sentinel", { connectionId: id(1), driverId: "acp", modelId: "codevalanche-harness-default", harnessId: "acp" }],
  ["exact_other_harness", { connectionId: id(1), driverId: "acp", modelId: "m", harnessId: "codex" }],
  ["exact_extra", { connectionId: id(1), driverId: "acp", modelId: "m", harnessId: "acp", extra: 1 }],
  ["exact_empty_model", { connectionId: id(1), driverId: "acp", modelId: "", harnessId: "acp" }],
  ["null", null],
  ["string", "x"],
]
const choices = choiceValues.map(([name, value]) => {
  const read = readCodevalancheRunModelChoice(value)
  return { name, value, kind: read.kind, choice: read.kind === "resolved" ? read.choice : null }
})

// Executable re-verification.
const profile = fs.mkdtempSync(path.join(tmp, "verify-"))
const installs = path.join(profile, "acp-installs")
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex")
const verify: unknown[] = []
async function check(name: string, layout: Record<string, string>, make: (dir: string) => { command: string; args?: string[]; installation: Record<string, unknown> | null }) {
  const dir = path.join(installs, name)
  for (const [file, content] of Object.entries(layout)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), content) }
  const input = make(dir)
  let error: string | null = null
  try { await assertCodevalancheDedicatedAgentExecutable({ profileRoot: profile, command: input.command, args: input.args, installation: input.installation }) } catch (e) { error = (e as Error).message }
  verify.push({ name, layout, template: { command: input.command.replaceAll(dir, "$DIR"), args: (input.args ?? []).map(a => a.replaceAll(dir, "$DIR")), installation: JSON.parse(JSON.stringify(input.installation).replaceAll(dir, "$DIR")) }, error })
}
await check("binary_ok", { "agent.bin": "bytes" }, dir => ({ command: path.join(dir, "agent.bin"), installation: { command: path.join(dir, "agent.bin"), executableSha256: sha("bytes") } }))
await check("binary_changed", { "agent.bin": "other" }, dir => ({ command: path.join(dir, "agent.bin"), installation: { command: path.join(dir, "agent.bin"), executableSha256: sha("bytes") } }))
await check("binary_command_differs", { "agent.bin": "bytes" }, dir => ({ command: path.join(dir, "agent.bin"), installation: { command: path.join(dir, "elsewhere"), executableSha256: sha("bytes") } }))
await check("binary_no_hash", { "agent.bin": "bytes" }, dir => ({ command: path.join(dir, "agent.bin"), installation: { command: path.join(dir, "agent.bin") } }))
await check("binary_bad_hash", { "agent.bin": "bytes" }, dir => ({ command: path.join(dir, "agent.bin"), installation: { command: path.join(dir, "agent.bin"), executableSha256: "ABC" } }))
await check("binary_null_installation", { "agent.bin": "bytes" }, dir => ({ command: path.join(dir, "agent.bin"), installation: null }))
await check("binary_missing", {}, dir => ({ command: path.join(dir, "gone.bin"), installation: { command: path.join(dir, "gone.bin"), executableSha256: sha("bytes") } }))
await check("npx_ok", { "node_modules/x/cli.js": "script" }, dir => ({ command: process.execPath, args: [path.join(dir, "node_modules/x/cli.js"), "--mode"],
  installation: { distribution: "npx", command: process.execPath, args: [path.join(dir, "node_modules/x/cli.js"), "--mode"], executableSha256: sha("script") } }))
await check("npx_script_differs", { "node_modules/x/cli.js": "script" }, dir => ({ command: process.execPath, args: [path.join(dir, "node_modules/x/cli.js")],
  installation: { distribution: "npx", command: process.execPath, args: [path.join(dir, "node_modules/x/other.js")], executableSha256: sha("script") } }))
await check("npx_no_args", { "node_modules/x/cli.js": "script" }, dir => ({ command: process.execPath, args: [],
  installation: { distribution: "npx", command: process.execPath, args: [], executableSha256: sha("script") } }))
await check("uvx_ok", { "bin/tool": "tool" }, dir => ({ command: path.join(dir, "bin/tool"), args: ["--acp"], installation: { distribution: "uvx", command: path.join(dir, "bin/tool"), executableSha256: sha("tool") } }))
await check("outside_root", {}, () => {
  const file = path.join(profile, "outside.bin"); fs.writeFileSync(file, "bytes")
  return { command: file, installation: { command: file, executableSha256: sha("bytes") } }
})
{
  const dir = path.join(installs, "symlinked"); fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "real.bin"), "bytes"); fs.symlinkSync(path.join(dir, "real.bin"), path.join(dir, "link.bin"))
  const command = path.join(dir, "link.bin")
  let error: string | null = null
  try { await assertCodevalancheDedicatedAgentExecutable({ profileRoot: profile, command, installation: { command, executableSha256: sha("bytes") } }) } catch (e) { error = (e as Error).message }
  verify.push({ name: "symlink", layout: { "real.bin": "bytes" }, symlink: "link.bin", template: { command: "$DIR/link.bin", args: [], installation: { command: "$DIR/link.bin", executableSha256: sha("bytes") } }, error })
}

// The conversation's session binding (`prepareCodevalancheDedicatedSession`
// needs the kernel host, so the formula is restated here; the record layout
// is read back by the same Node function in the app).
const binding = (scope: { workspaceId: string; conversationId: string; workspaceRoot: string; connectionId: string; actor: { id: string; kind: string }; accountId: string | null }) =>
  createHash("sha256").update(JSON.stringify(["codevalanche-dedicated-native/v1", scope.workspaceId, scope.conversationId, path.resolve(scope.workspaceRoot),
    scope.connectionId, "acp", scope.actor.kind, scope.actor.id, scope.accountId])).digest("hex")
const sessions = [
  { workspaceId: "ws1", conversationId: "c1", workspaceRoot: "/work/a/../b", connectionId: id(1), actor: { id: "u1", kind: "local_user" }, accountId: null },
  { workspaceId: "ws1", conversationId: "c1", workspaceRoot: "/work/b", connectionId: id(1), actor: { id: "u1", kind: "local_user" }, accountId: "acct" },
].map(scope => ({ scope, binding: binding(scope) }))

const routes = agents.map(agent => ({ agent, route: codevalancheExternalAgentRoute(agent) }))
fs.writeFileSync(out, JSON.stringify({ store, authentication, artifacts, options, environment, choices, verify, sessions, routes, ids: { connection: id(1) } }, null, 2) + "\n")
fs.rmSync(tmp, { recursive: true, force: true })
console.log("acp-connections-node.json:", store.length, "documents,", authentication.length, "auth rows,", environment.length, "environments,", verify.length, "verifications")
