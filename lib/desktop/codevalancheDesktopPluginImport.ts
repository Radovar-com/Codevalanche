import { createHash } from "node:crypto"
import { readTomlData, TomlDate, type TomlData, type TomlImportDiagnostic } from "./codevalancheDesktopTomlData.ts"
import { open } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  isRecord,
  readString,
  normalizeCodevalancheDesktopPluginMcpTransport,
  CODEVALANCHE_DESKTOP_CLAUDE_USER_MCP_SCOPE_LABEL,
  isAbsoluteProjectPath,
  hashCodevalancheDesktopPluginProjectPath,
  upsertCodevalancheDesktopPluginEntry,
  removeCodevalancheDesktopPluginEntry,
  type CodevalancheDesktopPluginEntry,
  type CodevalancheDesktopPluginRegistryDocument,
} from "./codevalancheDesktopPluginRegistryModel.ts"

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
// Every save holds the registry mutation lock for its whole write (both files);
// the at-rest migration above takes the same lock only when it is free.
// ---------------------------------------------------------------------------
// Import from an existing Claude Code / Codex setup
// ---------------------------------------------------------------------------

export type CodevalancheDesktopPluginImportFs = {
  /** Resolves null when the file does not exist. */
  readonly readText: (filePath: string) => Promise<string | null>
  /** Resolves [] when the directory does not exist. */
  readonly listDirectories: (dirPath: string) => Promise<string[]>
}

export type CodevalancheDesktopPluginImportResult = Readonly<{
  entries: readonly CodevalancheDesktopPluginEntry[]
  /** Files that were found and read, for the receipt and the UI. */
  sources: readonly string[]
  /** Only Claude Code: true when `~/.claude.json` was present and parsed. */
  mcpListRead: boolean
  skippedRows?: readonly (TomlImportDiagnostic & { source: string; serverKey?: string })[]
}>

