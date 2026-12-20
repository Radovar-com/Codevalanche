/**
 * Runtime side of the plugin registry: reads the persisted registry once per
 * run, writes the per-run Claude `mcp.json` when servers are enabled and hands
 * the harness providers the exact extra launch arguments.
 *
 * Fail-open by design: a missing or unreadable registry adds nothing to the
 * launch, so a run without plugins keeps the argv it had before this seam.
 */

import { rm } from "node:fs/promises"
import { writeScratchFile } from "../../../desktop/bridge/durable-file-io.mjs"
import os from "node:os"
import path from "node:path"
import { prepareCodevalancheDesktopPluginRunDirectory } from "./codevalancheDesktopPluginRunFiles.ts"
import { prepareCodevalancheHarnessMcpPrivateLaunch } from "../codevalancheHarnessMcpPrivateLaunch.ts"

import {
  CODEVALANCHE_CONNECTOR_NO_LAUNCH_CREDENTIALS,
  applyCodevalancheConnectorCredentialsToDocument,
  resolveCodevalancheConnectorLaunchCredentials,
  type CodevalancheConnectorLaunchCredentials,
} from "../codevalancheDesktopConnectorService.ts"
import {
  buildCodevalancheDesktopPluginClaudeCliArgs,
  buildCodevalancheDesktopPluginClaudeMcpConfigDocument,
  buildCodevalancheDesktopPluginCodexAppServerArgs,
  projectCodevalancheDesktopPluginLaunch,
  readCodevalancheDesktopCodexHomeMcpServerKeys,
  readCodevalancheDesktopPluginRegistry,
  type CodevalancheDesktopPluginLaunchPlan,
  type CodevalancheDesktopPluginPolicyRefusal,
  type CodevalancheDesktopPluginRegistryDocument,
} from "../codevalancheDesktopPluginRegistry.ts"

export type CodevalancheDesktopPluginLaunchArgs = Readonly<{
  /** Managed-local preflight only: recheck the static policy before spawn. */
  assertCurrent?: () => Promise<void>
  plan: CodevalancheDesktopPluginLaunchPlan
  extraArgs: readonly string[]
  cleanup: () => Promise<void>
  /**
   * Connected services (in-app sign-in) on this launch: how many rows got
   * their credential, how many need the person to sign in again, and how
   * many could not be refreshed right now. Counts only.
   */
  connectors?: Readonly<{ connected: number; needsSignIn: number; unavailable: number }>
}>

export type CodevalancheDesktopPluginLaunchReaderInput = {
  harness: "claude-code" | "codex"
  workspaceId: string | null | undefined
  /** Where the per-run Claude `mcp.json` is written (the profile-private directory). */
  tmpDir?: string
  /**
   * The directory the run works in, so a server scoped to one project in the
   * harness's own configuration reaches only runs in that project.
   */
  workspaceRoot?: string | null
  /**
   * Codex only: the `CODEX_HOME` this run launches with. Overrides for a
   * server that home does not define are not emitted (audit B, D3).
   */
  codexHome?: string | null
}

export type CodevalancheDesktopPluginLaunchReader = ((
  input: CodevalancheDesktopPluginLaunchReaderInput,
) => Promise<CodevalancheDesktopPluginLaunchArgs>) & {
  prepareStatic?: (input: CodevalancheDesktopPluginLaunchReaderInput) => Promise<CodevalancheDesktopPluginLaunchReader>
}

const NO_ARGS: CodevalancheDesktopPluginLaunchArgs = Object.freeze({
  plan: Object.freeze({
    harness: "claude-code" as const,
    enabledEntryIds: [],
    mcpServers: {},
    pluginDirs: [],
    strictMcp: false,
    codexConfigOverrides: [],
    codexSecretEnv: {},
    codexSecretRefusals: [],
    harnessManagedEntryIds: [],
  }),
  extraArgs: [],
  cleanup: async () => undefined,
})

