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
    return { plan: privateLaunch.plan, extraArgs: buildCodevalancheDesktopPluginCodexAppServerArgs(privateLaunch.plan), cleanup: privateLaunch.cleanup,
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
  }
}

/** Only static registry IO runs alongside model loading, and its snapshot is
 * the one the launch uses. The selected home is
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