export async function importCodevalancheDesktopPluginsFromClaudeCode(input: {
  home: string
  fs: CodevalancheDesktopPluginImportFs
  now?: string
}): Promise<CodevalancheDesktopPluginImportResult> {
  const now = input.now ?? new Date().toISOString()
  const entries: CodevalancheDesktopPluginEntry[] = []
  const sources: string[] = []
  let mcpListRead = false

  const claudeJsonPath = path.join(input.home, ".claude.json")
  const claudeJsonText = await input.fs.readText(claudeJsonPath)
  if (claudeJsonText !== null) {
    try {
      const parsed: unknown = JSON.parse(claudeJsonText)
      if (isRecord(parsed)) {
        mcpListRead = true
        sources.push(claudeJsonPath)
        const seen = new Set<string>()
        /**
         * One server of Claude's own list. `projectPath` null is the user's
         * list, available everywhere and shared with Codex as before; a
         * project's list stays that project's (audit B, D6): its row reaches
         * a launch only in that project, and only Claude Code's, which is
         * exactly where Claude Code itself would have loaded it. Two projects
         * may each define a server under the same key without one replacing
         * the other.
         */
        const collect = (servers: unknown, projectPath: string | null) => {
          if (!isRecord(servers)) return
          for (const [name, definition] of Object.entries(servers)) {
            const transport = normalizeCodevalancheDesktopPluginMcpTransport(definition)
            const id = projectPath
              ? `mcp:claude-code:project:${hashCodevalancheDesktopPluginProjectPath(projectPath)}:${name}`
              : `mcp:claude-code:${name}`
            if (!transport || seen.has(id)) continue
            seen.add(id)
            entries.push({
              id,
              kind: "mcp",
              name,
              // The property key of Claude's own MCP list: what a launch has to
              // spell back for this definition and nothing else to answer to.
              nativeKey: name,
              description: projectPath ?? CODEVALANCHE_DESKTOP_CLAUDE_USER_MCP_SCOPE_LABEL,
              origin: "claude-code",
              sourceLabel: "Claude Code",
              catalogId: null,
              iconId: "mcp",
              enabled: true,
              harnessManaged: false,
              harnesses: projectPath ? ["claude-code"] : ["claude-code", "codex"],
              mcp: transport,
              pluginDir: null,
              builtinToolNames: [],
              addedAt: now,
              updatedAt: now,
              projectPath,
            })
          }
        }
        collect(parsed.mcpServers, null)
        if (isRecord(parsed.projects)) {
          for (const [projectPath, project] of Object.entries(parsed.projects)) {
            if (isRecord(project) && projectPath.trim()) collect(project.mcpServers, projectPath.trim())
          }
        }
      }
    } catch {
      // An unreadable ~/.claude.json imports nothing; the UI reports the count.
    }
  }

  const settingsPath = path.join(input.home, ".claude", "settings.json")
  const enabledPlugins: Record<string, boolean> = {}
  const settingsText = await input.fs.readText(settingsPath)
  if (settingsText !== null) {
    try {
      const parsed: unknown = JSON.parse(settingsText)
      if (isRecord(parsed) && isRecord(parsed.enabledPlugins)) {
        sources.push(settingsPath)
        for (const [name, enabled] of Object.entries(parsed.enabledPlugins)) {
          enabledPlugins[name] = enabled === true
        }
      }
    } catch {
      // ignored: enable state falls back to "installed but not enabled"
    }
  }

  const installedPath = path.join(input.home, ".claude", "plugins", "installed_plugins.json")
  const installedText = await input.fs.readText(installedPath)
  if (installedText !== null) {
    try {
      const parsed: unknown = JSON.parse(installedText)
      if (isRecord(parsed) && isRecord(parsed.plugins)) {
        sources.push(installedPath)
        for (const [pluginKey, records] of Object.entries(parsed.plugins)) {
          const record = Array.isArray(records) ? records.find(isRecord) : isRecord(records) ? records : null
          const installPath = record ? readString(record.installPath).trim() : ""
          if (!installPath || !isAbsoluteProjectPath(installPath)) continue
          const [pluginName, marketplace] = pluginKey.split("@")
          const harnessEnabled = enabledPlugins[pluginKey] === true
          const manifest = await input.fs.readText(path.join(installPath, ".claude-plugin", "plugin.json"))
          let description = ""
          if (manifest !== null) {
            try {
              const parsedManifest: unknown = JSON.parse(manifest)
              if (isRecord(parsedManifest)) description = readString(parsedManifest.description).trim().slice(0, 400)
            } catch {
              // a plugin without a readable manifest still imports by path
            }
          }
          entries.push({
            id: `skill:claude-code:${pluginKey}`,
            kind: "plugin",
            name: pluginName || pluginKey,
            nativeKey: null,
            description,
            origin: "claude-code",
            sourceLabel: marketplace || "Claude Code",
            catalogId: null,
            iconId: "skill",
            enabled: harnessEnabled,
            harnessManaged: harnessEnabled,
            harnesses: ["claude-code"],
            mcp: null,
            pluginDir: installPath,
            manifestRevision: createHash("sha256").update(manifest ?? "").digest("hex"),
            builtinToolNames: [],
            addedAt: now,
            updatedAt: now,
          })
        }
      }
    } catch {
      // ignored
    }
  }
  return { entries, sources, mcpListRead }
}

// A deliberately small TOML reader: sections, dotted/quoted section names,
// strings, string arrays, booleans, numbers and inline tables of strings. It
// covers what `~/.codex/config.toml` holds for MCP servers and plugins and
// leaves anything else untouched rather than guessing.
export type CodevalancheDesktopTomlValue = TomlData

export type CodevalancheDesktopTomlSection = Readonly<{
  /**
   * The header's key path with quoting resolved: `[mcp_servers."a.b"]` reads
   * back as `["mcp_servers", "a.b"]`, which the dotted section name alone
   * cannot express.
   */
  segments: readonly string[]
  values: Record<string, CodevalancheDesktopTomlValue>
  /** An unsupported value must not become a partial native override. */
  incomplete?: boolean
}>

/**
 * Sections keyed by their dotted name, each carrying the header's own key path.
 *
 * Two headers that differ only in quoting (`[a.b]` against `["a.b"]`) share a
 * dotted name; the first one's path is the one reported, and the values merge
 * as they always have.
 */
export function parseCodevalancheDesktopTomlSectionPaths(text: string): Map<string, CodevalancheDesktopTomlSection> {
  return tomlSectionsFromData(readTomlData(text).root)
}

