import { createHash } from "node:crypto"
import type { CodevalancheDesktopPluginMcpTransport } from "./codevalancheDesktopPluginContracts.ts"
export const CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT = "codevalanche.plugin-registry/1"

export const CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FILE_NAME = "plugins-registry.json"

export type CodevalancheDesktopPluginKind = "mcp" | "plugin" | "builtin"

export type CodevalancheDesktopPluginOrigin = "claude-code" | "codex" | "catalog" | "user" | "codevalanche"

export type CodevalancheDesktopPluginHarness = "claude-code" | "codex" | "codevalanche"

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
  format: typeof CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT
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

export const CODEVALANCHE_DESKTOP_BUILTIN_PLUGIN_ENTRIES: readonly CodevalancheDesktopPluginEntry[] = [
  {
    id: "builtin:computer-use",
    kind: "builtin",
    name: "Computer Use",
    nativeKey: null,
    description: "Codevalanche's own screen and input control for approved application windows.",
    origin: "codevalanche",
    sourceLabel: "Codevalanche",
    catalogId: "computer-use",
    iconId: "computer-use",
    enabled: true,
    harnessManaged: true,
    harnesses: ["codevalanche", "claude-code", "codex"],
    mcp: null,
    pluginDir: null,
    builtinToolNames: ["computer_use"],
    addedAt: "2026-09-05T00:00:00.000Z",
    updatedAt: "2026-09-05T00:00:00.000Z",
  },
  {
    id: "builtin:browser",
    kind: "builtin",
    name: "Browser",
    nativeKey: null,
    description: "Open pages in the built-in browser and work in them: inspect DOM, click, type, and capture supported screenshots. The first time the agent opens a site, it asks you in the conversation.",
    origin: "codevalanche",
    sourceLabel: "Codevalanche",
    catalogId: "browser",
    iconId: "browser",
    enabled: true,
    harnessManaged: true,
    harnesses: ["codevalanche", "claude-code", "codex"],
    mcp: null,
    pluginDir: null,
    builtinToolNames: [
      "browser_list_tabs",
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_type",
    ],
    addedAt: "2026-09-05T00:00:00.000Z",
    updatedAt: "2026-09-05T00:00:00.000Z",
  },
]

export function createDefaultCodevalancheDesktopPluginRegistryDocument(): CodevalancheDesktopPluginRegistryDocument {
  return {
    format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
    entries: [...CODEVALANCHE_DESKTOP_BUILTIN_PLUGIN_ENTRIES],
    workspaceOverrides: {},
    claudeMcpAuthority: false,
    imports: { claudeCode: null, codex: null },
  }
}

/**
 * Why this registry may not be used as policy (M5).
 *
 * `plugin_policy_unreadable` — the store exists (or its failure is not a plain
 * absence) and could not be read: EACCES on a file somebody else now owns, a
 * directory where the file should be, an I/O error.
 * `plugin_policy_malformed` — the bytes are not JSON.
 * `plugin_policy_unauthorized` — the JSON is not a document of this format, so
 * it was written by something that is not this registry.
 */
export type CodevalancheDesktopPluginPolicyRefusal =
  | "plugin_policy_unreadable"
  | "plugin_policy_malformed"
  | "plugin_policy_unauthorized"

/**
 * The document a refused policy stands in for: no entries, no overrides, no
 * authority — so no plugin is discovered and none can be launched.
 *
 * It is NOT the default document. The default carries the two built-ins and
 * every catalog row as installable, which is exactly the permissive answer a
 * corrupt or unreadable policy must not produce.
 */