export async function prepareCodevalancheDesktopPluginLaunchArgs(input: CodevalancheDesktopPluginLaunchReaderInput & {
  managedSnapshot?: Awaited<ReturnType<typeof readCodevalancheDesktopPluginRegistry>>
  managedReadRegistry?: typeof readCodevalancheDesktopPluginRegistry
  document?: CodevalancheDesktopPluginRegistryDocument
  /** Test seam for reading `<codexHome>/config.toml`. */
  readCodexHomeText?: (filePath: string) => Promise<string | null>
  /** Test seam for the connected services' credentials (default: the private connector store). */
  resolveConnectorCredentials?: (input: {
    document: CodevalancheDesktopPluginRegistryDocument
    workspaceId: string | null | undefined
    harness: "claude-code" | "codex"
    workspaceRoot?: string | null
  }) => Promise<CodevalancheConnectorLaunchCredentials>
}): Promise<CodevalancheDesktopPluginLaunchArgs> {
  let document = input.managedSnapshot?.document ?? input.document
  let policyRefusal: CodevalancheDesktopPluginPolicyRefusal | null = input.managedSnapshot?.policyRefusal ?? null
  if (!document) {
    try {
      const read = await readCodevalancheDesktopPluginRegistry()
      document = read.document
      policyRefusal = read.policyRefusal
    } catch {
      return NO_ARGS
    }
  }
  // Connected services (lane O): each connected, enabled row gets its
  // `Authorization` header for THIS launch, in memory only, so it travels the
  // same private channel as any other MCP secret below — the per-run
  // `mcp.json` in harness-private (Claude Code) or a private MCP broker config
  // (Codex), never the harness environment or command line. A failure here
  // leaves the rows without a credential; the harness then reports them as
  // needing sign-in rather than the run failing.
  let connectorCredentials = CODEVALANCHE_CONNECTOR_NO_LAUNCH_CREDENTIALS
  // Claude Code gets the header through the per-run `mcp.json`, so a sign-in
  // is only handed over when that file goes to the profile's private
  // directory (`tmpDir`), never to the shared temporary folder.
  const privateChannel = input.harness === "codex" || Boolean(input.tmpDir)
  if (!policyRefusal && privateChannel) {
    try {
      connectorCredentials = await (input.resolveConnectorCredentials ?? resolveCodevalancheConnectorLaunchCredentials)({
        document,
        workspaceId: input.workspaceId,
        harness: input.harness,
        workspaceRoot: input.workspaceRoot ?? null,
      })
    } catch {
      connectorCredentials = CODEVALANCHE_CONNECTOR_NO_LAUNCH_CREDENTIALS
    }
    document = applyCodevalancheConnectorCredentialsToDocument(document, connectorCredentials)
  }
  const connectors = {
    connected: connectorCredentials.connected,
    needsSignIn: connectorCredentials.needsSignIn,
    unavailable: connectorCredentials.unavailable,
  }
  const codexHomeServerKeys = input.harness === "codex" && input.codexHome?.trim()
    ? await readCodevalancheDesktopCodexHomeMcpServerKeys({
      codexHome: input.codexHome.trim(),
      ...(input.readCodexHomeText ? { readText: input.readCodexHomeText } : {}),
    })
    : null
  const plan = projectCodevalancheDesktopPluginLaunch({
    document,
    workspaceId: input.workspaceId,
    harness: input.harness,
    policyRefusal,
    workspaceRoot: input.workspaceRoot ?? null,
    codexHomeServerKeys,
  })
  if (input.harness === "codex") {
    const privateLaunch = await prepareCodevalancheHarnessMcpPrivateLaunch({ plan, privateDirectory: input.tmpDir ?? os.tmpdir() })
    // Only the plugins THIS run launches are its authority: a change to any
    // other registry row (or to its store metadata) does not refuse the run.
    const relevant = (read: ManagedRegistryRead) => describeRelevantPluginAuthority(read, plan.enabledEntryIds, input.workspaceId)
    const expected = input.managedSnapshot ? relevant(input.managedSnapshot) : null
    return { plan: privateLaunch.plan, extraArgs: buildCodevalancheDesktopPluginCodexAppServerArgs(privateLaunch.plan), cleanup: privateLaunch.cleanup, connectors,
      ...(expected ? { assertCurrent: async () => {
        if (relevant(await (input.managedReadRegistry ?? readCodevalancheDesktopPluginRegistry)()) !== expected) throw new Error("local_plugin_authority_changed")
      } } : {}) }
  }
  let mcpConfigPath: string | null = null
  let runDir: string | null = null
  if (Object.keys(plan.mcpServers).length > 0) {
    try {
      runDir = await prepareCodevalancheDesktopPluginRunDirectory(input.tmpDir ?? path.join(/*turbopackIgnore: true*/ os.tmpdir(), "codevalanche-plugin-private"))
      mcpConfigPath = path.join(/*turbopackIgnore: true*/ runDir, "mcp.json")
      // Server env blocks can carry user tokens: owner-only, deleted after the run.
      await writeScratchFile(mcpConfigPath, buildCodevalancheDesktopPluginClaudeMcpConfigDocument(plan), { encoding: "utf8", mode: 0o600 })
    } catch {
      mcpConfigPath = null
    }
  }
  const cleanupDir = runDir
  return {
    plan,
    extraArgs: buildCodevalancheDesktopPluginClaudeCliArgs({ plan, mcpConfigPath }),
    cleanup: async () => {
      if (cleanupDir) await rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined)
    },
    connectors,
  }
}