function tomlSectionsFromData(root: { [key: string]: TomlData }): Map<string, CodevalancheDesktopTomlSection> {
  const sections = new Map<string, CodevalancheDesktopTomlSection>()
  const plain = (value: TomlData): TomlData => Array.isArray(value) ? value.map(plain)
    : value && typeof value === "object" && !(value instanceof TomlDate)
      ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)])) : value
  const visit = (segments: string[], values: { [key: string]: TomlData }) => {
    const name = segments.join(".")
    const previous = sections.get(name)
    const identity = previous && JSON.stringify(previous.segments) !== JSON.stringify(segments) ? JSON.stringify(segments) : name
    sections.set(identity, { segments, values: plain(values) as Record<string, CodevalancheDesktopTomlValue> })
    for (const [key, value] of Object.entries(values)) {
      if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof TomlDate)) visit([...segments, key], value)
    }
  }
  visit([], root)
  return sections
}

/** The same reader, for callers that only need the values of each section. */
export function parseCodevalancheDesktopTomlSections(text: string): Map<string, Record<string, CodevalancheDesktopTomlValue>> {
  const data = readTomlData(text)
  const values = new Map<string, Record<string, CodevalancheDesktopTomlValue>>()
  for (const [name, section] of tomlSectionsFromData(data.root)) values.set(name,
    Object.fromEntries(Object.entries(section.values).filter(([key]) => !data.headerTables.has(JSON.stringify([...section.segments, key])))))
  return values
}

export async function importCodevalancheDesktopPluginsFromCodex(input: {
  home: string
  fs: CodevalancheDesktopPluginImportFs
  now?: string
  codexHome?: string | null
}): Promise<CodevalancheDesktopPluginImportResult> {
  const now = input.now ?? new Date().toISOString()
  const codexHome = input.codexHome?.trim() ? input.codexHome : path.join(input.home, ".codex")
  const entries: CodevalancheDesktopPluginEntry[] = []
  const sources: string[] = []
  const skippedRows: (TomlImportDiagnostic & { source: string; serverKey?: string })[] = []
  const configPath = path.join(codexHome, "config.toml")
  const configText = await input.fs.readText(configPath)
  if (configText !== null) {
    sources.push(configPath)
    const data = readTomlData(configText)
    const sections = tomlSectionsFromData(data.root)
    for (const diagnostic of data.diagnostics) skippedRows.push({ ...diagnostic, source: configPath, serverKey: diagnostic.keyPath[0] === "mcp_servers" ? diagnostic.keyPath[1] : undefined })
    // Indexed by the header's own key path, so a server whose TOML key needs
    // quotes — `[mcp_servers."a.b"]`, `[mcp_servers."a b"]` — is read as the
    // one server it is instead of being lost to a dotted-name match.
    const byPath = new Map<string, Record<string, CodevalancheDesktopTomlValue>>()
    for (const section of sections.values()) byPath.set(JSON.stringify(section.segments), section.values)
    const subTable = (segments: readonly string[]) => byPath.get(JSON.stringify(segments)) ?? {}
    for (const { segments, values } of sections.values()) {
      const sectionName = segments.join(".")
      if (segments.length === 2 && segments[0] === "mcp_servers") {
        const name = segments[1]!
        const invalid = skippedRows.some(row => row.serverKey === name || row.serverKey === undefined)
          || (Object.hasOwn(values, "enabled") && typeof values.enabled !== "boolean")
          || (Object.hasOwn(values, "command") && typeof values.command !== "string")
          || (Object.hasOwn(values, "url") && typeof values.url !== "string")
          || (Object.hasOwn(values, "args") && (!Array.isArray(values.args) || values.args.some(value => typeof value !== "string")))
          || [values.env, values.http_headers].some(value => value !== undefined && (!isRecord(value) || Object.values(value).some(item => typeof item !== "string")))
        if (invalid) {
          if (!skippedRows.some(row => row.serverKey === name)) skippedRows.push({ source: configPath, serverKey: name, keyPath: segments, line: 0, reason: "unsupported_mcp_transport_or_enabled" })
          continue
        }
        const env = { ...(isRecord(values.env) ? values.env : {}), ...subTable(["mcp_servers", name, "env"]) }
        const stringEnv: Record<string, string> = {}
        for (const [key, value] of Object.entries(env)) if (typeof value === "string") stringEnv[key] = value
        const headerTable = subTable(["mcp_servers", name, "http_headers"])
        const headers = Object.keys(headerTable).length > 0
          ? headerTable
          : (isRecord(values.http_headers) ? values.http_headers : {})
        const stringHeaders: Record<string, string> = {}
        for (const [key, value] of Object.entries(headers)) if (typeof value === "string") stringHeaders[key] = value
        const transport = normalizeCodevalancheDesktopPluginMcpTransport(
          typeof values.url === "string"
            ? { type: "http", url: values.url, headers: stringHeaders }
            : { command: values.command, args: values.args, env: stringEnv },
        )
        if (!transport) { skippedRows.push({ source: configPath, serverKey: name, keyPath: segments, line: 0, reason: "mcp_transport_missing_or_invalid" }); continue }
        entries.push({
          id: `mcp:codex:${name}`,
          kind: "mcp",
          name,
          // The TOML section key of Codex's own configuration, kept verbatim.
          nativeKey: name,
          description: "~/.codex/config.toml",
          origin: "codex",
          sourceLabel: "Codex",
          catalogId: null,
          iconId: "mcp",
          enabled: values.enabled !== false,
          harnessManaged: false,
          harnesses: ["claude-code", "codex"],
          mcp: transport,
          pluginDir: null,
          builtinToolNames: [],
          addedAt: now,
          updatedAt: now,
        })
        continue
      }
      const pluginMatch = /^plugins\.(.+)$/u.exec(sectionName)
      if (pluginMatch) {
        const pluginKey = pluginMatch[1]!
        const [pluginName, marketplace] = pluginKey.split("@")
        entries.push({
          id: `skill:codex:${pluginKey}`,
          kind: "plugin",
          name: pluginName || pluginKey,
          nativeKey: null,
          description: "",
          origin: "codex",
          sourceLabel: marketplace || "Codex",
          catalogId: null,
          iconId: "skill",
          enabled: values.enabled === true,
          // Codex resolves its plugin cache itself; Codevalanche has no
          // launch-line way to add or remove a Codex plugin.
          harnessManaged: true,
          harnesses: ["codex"],
          mcp: null,
          pluginDir: null,
          builtinToolNames: [],
          addedAt: now,
          updatedAt: now,
        })
      }
    }
  }
  return { entries, sources, mcpListRead: configText !== null, skippedRows }
}