export function createClosedCodevalancheDesktopPluginRegistryDocument(): CodevalancheDesktopPluginRegistryDocument {
  return {
    format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
    entries: [],
    workspaceOverrides: {},
    claudeMcpAuthority: false,
    imports: { claudeCode: null, codex: null },
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function readStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

const PLUGIN_ID_PATTERN = /^[a-z]+:[A-Za-z0-9._@:/\\ -]{1,200}$/u

export function isCodevalancheDesktopPluginEntryId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID_PATTERN.test(value)
}

export function normalizeCodevalancheDesktopPluginMcpTransport(value: unknown): CodevalancheDesktopPluginMcpTransport | null {
  if (!isRecord(value)) return null
  const bounded = (text: unknown, limit: number): text is string =>
    typeof text === "string" && text.length <= limit && !text.includes("\0")
  const record = (raw: unknown): boolean => raw === undefined || (isRecord(raw)
    && Object.keys(raw).length <= 128
    && Object.entries(raw).every(([key, item]) => bounded(key, 256) && bounded(item, 65_536))
    && Object.entries(raw).reduce((size, [key, item]) => size + key.length + (item as string).length, 0) <= 262_144)
  const type = value.type
  if (type === "http" || type === "sse" || (type === undefined && typeof value.url === "string")) {
    if (!bounded(value.url, 8_192) || !record(value.headers)) return null
    const url = value.url.trim()
    try { if (!["http:", "https:"].includes(new URL(url).protocol)) return null } catch { return null }
    return { type: "http", url, headers: readStringRecord(value.headers) }
  }
  if (type !== undefined && type !== "stdio") return null
  if (!bounded(value.command, 4_096) || !record(value.env)) return null
  if (value.args !== undefined && (!Array.isArray(value.args) || value.args.length > 256
    || !value.args.every(arg => bounded(arg, 65_536))
    || value.args.reduce((size: number, arg: string) => size + arg.length, 0) > 262_144)) return null
  const command = value.command.trim()
  if (!command) return null
  return { type: "stdio", command, args: readStringArray(value.args), env: readStringRecord(value.env) }
}

const KINDS: readonly CodevalancheDesktopPluginKind[] = ["mcp", "plugin", "builtin"]

const ORIGINS: readonly CodevalancheDesktopPluginOrigin[] = ["claude-code", "codex", "catalog", "user", "codevalanche"]

const HARNESSES: readonly CodevalancheDesktopPluginHarness[] = ["claude-code", "codex", "codevalanche"]

/**
 * The native key of an entry stored before the field existed.
 *
 * An imported MCP row's id is `mcp:<harness>:<key>` and carries the key
 * verbatim, so a registry written by an older build reads back with the same
 * identity it was imported with and nothing has to be migrated.
 */
function deriveCodevalancheDesktopPluginNativeKeyFromId(id: string): string | null {
  return /^mcp:(?:codex|claude-code):(.+)$/u.exec(id)?.[1] ?? null
}

export function normalizeCodevalancheDesktopPluginEntry(value: unknown): CodevalancheDesktopPluginEntry | null {
  if (!isRecord(value)) return null
  if (!isCodevalancheDesktopPluginEntryId(value.id)) return null
  const legacyPluginBundle = value.kind === "skill" && !value.skillDir && (Boolean(value.pluginDir) || Boolean(value.catalogId) || (value.harnessManaged === true && !String(value.sourceLabel || "").includes("/skills")))
  const kind = KINDS.find((candidate) => candidate === (legacyPluginBundle ? "plugin" : value.kind))
  const origin = ORIGINS.find((candidate) => candidate === value.origin)
  if (!kind || !origin) return null
  const name = readString(value.name).trim()
  if (!name) return null
  const harnesses = readStringArray(value.harnesses)
    .filter((item): item is CodevalancheDesktopPluginHarness => (HARNESSES as readonly string[]).includes(item))
  const mcp = kind === "mcp" ? normalizeCodevalancheDesktopPluginMcpTransport(value.mcp) : null
  if (kind === "mcp" && !mcp) return null
  const stamp = new Date(0).toISOString()
  // Only a row that came from a harness's own configuration can carry a native
  // key: a stored document that claims one for any other origin would be
  // handing that origin the identity of somebody else's server.
  const nativeKey = kind === "mcp" && (origin === "codex" || origin === "claude-code")
    ? (readString(value.nativeKey) || deriveCodevalancheDesktopPluginNativeKeyFromId(value.id))
    : null
  const description = readString(value.description).trim().slice(0, 400)
  const projectPath = readCodevalancheDesktopPluginProjectPath({ value, kind, origin, description })
  return {
    id: value.id,
    kind,
    // Display only, so a long name is shortened here. The native key is not.
    name: name.slice(0, 120),
    nativeKey,
    description,
    origin,
    sourceLabel: readString(value.sourceLabel).trim().slice(0, 80),
    catalogId: typeof value.catalogId === "string" && value.catalogId.trim() ? value.catalogId.trim() : null,
    iconId: readString(value.iconId, "generic").trim() || "generic",
    enabled: value.enabled === true,
    harnessManaged: value.harnessManaged === true,
    // A project-scoped Claude Code server is Claude Code's alone: Claude Code
    // loads it in that project and Codex never sees it, so an import must not
    // hand it to Codex either.
    harnesses: projectPath
      ? ["claude-code"]
      : harnesses.length > 0 ? [...new Set(harnesses)] : ["claude-code", "codex"],
    mcp,
    ...(kind === "mcp" && value.privateLaunchValues === true ? { privateLaunchValues: true as const } : {}),
    ...(typeof value.manifestRevision === "string" && /^[a-f0-9]{64}$/u.test(value.manifestRevision) ? { manifestRevision: value.manifestRevision } : {}),
    pluginDir: typeof value.pluginDir === "string" && value.pluginDir.trim() ? value.pluginDir : null,
    builtinToolNames: readStringArray(value.builtinToolNames),
    addedAt: readString(value.addedAt, stamp),
    updatedAt: readString(value.updatedAt, stamp),
    projectPath,
  }
}

/**
 * The description an import wrote on a Claude Code server from the user's own
 * list (`~/.claude.json`'s top-level `mcpServers`).
 */
export const CODEVALANCHE_DESKTOP_CLAUDE_USER_MCP_SCOPE_LABEL = "~/.claude.json"

export function isAbsoluteProjectPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\") || value.startsWith("/")
}

