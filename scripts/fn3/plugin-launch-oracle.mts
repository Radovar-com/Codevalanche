// Runs the incumbent's plugin launch (`prepareCodevalancheDesktopPluginLaunchArgs`,
// reached by both CLI providers through `readPluginLaunchArgs`) on synthetic
// registry documents and records, per case: the launch plan, the extra launch
// arguments (Claude) or app-server arguments and thread config (Codex), the
// per-run Claude `mcp.json`, the private MCP broker configs a Codex secret row
// is routed through (N1), the connected-service counts and the trace line.
// Also records the codex home `mcp_servers` keys reader, the MCP startup
// problem readers and the timeline sentences. Every secret is synthetic.
//
//   node scripts/fn3/plugin-launch-oracle.mts
//     -> tests/fixtures/fn3-agent-runtime/plugin-launch-node.json
import "../../tests/_helpers/codevalancheTestSandboxIsolate.mts"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  prepareCodevalancheDesktopPluginLaunchArgs,
  listCodevalancheDesktopPluginLaunchServerNames,
  summarizeCodevalancheDesktopPluginLaunchForTrace,
  readCodevalancheDesktopClaudeMcpStartupProblems,
  readCodevalancheDesktopCodexMcpStartupProblem,
  describeCodevalancheDesktopPluginMcpStartupProblems,
} from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import {
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
  normalizeCodevalancheDesktopPluginRegistryDocument,
  readCodevalancheDesktopCodexHomeMcpServerKeys,
  buildCodevalancheDesktopPluginCodexThreadConfig,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fn3-plugin-launch-oracle-")))
const privateRoot = path.join(root, "harness-private")
fs.mkdirSync(privateRoot, { recursive: true, mode: 0o700 })

// The broker's inherited names come from THIS process's environment: pin it.
for (const key of Object.keys(process.env)) if (["HOME", "TMPDIR", "LANG", "LC_ALL"].includes(key.toUpperCase())) delete process.env[key]
process.env.HOME = "/home/synthetic"
process.env.LANG = "C.UTF-8"
const brokerEnv = { HOME: "/home/synthetic", LANG: "C.UTF-8", PATH: process.env.PATH ?? "" }

const SECRET = (n: number) => `synthetic-secret-${String(n).padStart(4, "0")}`
const doc = (entries: unknown[], extra: Record<string, unknown> = {}) =>
  ({ format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT, entries, ...extra })

const stdio = (id: string, name: string, env: Record<string, string> = {}, more: Record<string, unknown> = {}) =>
  ({ id, kind: "mcp", name, origin: "user", enabled: true, mcp: { type: "stdio", command: "/opt/tools/mcp", args: ["--serve", name], env }, ...more })
const http = (id: string, name: string, headers: Record<string, string> = {}, more: Record<string, unknown> = {}) =>
  ({ id, kind: "mcp", name, origin: "user", enabled: true, mcp: { type: "http", url: `https://mcp.example.test/${encodeURIComponent(name)}`, headers }, ...more })

type Case = {
  name: string
  harness: "claude-code" | "codex"
  document: unknown
  workspaceId?: string | null
  workspaceRoot?: string | null
  privateRoot?: boolean
  codexHomeToml?: string | null
  policyRefusal?: string
  connectors?: { headersByEntryId: Record<string, Record<string, string>>; connected: number; needsSignIn: number; unavailable: number } | "throws"
}

const mixed = [
  stdio("mcp:user:tools", "Local tools", { GITHUB_TOKEN: SECRET(1) }),
  http("mcp:user:hosted", "Hosted", { Authorization: `Bearer ${SECRET(2)}`, "X-Team": SECRET(3) }),
  stdio("mcp:user:plain", "Plain server"),
  http("mcp:user:open", "Open http"),
  { id: "plugin:user:skills", kind: "plugin", name: "Skills", origin: "user", enabled: true, pluginDir: "/opt/plugins/skills" },
  { id: "plugin:user:managed", kind: "plugin", name: "Managed dir", origin: "user", enabled: true, pluginDir: "/opt/plugins/m", harnessManaged: true },
  stdio("mcp:user:off", "Disabled one", { TOKEN: SECRET(4) }, { enabled: false }),
]

const cases: Case[] = [
  { name: "claude-empty", harness: "claude-code", document: doc([]), privateRoot: true },
  { name: "codex-empty", harness: "codex", document: doc([]), privateRoot: true },
  { name: "claude-mixed", harness: "claude-code", document: doc(mixed), privateRoot: true, workspaceId: "ws_a" },
  { name: "codex-mixed", harness: "codex", document: doc(mixed), privateRoot: true, workspaceId: "ws_a" },
  { name: "claude-mixed-no-private-root", harness: "claude-code", document: doc(mixed), privateRoot: false, connectors: { headersByEntryId: { "mcp:user:open": { Authorization: `Bearer ${SECRET(9)}` } }, connected: 1, needsSignIn: 0, unavailable: 0 } },
  { name: "claude-strict-authority", harness: "claude-code", document: doc([
    stdio("mcp:claude-code:gh", "gh", { GH: SECRET(5) }, { origin: "claude-code", nativeKey: "gh" }),
    stdio("mcp:claude-code:off", "off", {}, { origin: "claude-code", nativeKey: "off", enabled: false }),
    stdio("mcp:user:gh", "gh"),
  ], { claudeMcpAuthority: true }), privateRoot: true },
  { name: "claude-harness-managed-without-authority", harness: "claude-code", document: doc([
    stdio("mcp:claude-code:off", "off", {}, { origin: "claude-code", nativeKey: "off", enabled: false }),
    stdio("mcp:codex:cx", "cx", {}, { origin: "codex", nativeKey: "cx", enabled: false }),
    { id: "skill:claude-code:helper@market", kind: "plugin", name: "helper", origin: "claude-code", enabled: false, harnessManaged: true },
    { id: "skill:claude-code:on@market", kind: "plugin", name: "on", origin: "claude-code", enabled: true, harnessManaged: true },
  ]), privateRoot: true },
  { name: "claude-name-allocation", harness: "claude-code", document: doc([
    stdio("mcp:user:a1", "dup"), stdio("mcp:user:a2", "dup"), stdio("mcp:user:a3", "  dup  "),
    stdio("mcp:claude-code:dup_2", "dup_2", {}, { origin: "claude-code", nativeKey: "dup_2" }),
    http("mcp:catalog:figma", "Figma", {}, { origin: "catalog", catalogId: "figma" }),
    http("mcp:catalog:linear", "Linear", {}, { origin: "catalog", catalogId: "linear" }),
    stdio("mcp:user:n42", "42"), stdio("mcp:user:n7", "7"), stdio("mcp:user:n07", "07"),
    { id: "mcp:user:sse", kind: "mcp", name: "Legacy sse", origin: "user", enabled: true, mcp: { type: "sse", url: "https://mcp.example.test/sse", headers: { "X-B": SECRET(30), "X-A": SECRET(31) } } },
  ]), privateRoot: true },
  { name: "codex-name-allocation", harness: "codex", document: doc([
    stdio("mcp:user:b1", "My Tools!"), stdio("mcp:user:b2", "My Tools?"), stdio("mcp:user:b3", "Ünïcødé"),
    stdio("mcp:codex:My_Tools_", "My_Tools_", {}, { origin: "codex", nativeKey: "My_Tools_" }),
    http("mcp:catalog:figma", "Figma", {}, { origin: "catalog", catalogId: "figma" }),
  ]), privateRoot: true },
  { name: "codex-env-refusals", harness: "codex", document: doc([
    stdio("mcp:user:r1", "invalid", { "BAD-KEY": SECRET(10) }),
    stdio("mcp:user:r2", "reserved", { openai_api_key: SECRET(11) }),
    stdio("mcp:user:r3", "prefixed", { CODEVALANCHE_X: SECRET(12) }),
    stdio("mcp:user:r4", "first", { SHARED: SECRET(13), OTHER: SECRET(14) }),
    stdio("mcp:user:r5", "conflict", { shared: SECRET(15) }),
    stdio("mcp:user:r6", "same", { SHARED: SECRET(13) }),
  ]), privateRoot: true },
  { name: "codex-native-keys-and-home", harness: "codex", codexHomeToml: [
    "[mcp_servers.known]", "command = \"x\"", "[mcp_servers.\"dotted.key\"]", "command = \"y\"",
    "[mcp_servers.other]", "url = \"https://a.test\"", "[plugins.\"p@m\"]", "enabled = true",
  ].join("\n"), document: doc([
    stdio("mcp:codex:known", "known", {}, { origin: "codex", nativeKey: "known", enabled: false }),
    stdio("mcp:codex:absent", "absent", {}, { origin: "codex", nativeKey: "absent", enabled: false }),
    stdio("mcp:codex:dotted.key", "dotted", {}, { origin: "codex", nativeKey: "dotted.key", enabled: false }),
    stdio("mcp:codex:dotted.on", "dotted on", {}, { origin: "codex", nativeKey: "dotted.on" }),
    stdio("mcp:codex:other", "other", { K: SECRET(16) }, { origin: "codex", nativeKey: "other" }),
    { id: "skill:codex:p@m", kind: "plugin", name: "p", origin: "codex", enabled: false, harnessManaged: true },
    { id: "skill:codex:q.r@m", kind: "plugin", name: "q", origin: "codex", enabled: false, harnessManaged: true },
    { id: "skill:codex:on@m", kind: "plugin", name: "on", origin: "codex", enabled: true, harnessManaged: true },
  ]), privateRoot: true },
  { name: "codex-native-keys-unknown-home", harness: "codex", codexHomeToml: null, document: doc([
    stdio("mcp:codex:known", "known", {}, { origin: "codex", nativeKey: "known", enabled: false }),
    stdio("mcp:codex:absent", "absent", {}, { origin: "codex", nativeKey: "absent", enabled: false }),
  ]), privateRoot: true },
  { name: "workspace-overrides", harness: "claude-code", workspaceId: "ws_b", document: doc([
    stdio("mcp:user:w1", "on globally"), stdio("mcp:user:w2", "off globally", {}, { enabled: false }),
  ], { workspaceOverrides: { ws_b: { "mcp:user:w1": false, "mcp:user:w2": true }, ws_c: { "mcp:user:w1": false } } }), privateRoot: true },
  { name: "workspace-overrides-codex", harness: "codex", workspaceId: "ws_b", document: doc([
    stdio("mcp:user:w1", "on globally"), stdio("mcp:user:w2", "off globally", {}, { enabled: false }),
  ], { workspaceOverrides: { ws_b: { "mcp:user:w1": false, "mcp:user:w2": true } } }), privateRoot: true },
  { name: "project-scope-inside", harness: "claude-code", workspaceRoot: "/work/project/child", document: doc([
    stdio("mcp:claude-code:proj", "proj", {}, { origin: "claude-code", nativeKey: "proj", projectPath: "/work/project" }),
    stdio("mcp:claude-code:else", "else", {}, { origin: "claude-code", nativeKey: "else", projectPath: "/work/elsewhere" }),
    stdio("mcp:user:global", "global"),
  ]), privateRoot: true },
  { name: "project-scope-no-root", harness: "claude-code", workspaceRoot: null, document: doc([
    stdio("mcp:claude-code:proj", "proj", {}, { origin: "claude-code", nativeKey: "proj", projectPath: "/work/project" }),
    stdio("mcp:user:global", "global"),
  ]), privateRoot: true },
  { name: "harness-filter", harness: "codex", document: doc([
    stdio("mcp:user:claude-only", "claude only", {}, { harnesses: ["claude-code"] }),
    stdio("mcp:user:codex-only", "codex only", {}, { harnesses: ["codex"] }),
  ]), privateRoot: true },
  { name: "policy-refusal-claude", harness: "claude-code", document: doc(mixed), privateRoot: true, policyRefusal: "plugin_policy_unreadable" },
  { name: "policy-refusal-codex", harness: "codex", document: doc(mixed), privateRoot: true, policyRefusal: "plugin_policy_unreadable" },
  { name: "connectors-claude", harness: "claude-code", privateRoot: true, document: doc([
    http("mcp:catalog:notion", "Notion", { authorization: "Bearer stale", "X-Keep": "keep" }, { origin: "catalog", catalogId: "notion" }),
  ]), connectors: { headersByEntryId: { "mcp:catalog:notion": { Authorization: `Bearer ${SECRET(20)}` } }, connected: 1, needsSignIn: 2, unavailable: 1 } },
  { name: "connectors-codex", harness: "codex", privateRoot: true, document: doc([
    http("mcp:catalog:notion", "Notion", {}, { origin: "catalog", catalogId: "notion" }),
    stdio("mcp:user:not-http", "stdio row"),
  ]), connectors: { headersByEntryId: { "mcp:catalog:notion": { Authorization: `Bearer ${SECRET(21)}` }, "mcp:user:not-http": { Authorization: "Bearer never" } }, connected: 1, needsSignIn: 0, unavailable: 0 } },
  { name: "connectors-throw", harness: "codex", privateRoot: true, document: doc([http("mcp:catalog:notion", "Notion", {}, { origin: "catalog", catalogId: "notion" })]), connectors: "throws" },
]

const rel = (value: string) => value.split(root).join("<root>")
const normalizePaths = (value: string) => rel(value)
  .replace(/codevalanche-plugins-\d+-[0-9a-f-]{36}/gu, "codevalanche-plugins-<pid>-<uuid>")
  .replace(/\.codevalanche-mcp-[0-9a-f-]{36}/gu, ".codevalanche-mcp-<uuid>")
  .replace(/\/[0-9a-f-]{36}\.json/gu, "/<uuid>.json")
  .split(process.execPath).join("<node>")
const deep = (value: unknown): unknown => typeof value === "string" ? normalizePaths(value)
  : Array.isArray(value) ? value.map(deep)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [normalizePaths(k), deep(v)])) : value