/**
 * The `mcp_servers` keys `<codexHome>/config.toml` defines, for the Codex
 * launch projection (D3). An absent or unreadable file defines none — which is
 * exactly the isolated local-model / API-key / gateway home. Only section
 * names are read; no value leaves this function.
 */
export async function readCodevalancheDesktopCodexHomeMcpServerKeys(input: {
  codexHome: string
  readText?: (filePath: string) => Promise<string | null>
}): Promise<Set<string>> {
  const readText = input.readText ?? createCodevalancheDesktopPluginImportFs().readText
  const text = await readText(path.join(input.codexHome, "config.toml")).catch(() => null)
  const keys = new Set<string>()
  if (text === null) return keys
  for (const section of parseCodevalancheDesktopTomlSectionPaths(text).values()) {
    if (section.segments[0] === "mcp_servers" && section.segments.length === 2) keys.add(section.segments[1]!)
  }
  return keys
}

/** Merges imported entries: existing rows keep their enable state and stamps. */
export function mergeCodevalancheDesktopPluginImport(
  document: CodevalancheDesktopPluginRegistryDocument,
  imported: CodevalancheDesktopPluginImportResult,
  input: { source: "claude-code" | "codex"; now?: string },
): { document: CodevalancheDesktopPluginRegistryDocument; added: number; updated: number } {
  const now = input.now ?? new Date().toISOString()
  let added = 0
  let updated = 0
  let next = document
  if (imported.mcpListRead && !imported.skippedRows?.length) {
    // The harness's MCP list was read, so it is the whole truth about which of
    // its servers exist. A row from an earlier import that this one no longer
    // produces — a server deleted in Claude Code, or a project server an older
    // build flattened into a global row — goes, with its overrides, instead of
    // lingering as a definition nobody holds any more.
    const producedIds = new Set(imported.entries.map((entry) => entry.id))
    for (const stale of document.entries) {
      if (stale.origin !== input.source || stale.kind !== "mcp" || producedIds.has(stale.id)
        || imported.skippedRows?.some(row => row.serverKey === (stale.nativeKey ?? stale.name))) continue
      next = removeCodevalancheDesktopPluginEntry(next, stale.id) ?? next
    }
  }
  for (const entry of imported.entries) {
    const existing = document.entries.find((candidate) => candidate.id === entry.id)
    if (existing) {
      updated += 1
      const authority = (row: CodevalancheDesktopPluginEntry) => JSON.stringify({
        mcp: row.mcp, pluginDir: row.pluginDir, harnesses: [...row.harnesses].sort(),
        projectPath: row.projectPath ?? null, nativeKey: row.nativeKey, kind: row.kind,
        manifestRevision: row.manifestRevision ?? null,
      })
      const changed = authority(existing) !== authority(entry)
      if (changed) {
        // A changed executable, endpoint or scope needs a fresh explicit enable.
        // Removing and restoring the row also drops every workspace approval.
        next = removeCodevalancheDesktopPluginEntry(next, entry.id) ?? next
      }
      next = upsertCodevalancheDesktopPluginEntry(next, {
        ...entry,
        enabled: changed ? false : existing.enabled,
        addedAt: existing.addedAt,
        updatedAt: now,
      })
    } else {
      added += 1
      next = upsertCodevalancheDesktopPluginEntry(next, entry)
    }
  }
  return {
    document: {
      ...next,
      claudeMcpAuthority: next.claudeMcpAuthority || (input.source === "claude-code" && imported.mcpListRead),
      imports: { ...next.imports, [input.source === "claude-code" ? "claudeCode" : "codex"]: now },
    },
    added,
    updated,
  }
}