/** Only static registry IO runs alongside model loading, and its snapshot is
 * the one the launch uses. Credential refresh and the selected home are
 * resolved at the final launch barrier, where `assertCurrent` re-reads the
 * registry once and refuses only if a plugin this run launches changed. */
prepareCodevalancheDesktopPluginLaunchArgs.prepareStatic = async (_input: CodevalancheDesktopPluginLaunchReaderInput,
  readRegistry = readCodevalancheDesktopPluginRegistry): Promise<CodevalancheDesktopPluginLaunchReader> => {
  const captured = await readRegistry()
  return async input => prepareCodevalancheDesktopPluginLaunchArgs({ ...input, managedReadRegistry: readRegistry, managedSnapshot: captured })
}

type ManagedRegistryRead = Awaited<ReturnType<typeof readCodevalancheDesktopPluginRegistry>>

/** The policy verdict plus, for each launched entry, its definition and this workspace's override. */
function describeRelevantPluginAuthority(read: ManagedRegistryRead, entryIds: readonly string[], workspaceId: string | null | undefined): string {
  const overrides = workspaceId ? read.document.workspaceOverrides[workspaceId] ?? {} : {}
  return JSON.stringify({
    policyRefusal: read.policyRefusal,
    entries: [...entryIds].sort().map(id => [id, read.document.entries.find(entry => entry.id === id) ?? null, overrides[id] ?? null]),
  })
}

/**
 * The MCP server names this launch hands the harness: the keys of the Claude
 * `mcp.json`, or the servers Codex was told to enable.
 */
export function listCodevalancheDesktopPluginLaunchServerNames(
  launch: Pick<CodevalancheDesktopPluginLaunchArgs, "plan"> | null | undefined,
): string[] {
  const plan = launch?.plan
  if (!plan) return []
  if (plan.harness === "codex") {
    const names: string[] = []
    for (const override of plan.codexConfigOverrides ?? []) {
      const match = /^mcp_servers\.(.+)\.enabled=true$/u.exec(override)
      if (match?.[1] && !names.includes(match[1])) names.push(match[1])
    }
    return names
  }
  return Object.keys(plan.mcpServers ?? {})
}

/**
 * What one run's `run-trace.log` line says about plugins (audit B, D4).
 *
 * `plugin_launch.start` used to be written before the registry was even read,
 * with no payload, so it appeared for every Claude run whether or not a single
 * plugin was passed — and Codex wrote nothing. This is what was ACTUALLY put
 * on the launch: counts only. No server name, no command, no URL and no
 * value, because this file is meant to be pasted into a bug report.
 */
export function summarizeCodevalancheDesktopPluginLaunchForTrace(input: {
  harness: "claude-code" | "codex"
  launch: CodevalancheDesktopPluginLaunchArgs | null
}): Record<string, string | number | boolean | null> {
  const plan = input.launch?.plan
  const extraArgs = input.launch?.extraArgs ?? []
  return {
    harness: input.harness,
    mcpServers: listCodevalancheDesktopPluginLaunchServerNames(input.launch).length,
    pluginDirs: plan?.pluginDirs?.length ?? 0,
    // Claude only: whether the per-run `mcp.json` made it onto the command line.
    mcpConfigPassed: extraArgs.includes("--mcp-config"),
    strictMcp: plan?.strictMcp === true,
    // Codex only: `-c` overrides, enable and disable alike.
    codexOverrides: plan?.codexConfigOverrides?.length ?? 0,
    // Enabled rows left OUT because their secret had no channel off argv.
    refusedServers: plan?.codexSecretRefusals?.length ?? 0,
    harnessManaged: plan?.harnessManagedEntryIds?.length ?? 0,
    argCount: extraArgs.length,
    policyRefusal: plan?.refusal ?? null,
    // Connected services (lane O): counts only, never a name or a token.
    connectorsConnected: input.launch?.connectors?.connected ?? 0,
    connectorsNeedingSignIn: input.launch?.connectors?.needsSignIn ?? 0,
    connectorsUnavailable: input.launch?.connectors?.unavailable ?? 0,
  }
}