const out: unknown[] = []
for (const item of cases) {
  const normalized = normalizeCodevalancheDesktopPluginRegistryDocument(item.document)
  const tmpDir = item.privateRoot ? privateRoot : undefined
  const codexHome = item.harness === "codex" ? path.join(root, "codex-home") : undefined
  const launch = await prepareCodevalancheDesktopPluginLaunchArgs({
    harness: item.harness,
    workspaceId: item.workspaceId ?? null,
    workspaceRoot: item.workspaceRoot ?? null,
    ...(tmpDir ? { tmpDir } : {}),
    ...(codexHome ? { codexHome } : {}),
    ...(item.policyRefusal
      ? { managedSnapshot: { document: normalized, policyRefusal: item.policyRefusal } as never }
      : { document: normalized }),
    readCodexHomeText: async () => item.codexHomeToml ?? null,
    resolveConnectorCredentials: async () => {
      if (item.connectors === "throws") throw new Error("synthetic")
      return item.connectors ?? { headersByEntryId: {}, connected: 0, needsSignIn: 0, unavailable: 0 }
    },
  })
  // What the Claude CLI reads, and what each Codex broker reads.
  let mcpJson: unknown = null
  const at = launch.extraArgs.indexOf("--mcp-config")
  if (at >= 0) {
    const file = launch.extraArgs[at + 1]!
    const stat = fs.statSync(file)
    mcpJson = { text: fs.readFileSync(file, "utf8"), mode: (stat.mode & 0o777).toString(8),
      owner: JSON.parse(fs.readFileSync(path.join(path.dirname(file), "owner.json"), "utf8")) }
    mcpJson = deep(mcpJson)
    ;(mcpJson as any).owner = { v: (mcpJson as any).owner.v, pidIsProcess: true, idIsDirectory: true }
  }
  const brokers: Record<string, unknown> = {}
  for (const override of launch.plan.codexConfigOverrides) {
    const match = /^mcp_servers\.(.+)\.args=(.*)$/u.exec(override)
    if (!match) continue
    const args = JSON.parse(match[2]!) as string[]
    if (args.length !== 2 || !args[0]!.endsWith("broker.cjs")) continue
    const config = JSON.parse(fs.readFileSync(args[1]!, "utf8"))
    const stat = fs.statSync(args[1]!)
    if (config.sdk) config.sdk = Object.keys(config.sdk)
    brokers[match[1]!] = { config, mode: (stat.mode & 0o777).toString(8), brokerMode: (fs.statSync(args[0]!).mode & 0o777).toString(8) }
  }
  const record = {
    name: item.name,
    input: { harness: item.harness, workspaceId: item.workspaceId ?? null, workspaceRoot: item.workspaceRoot ?? null,
      privateRoot: Boolean(item.privateRoot), codexHomeToml: item.codexHomeToml ?? null, policyRefusal: item.policyRefusal ?? null,
      connectors: item.connectors ?? null, document: item.document },
    normalized,
    plan: deep(launch.plan),
    threadConfig: deep(buildCodevalancheDesktopPluginCodexThreadConfig(launch.plan)),
    extraArgs: deep(launch.extraArgs),
    serverNames: listCodevalancheDesktopPluginLaunchServerNames(launch),
    trace: summarizeCodevalancheDesktopPluginLaunchForTrace({ harness: item.harness, launch }),
    connectors: launch.connectors ?? null,
    mcpJson,
    brokers: deep(brokers),
  }
  await launch.cleanup()
  // After cleanup nothing of the run is left in the private root.
  ;(record as any).leftAfterCleanup = fs.readdirSync(privateRoot).filter(name => name.startsWith("codevalanche-plugins-") || name.startsWith(".codevalanche-mcp-"))
  out.push(record)
}