/**
 * Undoes every import (audit B, D6): the way back from "Codevalanche owns the
 * Claude Code MCP list".
 *
 * Import never wrote to Claude Code's or Codex's own files — it only read
 * them — so giving each harness its own configuration back means ceasing to
 * override it: every row that came FROM a harness goes (servers, plugins and
 * skills alike, with their workspace overrides), `claudeMcpAuthority` is
 * dropped so Claude runs lose `--strict-mcp-config`, and the import stamps
 * are cleared. What the user added here or installed from the directory is
 * theirs and stays.
 */
export function undoCodevalancheDesktopPluginImport(
  document: CodevalancheDesktopPluginRegistryDocument,
): { document: CodevalancheDesktopPluginRegistryDocument; removed: number } {
  let next = document
  let removed = 0
  for (const entry of document.entries) {
    if (entry.origin !== "claude-code" && entry.origin !== "codex") continue
    const without = removeCodevalancheDesktopPluginEntry(next, entry.id)
    if (!without) continue
    next = without
    removed += 1
  }
  return {
    document: { ...next, claudeMcpAuthority: false, imports: { claudeCode: null, codex: null } },
    removed,
  }
}

export function createCodevalancheDesktopPluginImportFs(): CodevalancheDesktopPluginImportFs {
  return {
    readText: async (filePath) => {
      try {
        const file = await open(filePath, "r")
        try {
          const maximum = 4 * 1024 * 1024
          const stat = await file.stat()
          if (!stat.isFile() || stat.size > maximum) return null
          const bytes = Buffer.alloc(maximum + 1)
          let length = 0
          while (length < bytes.length) {
            const read = await file.read(bytes, length, bytes.length - length, null)
            if (read.bytesRead === 0) break
            length += read.bytesRead
          }
          return length > maximum ? null : bytes.toString("utf8", 0, length)
        } finally { await file.close() }
      } catch {
        return null
      }
    },
    listDirectories: async (dirPath) => {
      try {
        const { readdir } = await import("node:fs/promises")
        const entries = await readdir(dirPath, { withFileTypes: true })
        return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
      } catch {
        return []
      }
    },
  }
}

export function resolveCodevalancheDesktopPluginImportHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
}