/**
 * The project a row is scoped to.
 *
 * A registry written before `projectPath` existed recorded a project server of
 * `~/.claude.json` with the project's path as its DESCRIPTION and nothing else
 * — that was the whole of the flattening defect: the server became a global
 * row, enabled in every workspace and handed to Codex. Such a row is
 * recognized by exactly that shape (a Claude Code MCP row whose description is
 * an absolute path rather than `~/.claude.json`) and read back scoped, so an
 * older registry is fixed on read instead of waiting for the next import.
 */
function readCodevalancheDesktopPluginProjectPath(input: {
  value: Record<string, unknown>
  kind: CodevalancheDesktopPluginKind
  origin: CodevalancheDesktopPluginOrigin
  description: string
}): string | null {
  if (input.kind !== "mcp" || input.origin !== "claude-code") return null
  if (typeof input.value.projectPath === "string") {
    return input.value.projectPath.trim() ? input.value.projectPath.trim() : null
  }
  if (input.value.projectPath === null) return null
  // Legacy shape only: the field is absent altogether.
  if (input.description && input.description !== CODEVALANCHE_DESKTOP_CLAUDE_USER_MCP_SCOPE_LABEL
    && isAbsoluteProjectPath(input.description)) {
    return input.description
  }
  return null
}

/**
 * A short, stable handle for a project path inside an entry id. The path
 * itself cannot be the id: ids have a closed alphabet and a length cap, and a
 * Windows path easily breaks both.
 */
export function hashCodevalancheDesktopPluginProjectPath(projectPath: string): string {
  return createHash("sha256").update(normalizeProjectPathForComparison(projectPath)).digest("hex").slice(0, 12)
}