/** A plugin MCP server the harness reported as not usable in this run. */
export type CodevalancheDesktopPluginMcpStartupProblem = Readonly<{
  name: string
  problem: "failed" | "needs_sign_in"
}>

/**
 * Claude Code's `system/init` frame lists `mcp_servers: [{ name, status }]`.
 * Only the servers THIS launch passed are read — a server of the user's own
 * Claude configuration is theirs to see in Claude Code — and only the two
 * statuses a user can act on are reported.
 */
export function readCodevalancheDesktopClaudeMcpStartupProblems(
  mcpServers: unknown,
  pluginServerNames: readonly string[],
): CodevalancheDesktopPluginMcpStartupProblem[] {
  if (!Array.isArray(mcpServers) || pluginServerNames.length === 0) return []
  const problems: CodevalancheDesktopPluginMcpStartupProblem[] = []
  for (const server of mcpServers) {
    if (typeof server !== "object" || server === null) continue
    const { name, status } = server as { name?: unknown; status?: unknown }
    if (typeof name !== "string" || !pluginServerNames.includes(name)) continue
    if (status === "failed") problems.push({ name, problem: "failed" })
    else if (status === "needs-auth") problems.push({ name, problem: "needs_sign_in" })
  }
  return problems
}

/**
 * Codex app-server's `mcpServer/startupStatus/updated` notification, as
 * codex-cli 0.156.0 declares it (`codex app-server generate-ts`):
 * `{ threadId, name, status: "starting" | "ready" | "failed" | "cancelled",
 * error, failureReason: "reauthenticationRequired" | null }`.
 */
export function readCodevalancheDesktopCodexMcpStartupProblem(
  params: unknown,
  pluginServerNames: readonly string[],
): CodevalancheDesktopPluginMcpStartupProblem | null {
  if (typeof params !== "object" || params === null) return null
  const { name, status, failureReason } = params as { name?: unknown; status?: unknown; failureReason?: unknown }
  if (typeof name !== "string" || !pluginServerNames.includes(name)) return null
  if (failureReason === "reauthenticationRequired") return { name, problem: "needs_sign_in" }
  if (status === "failed") return { name, problem: "failed" }
  return null
}

/**
 * One plain sentence per kind of problem, for the run's own timeline. Server
 * names are the ones on the Plugins page; nothing the harness said about WHY
 * is repeated, since that text can carry a URL or a path.
 */
export function describeCodevalancheDesktopPluginMcpStartupProblems(
  problems: readonly CodevalancheDesktopPluginMcpStartupProblem[],
): string | null {
  const quote = (names: readonly string[]) => names.map((name) => `“${name}”`).join(", ")
  const failed = problems.filter((problem) => problem.problem === "failed").map((problem) => problem.name)
  const signIn = problems.filter((problem) => problem.problem === "needs_sign_in").map((problem) => problem.name)
  const sentences: string[] = []
  if (failed.length === 1) {
    sentences.push(`The plugin ${quote(failed)} did not start, so the agent cannot use it in this run. Check it in Settings > Plugins.`)
  } else if (failed.length > 1) {
    sentences.push(`These plugins did not start, so the agent cannot use them in this run: ${quote(failed)}. Check them in Settings > Plugins.`)
  }
  if (signIn.length === 1) {
    sentences.push(`The plugin ${quote(signIn)} needs you to sign in before the agent can use it.`)
  } else if (signIn.length > 1) {
    sentences.push(`These plugins need you to sign in before the agent can use them: ${quote(signIn)}.`)
  }
  return sentences.length > 0 ? sentences.join(" ") : null
}
