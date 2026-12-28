import type { z } from "zod"
import type { PluginHarness, PluginKind } from "../generated/contracts/workspace-routes/plugin-reads.ts"
import type { CodevalancheDesktopPluginMcpTransport } from "./codevalancheDesktopPluginContracts.ts"

export type CodevalancheDesktopPluginKind = z.infer<typeof PluginKind>

export type CodevalancheDesktopPluginHarness = z.infer<typeof PluginHarness>

export type CodevalancheDesktopPluginOrigin = "claude-code" | "codex" | "catalog" | "user" | "codevalanche"

export type CodevalancheDesktopPluginEntry = Readonly<{
  id: string
  kind: CodevalancheDesktopPluginKind
  /** What the row is called in the UI. Never what a launch line addresses. */
  name: string
  /**
   * The EXACT key this definition has in the harness's own configuration —
   * the `[mcp_servers.<key>]` section of `config.toml`, the `mcpServers.<key>`
   * property of `~/.claude.json` — and `null` for a definition this app
   * declares itself.
   *
   * Kept apart from `name` because the two answer different questions. A
   * display name may be edited, shortened or repeated; a native key is the
   * identity of a server that already exists, so an override for it has to
   * spell it back unchanged or it lands on a different (usually nonexistent)
   * server and leaves the real one loaded. It is also what makes the key
   * unavailable to every other origin: only the definition the harness
   * configuration holds may be addressed by it.
   */
  nativeKey: string | null
  description: string
  origin: CodevalancheDesktopPluginOrigin
  sourceLabel: string
  catalogId: string | null
  iconId: string
  enabled: boolean
  /**
   * True when the harness loads this entry from its own configuration
   * regardless of what Codevalanche passes on the launch line. Codevalanche
   * can still ADD a disabled-in-harness plugin through `--plugin-dir`, but it
   * cannot remove one the harness enables itself.
   */
  harnessManaged: boolean
  harnesses: readonly CodevalancheDesktopPluginHarness[]
  mcp: CodevalancheDesktopPluginMcpTransport | null
  /** Storage-only reference to the private launch values; removed on read. */
  privateLaunchValues?: true
  /** Directory carrying `.claude-plugin/plugin.json` (Claude `--plugin-dir`). */
  pluginDir: string | null
  /** Snapshot of the imported plugin manifest; changed capabilities require reapproval. */
  manifestRevision?: string
  builtinToolNames: readonly string[]
  addedAt: string
  updatedAt: string
  /**
   * The project a server belongs to, when the harness configuration it came
   * from scoped it to one: a `projects["<path>"].mcpServers` entry of
   * `~/.claude.json`. Such a row reaches a launch ONLY when the run's
   * workspace is that project (or inside it), the way Claude Code itself
   * loads it. Null or absent means the row is not tied to a project.
   *
   * Optional in the type so a document built by hand keeps compiling; the
   * normalizer always writes it.
   */
  projectPath?: string | null
}>

export type CodevalancheDesktopPluginRegistryDocument = Readonly<{
  format: "codevalanche.plugin-registry/1"
  entries: readonly CodevalancheDesktopPluginEntry[]
  /** workspaceId -> entryId -> enabled */
  workspaceOverrides: Readonly<Record<string, Readonly<Record<string, boolean>>>>
  /**
   * Once the user's Claude Code MCP servers were imported, the registry owns
   * the Claude MCP list and launches pass `--strict-mcp-config`: a server
   * switched off here is really off. Before an import the harness keeps its
   * own servers and Codevalanche only adds.
   */
  claudeMcpAuthority: boolean
  imports: Readonly<{ claudeCode: string | null; codex: string | null }>
}>