function normalizeProjectPathForComparison(value: string): string {
  const unified = value.replaceAll("\\", "/").replace(/\/+$/u, "")
  // Windows paths compare case-insensitively; `~/.claude.json` spells them
  // with forward slashes, a workspace root usually with backslashes.
  return /^[A-Za-z]:\//u.test(unified) || unified.startsWith("//") ? unified.toLowerCase() : unified
}

/**
 * Whether a project-scoped row belongs to a run in `workspaceRoot`: the same
 * directory, or a directory inside it. A row with no project always does; a
 * project row never does when the run's directory is unknown.
 */
export function isCodevalancheDesktopPluginEntryInScope(
  entry: CodevalancheDesktopPluginEntry,
  workspaceRoot: string | null | undefined,
): boolean {
  if (!entry.projectPath) return true
  if (!workspaceRoot?.trim()) return false
  const project = normalizeProjectPathForComparison(entry.projectPath)
  const root = normalizeProjectPathForComparison(workspaceRoot.trim())
  return root === project || root.startsWith(`${project}/`)
}

export function normalizeCodevalancheDesktopPluginRegistryDocument(value: unknown): CodevalancheDesktopPluginRegistryDocument {
  const defaults = createDefaultCodevalancheDesktopPluginRegistryDocument()
  if (!isRecord(value) || value.format !== CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT) return defaults
  const seen = new Set<string>()
  const entries: CodevalancheDesktopPluginEntry[] = []
  for (const raw of Array.isArray(value.entries) ? value.entries : []) {
    const entry = normalizeCodevalancheDesktopPluginEntry(raw)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  // Built-ins are always present; a stored copy keeps only its enable state.
  for (const builtin of CODEVALANCHE_DESKTOP_BUILTIN_PLUGIN_ENTRIES) {
    const index = entries.findIndex((entry) => entry.id === builtin.id)
    if (index === -1) entries.push(builtin)
    else entries[index] = { ...builtin, enabled: entries[index]!.enabled, updatedAt: entries[index]!.updatedAt }
  }
  const workspaceOverrides: Record<string, Record<string, boolean>> = {}
  if (isRecord(value.workspaceOverrides)) {
    for (const [workspaceId, overrides] of Object.entries(value.workspaceOverrides)) {
      if (!isRecord(overrides) || !workspaceId.trim()) continue
      const cleaned: Record<string, boolean> = {}
      for (const [entryId, enabled] of Object.entries(overrides)) {
        if (typeof enabled === "boolean" && seen.has(entryId)) cleaned[entryId] = enabled
      }
      if (Object.keys(cleaned).length > 0) workspaceOverrides[workspaceId] = cleaned
    }
  }
  const imports = isRecord(value.imports) ? value.imports : {}
  return {
    format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
    entries,
    workspaceOverrides,
    claudeMcpAuthority: value.claudeMcpAuthority === true,
    imports: {
      claudeCode: typeof imports.claudeCode === "string" ? imports.claudeCode : null,
      codex: typeof imports.codex === "string" ? imports.codex : null,
    },
  }
}

export function resolveCodevalancheDesktopPluginEffectiveEnabled(
  document: CodevalancheDesktopPluginRegistryDocument,
  entry: CodevalancheDesktopPluginEntry,
  workspaceId: string | null | undefined,
): boolean {
  if (workspaceId) {
    const override = document.workspaceOverrides[workspaceId]?.[entry.id]
    if (typeof override === "boolean") return override
  }
  return entry.enabled
}

export function setCodevalancheDesktopPluginEnabled(
  document: CodevalancheDesktopPluginRegistryDocument,
  input: { entryId: string; enabled: boolean; workspaceId?: string | null; now?: string },
): CodevalancheDesktopPluginRegistryDocument | null {
  const entry = document.entries.find((candidate) => candidate.id === input.entryId)
  if (!entry) return null
  const now = input.now ?? new Date().toISOString()
  if (input.workspaceId) {
    const current = { ...(document.workspaceOverrides[input.workspaceId] ?? {}) }
    // An override equal to the global state is redundant and is dropped, so
    // a later global change reaches the workspace again.
    if (input.enabled === entry.enabled) delete current[input.entryId]
    else current[input.entryId] = input.enabled
    const workspaceOverrides = { ...document.workspaceOverrides }
    if (Object.keys(current).length === 0) delete workspaceOverrides[input.workspaceId]
    else workspaceOverrides[input.workspaceId] = current
    return { ...document, workspaceOverrides }
  }
  return {
    ...document,
    entries: document.entries.map((candidate) => (
      candidate.id === input.entryId ? { ...candidate, enabled: input.enabled, updatedAt: now } : candidate
    )),
  }
}

export function upsertCodevalancheDesktopPluginEntry(
  document: CodevalancheDesktopPluginRegistryDocument,
  entry: CodevalancheDesktopPluginEntry,
): CodevalancheDesktopPluginRegistryDocument {
  const exists = document.entries.some((candidate) => candidate.id === entry.id)
  return {
    ...document,
    entries: exists
      ? document.entries.map((candidate) => (candidate.id === entry.id ? entry : candidate))
      : [...document.entries, entry],
  }
}

export function removeCodevalancheDesktopPluginEntry(
  document: CodevalancheDesktopPluginRegistryDocument,
  entryId: string,
): CodevalancheDesktopPluginRegistryDocument | null {
  const entry = document.entries.find((candidate) => candidate.id === entryId)
  if (!entry || entry.kind === "builtin") return null
  const workspaceOverrides: Record<string, Record<string, boolean>> = {}
  for (const [workspaceId, overrides] of Object.entries(document.workspaceOverrides)) {
    const { [entryId]: _dropped, ...rest } = overrides
    if (Object.keys(rest).length > 0) workspaceOverrides[workspaceId] = rest
  }
  return {
    ...document,
    entries: document.entries.filter((candidate) => candidate.id !== entryId),
    workspaceOverrides,
  }
}

/** A user-added MCP server from the Settings "Add" dialog. */
export function createCodevalancheDesktopUserMcpPluginEntry(input: {
  name: string
  description?: string
  transport: CodevalancheDesktopPluginMcpTransport
  catalogId?: string | null
  iconId?: string
  origin?: "user" | "catalog"
  sourceLabel?: string
  now?: string
}): CodevalancheDesktopPluginEntry | null {
  const name = input.name.trim().slice(0, 120)
  if (!name) return null
  const transport = normalizeCodevalancheDesktopPluginMcpTransport(input.transport)
  if (!transport) return null
  const now = input.now ?? new Date().toISOString()
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "") || "server"
  const canonicalName = name.normalize("NFC").toLowerCase()
  const lossless = /^[a-z0-9]+(?:[\s._-]+[a-z0-9]+)*$/u.test(canonicalName)
  const identity = lossless ? slug : `${slug}-${createHash("sha256").update(canonicalName).digest("hex").slice(0, 12)}`
  return {
    id: `mcp:${input.origin ?? "user"}:${identity}`,
    kind: "mcp",
    name,
    // Declared here, not found in a harness config: this definition has no
    // native identity to protect and takes whatever key the launch can spare.
    nativeKey: null,
    description: (input.description ?? "").trim().slice(0, 400),
    origin: input.origin ?? "user",
    sourceLabel: input.sourceLabel ?? (transport.type === "http" ? new URL(transport.url).host : transport.command),
    catalogId: input.catalogId ?? null,
    iconId: input.iconId ?? "generic",
    enabled: true,
    harnessManaged: false,
    harnesses: ["claude-code", "codex"],
    mcp: transport,
    pluginDir: null,
    builtinToolNames: [],
    addedAt: now,
    updatedAt: now,
  }
}