const tomlCases = [
  "", "[mcp_servers.a]\ncommand = \"x\"\n[mcp_servers.b.env]\nK = \"v\"\n",
  "[mcp_servers]\nc = { command = \"x\" }\nd = \"not a table\"\n",
  "mcp_servers.e.command = \"x\"\n[mcp_servers.\"f g\"]\nurl = \"https://x\"\n",
  "[[mcp_servers.h]]\ncommand = \"x\"\n", "[mcp_servers.i]\ncommand = \n[mcp_servers.j]\ncommand = \"ok\"\n",
  "[other.mcp_servers.k]\n[mcp_servers.'l.m']\n",
]
const homeKeys: unknown[] = []
for (const text of tomlCases) {
  const keys = await readCodevalancheDesktopCodexHomeMcpServerKeys({ codexHome: "/synthetic", readText: async () => text })
  homeKeys.push({ text, keys: [...keys] })
}
homeKeys.push({ text: null, keys: [...await readCodevalancheDesktopCodexHomeMcpServerKeys({ codexHome: "/synthetic", readText: async () => null })] })

const names = ["alpha", "beta", "gamma"]
const claudeStartup = [
  [{ name: "alpha", status: "failed" }, { name: "beta", status: "needs-auth" }, { name: "zeta", status: "failed" }, { name: "gamma", status: "connected" }],
  [{ name: "alpha", status: "failed" }, { name: "beta", status: "failed" }, { name: "gamma", status: "needs-auth" }],
  [null, 3, { name: 4, status: "failed" }, { status: "failed" }], "not an array", [],
].map(servers => {
  const problems = readCodevalancheDesktopClaudeMcpStartupProblems(servers, names)
  return { servers, names, problems, sentence: describeCodevalancheDesktopPluginMcpStartupProblems(problems) }
})
claudeStartup.push({ servers: [{ name: "alpha", status: "failed" }], names: [], problems: readCodevalancheDesktopClaudeMcpStartupProblems([{ name: "alpha", status: "failed" }], []), sentence: null })
const codexStartup = [
  { threadId: "t", name: "alpha", status: "failed", error: "x", failureReason: null },
  { name: "beta", status: "failed", failureReason: "reauthenticationRequired" },
  { name: "gamma", status: "starting", failureReason: "reauthenticationRequired" },
  { name: "alpha", status: "ready" }, { name: "zeta", status: "failed" }, null, "x", { name: 1, status: "failed" },
].map(params => {
  const problem = readCodevalancheDesktopCodexMcpStartupProblem(params, names)
  return { params, names, problem, sentence: problem ? describeCodevalancheDesktopPluginMcpStartupProblems([problem]) : null }
})
const sentences = [
  [], [{ name: "a", problem: "failed" }], [{ name: "a", problem: "needs_sign_in" }],
  [{ name: "a", problem: "failed" }, { name: "b", problem: "failed" }, { name: "c", problem: "needs_sign_in" }, { name: "d", problem: "needs_sign_in" }],
].map(problems => ({ problems, sentence: describeCodevalancheDesktopPluginMcpStartupProblems(problems as never) }))

const file = path.join(import.meta.dirname, "../../tests/fixtures/fn3-agent-runtime/plugin-launch-node.json")
fs.writeFileSync(file, `${JSON.stringify({ about: "scripts/fn3/plugin-launch-oracle.mts", brokerEnv: { ...brokerEnv, PATH: "<PATH>" }, platform: process.platform, cases: out, homeKeys, claudeStartup, codexStartup, sentences }, null, 2)}\n`)
fs.rmSync(root, { recursive: true, force: true })
console.log(`wrote ${out.length} launch cases, ${homeKeys.length} home-key cases`)
