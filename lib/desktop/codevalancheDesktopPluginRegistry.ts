import {
  isCodevalancheDesktopPluginEntryInScope,
  resolveCodevalancheDesktopPluginEffectiveEnabled,
  type CodevalancheDesktopPluginEntry,
  type CodevalancheDesktopPluginRegistryDocument,
  type CodevalancheDesktopPluginPolicyRefusal,
} from "./codevalancheDesktopPluginRegistryModel.ts"
export {
  importCodevalancheDesktopPluginsFromClaudeCode,
  parseCodevalancheDesktopTomlSectionPaths,
  parseCodevalancheDesktopTomlSections,
  importCodevalancheDesktopPluginsFromCodex,
  readCodevalancheDesktopCodexHomeMcpServerKeys,
  mergeCodevalancheDesktopPluginImport,
  undoCodevalancheDesktopPluginImport,
  createCodevalancheDesktopPluginImportFs,
  resolveCodevalancheDesktopPluginImportHome,
} from "./codevalancheDesktopPluginImport.ts"
export type {
  CodevalancheDesktopPluginImportFs,
  CodevalancheDesktopPluginImportResult,
  CodevalancheDesktopTomlValue,
  CodevalancheDesktopTomlSection,
} from "./codevalancheDesktopPluginImport.ts"
export {
  resolveCodevalancheDesktopPluginRegistryPath,
  resolveCodevalancheDesktopPluginSecretsPath,
  readCodevalancheDesktopPluginRegistry,
  writeCodevalancheDesktopPluginRegistry,
} from "./codevalancheDesktopPluginRegistryStore.ts"
export type { CodevalancheDesktopPluginRegistryStoreDeps } from "./codevalancheDesktopPluginRegistryStore.ts"
export {
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FILE_NAME,
  CODEVALANCHE_DESKTOP_BUILTIN_PLUGIN_ENTRIES,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  createClosedCodevalancheDesktopPluginRegistryDocument,
  isCodevalancheDesktopPluginEntryId,
  normalizeCodevalancheDesktopPluginMcpTransport,
  normalizeCodevalancheDesktopPluginEntry,
  isCodevalancheDesktopPluginEntryInScope,
  normalizeCodevalancheDesktopPluginRegistryDocument,
  resolveCodevalancheDesktopPluginEffectiveEnabled,
  setCodevalancheDesktopPluginEnabled,
  upsertCodevalancheDesktopPluginEntry,
  removeCodevalancheDesktopPluginEntry,
  createCodevalancheDesktopUserMcpPluginEntry,
} from "./codevalancheDesktopPluginRegistryModel.ts"
export type {
  CodevalancheDesktopPluginKind,
  CodevalancheDesktopPluginOrigin,
  CodevalancheDesktopPluginHarness,
  CodevalancheDesktopPluginEntry,
  CodevalancheDesktopPluginRegistryDocument,
  CodevalancheDesktopPluginPolicyRefusal,
} from "./codevalancheDesktopPluginRegistryModel.ts"
export type { CodevalancheDesktopPluginMcpTransport } from "./codevalancheDesktopPluginContracts.ts"
export { buildCodevalancheDesktopPluginTransportDraft } from "./codevalancheDesktopPluginContracts.ts"
// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
// Every save holds the registry mutation lock for its whole write (both files);
// the at-rest migration above takes the same lock only when it is free.
// ---------------------------------------------------------------------------
// Import from an existing Claude Code / Codex setup
// ---------------------------------------------------------------------------
// A deliberately small TOML reader: sections, dotted/quoted section names,
// strings, string arrays, booleans, numbers and inline tables of strings. It
// covers what `~/.codex/config.toml` holds for MCP servers and plugins and
// leaves anything else untouched rather than guessing.
// ---------------------------------------------------------------------------
// Launch projection
// ---------------------------------------------------------------------------

/**
 * Why an enabled Codex row was left OUT of the launch.
 *
 * `env_vars` is an allowlist of NAMES that Codex resolves from its own
 * environment, and the name it reads is the name the server receives — so the
 * key a stdio server asks for cannot be renamed the way an HTTP header's
 * variable can. When two rows want the same key with different values, or the
 * key is one the run itself owns, no channel is left that keeps the value off
 * the command line, and the row is refused instead of leaked.
 */
type CodevalancheDesktopPluginCodexSecretRefusalReason =
  | "mcp_env_key_invalid"
  | "mcp_env_key_reserved"
  | "mcp_env_key_conflict"

type CodevalancheDesktopPluginCodexSecretRefusal = Readonly<{
  entryId: string
  serverName: string
  envKey: string
  reason: CodevalancheDesktopPluginCodexSecretRefusalReason
}>

export type CodevalancheDesktopPluginLaunchPlan = Readonly<{
  harness: "claude-code" | "codex"
  enabledEntryIds: readonly string[]
  /** Claude `mcp.json` shape: `{ mcpServers: { name: {...} } }`. */
  mcpServers: Readonly<Record<string, Record<string, unknown>>>
  pluginDirs: readonly string[]
  strictMcp: boolean
  /** TOML projection retained for registry inspection; NEVER passed on argv. */
  codexConfigOverrides: readonly string[]
  /** Per-thread JSON-RPC configuration. URLs and arguments can contain secrets. */
  codexThreadConfig?: Readonly<Record<string, unknown>>
  /**
   * Secret values the Codex spawn carries in its ENVIRONMENT BLOCK.
   *
   * `codexConfigOverrides` NAMES these variables — `env_vars` for a stdio
   * server's `env`, `env_http_headers` for an HTTP server's headers — and Codex
   * resolves them from its own environment when it starts the server. The
   * values never appear in `codexConfigOverrides`, because a command line is
   * readable by every account on the machine through `Win32_Process.CommandLine`
   * and `/proc/<pid>/cmdline` while a process environment block is not. That
   * difference is the entire reason this field exists.
   */
  codexSecretEnv: Readonly<Record<string, string>>
  /**
   * Enabled Codex rows this launch refused to name, and why.
   *
   * Codex resolves an `env_vars` name that is absent from its environment to
   * nothing and starts the server ANYWAY — verified against codex-cli 0.154.0,
   * which launched a probe server with the named variable missing rather than
   * failing. So a row whose secret has no channel is dropped from the launch
   * entirely: never started without its credentials, and never fallen back to
   * putting the value on argv.
   */
  codexSecretRefusals: readonly CodevalancheDesktopPluginCodexSecretRefusal[]
  /**
   * Entries whose effective state this launch CANNOT enforce on the harness.
   *
   * A toggle that only moves our registry is not a disabled tool. When the
   * harness keeps its own authority over what loads — Claude Code without
   * strict MCP is the shipped case — the row is harness-managed for that
   * launch and must be presented as such rather than reported as applied.
   */
  harnessManagedEntryIds: readonly string[]
  /**
   * Claude Code only: plugins Claude Code enables on its own that are switched
   * off here. Passed as `--settings {"enabledPlugins":{"<key>":false}}`, which
   * Claude Code merges per plugin over the user's own settings (measured on
   * 2.1.302 with `claude plugin list`). Optional so a plan built elsewhere
   * without it means none.
   */
  claudeDisabledPluginKeys?: readonly string[]
  /**
   * Set when the stored policy could not be read, so this plan carries nothing
   * (M5). Optional: a plan built from a document that was handed in directly
   * has no policy read behind it and says nothing about one.
   */
  refusal?: CodevalancheDesktopPluginPolicyRefusal | null
}>

function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/gu, "\\u007f")
}
function tomlInlineTable(value: Readonly<Record<string, string>>): string {
  return `{ ${Object.entries(value).map(([key, entry]) => `${tomlKey(key)} = ${tomlString(entry)}`).join(", ")} }`
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : tomlString(key)
}

function tomlStringArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(", ")}]`
}

/**
 * Prefix for the variables this projection MINTS for HTTP headers.
 *
 * It contains `SECRET` on purpose. Codex's own default
 * `shell_environment_policy` excludes `*KEY*`, `*SECRET*` and `*TOKEN*`, so a
 * variable named this way is kept out of the environment Codex hands its shell
 * tool as well as off the command line: the model cannot read back a header it
 * was never meant to see.
 */
export const CODEVALANCHE_DESKTOP_CODEX_MCP_SECRET_ENV_PREFIX = "CODEVALANCHE_MCP_SECRET_"

/**
 * Names the RUN owns. A server asking for one of these cannot be given it:
 * overwriting `CODEX_HOME` or `OPENAI_API_KEY` in the child environment would
 * redirect the harness's own home or replace its credential.
 */
const CODEVALANCHE_DESKTOP_CODEX_RESERVED_MCP_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH", "PATHEXT", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
])

function isCodevalancheDesktopCodexMcpEnvKeyWellFormed(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)
}

/**
 * Windows environment blocks are CASE-INSENSITIVE, so `Token` and `TOKEN` are
 * ONE variable to the OS even though a JS record keeps them apart. Collisions
 * are detected the way the OS resolves them, not the way the record stores them.
 */
function codevalancheDesktopCodexEnvKeyIdentity(key: string): string {
  return key.toUpperCase()
}

function sanitizeCodevalancheDesktopCodexEnvKeyFragment(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").toUpperCase() || "X"
}

/**
 * A name for a server Codevalanche itself declares to Codex.
 *
 * ONLY for a definition with no native identity. A server imported from
 * `config.toml` is addressed by `nativeKey` and is never passed through here:
 * rewriting an existing key produces an override for a server that does not
 * exist and leaves the real one loaded.
 *
 * Codex's own `mcp add` accepts letters, digits and `- _ : @ / .`; this keeps
 * to the narrower `[A-Za-z0-9_-]` because a `.` cannot be addressed by `-c` at
 * all. There is no length cap: codex-cli 0.154.0 loads and addresses a
 * 65-character key.
 */
function sanitizeCodevalancheDesktopCodexMcpServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/gu, "_") || "server"
}

/**
 * Whether a Codex `-c mcp_servers.<name>.<field>=<value>` override can reach
 * the server whose configuration key is `name`.
 *
 * Measured against codex-cli 0.154.0: the argument is split on the FIRST `=`
 * and the key on every `.`, both as raw text with no TOML awareness. So a key
 * holding neither character is addressed by writing it unquoted — spaces,
 * `/`, `:`, `@` and any length all reach their server — while a key holding
 * `.` or `=` cannot be addressed in any spelling: `"a.b"`, `'a.b'` and `a\.b`
 * each split into segments and the run fails to load its configuration.
 */
export function isCodevalancheDesktopCodexMcpServerNameAddressable(name: string): boolean {
  return name.length > 0 && !/[.=\r\n]/u.test(name)
}

/**
 * The key this entry owns in `harness`'s own configuration, or null when the
 * harness has no definition of its own for it.
 *
 * Ownership is per harness: a row imported from Claude Code is not one of
 * Codex's servers, so it may not be handed a `mcp_servers.<key>` that Codex's
 * configuration already uses — that is the whole difference between overriding
 * a definition and quietly replacing it.
 */
function resolveCodevalancheDesktopPluginNativeKey(
  entry: CodevalancheDesktopPluginEntry,
  harness: "claude-code" | "codex",
): string | null {
  if (entry.kind !== "mcp" || !entry.mcp) return null
  if (entry.origin !== harness) return null
  return entry.nativeKey
}

/**
 * Directory services only the agents' own clients may sign in to (Figma lets
 * only the clients in its MCP catalog connect: Codevalanche cannot, Codex and
 * Claude Code can). Their sign-in happens in the harness, so the run must use
 * the server name that sign-in is stored under.
 */
const HARNESS_SIGN_IN_CATALOG_IDS: ReadonlySet<string> = new Set(["figma"])

/**
 * Such a row runs under its catalog id ("figma"): the name the vendor's own
 * instructions and each harness's own sign-in use (`codex mcp login figma`,
 * `claude mcp login figma`, Claude Code's /mcp), so a sign-in done there is
 * the one the run finds. Null for every other row, which keeps its name.
 */
export function resolveCodevalancheDesktopPluginCatalogLaunchName(entry: CodevalancheDesktopPluginEntry): string | null {
  if (entry.origin !== "catalog" || !entry.catalogId || !HARNESS_SIGN_IN_CATALOG_IDS.has(entry.catalogId)) return null
  return entry.catalogId
}

/** First free name in `base`, `base_2`, `base_3`, …: same inputs, same answer. */
function allocateCodevalancheDesktopPluginLaunchName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

export function projectCodevalancheDesktopPluginLaunch(input: {
  document: CodevalancheDesktopPluginRegistryDocument
  workspaceId: string | null | undefined
  harness: "claude-code" | "codex"
  /** From `readCodevalancheDesktopPluginRegistry`. Non-null refuses the launch. */
  policyRefusal?: CodevalancheDesktopPluginPolicyRefusal | null
  /**
   * The directory the run works in. A project-scoped row (`projectPath`)
   * reaches the launch only when this is that project or inside it; without
   * it, no project-scoped row reaches the launch at all.
   */
  workspaceRoot?: string | null
  /**
   * Codex only: the `mcp_servers` keys the configuration of the Codex home
   * THIS run launches with actually defines, or null/absent when that is not
   * known.
   *
   * WHY (audit B, D3). A disabled imported Codex server is switched off with a
   * bare `-c mcp_servers.<key>.enabled=false`, which only works when the home
   * being launched holds a definition under that key. Local-model, API-key and
   * gateway runs launch with their own `CODEX_HOME`, whose `config.toml` names
   * a model provider and no server; codex-cli 0.156.0 then refuses to load its
   * configuration at all ("invalid transport in `mcp_servers.<key>`") and the
   * run never starts. Such an override is only emitted for a key in this set.
   */
  codexHomeServerKeys?: ReadonlySet<string> | null
}): CodevalancheDesktopPluginLaunchPlan {
  if (input.policyRefusal) {
    // Fail CLOSED. A policy that cannot be read authorizes nothing: no server
    // is named on the launch line, no plugin directory is added, and the
    // refusal travels with the plan so the caller can say why.
    return {
      harness: input.harness,
      enabledEntryIds: [],
      mcpServers: {},
      pluginDirs: [],
      strictMcp: false,
      codexConfigOverrides: [],
      codexSecretEnv: {},
      codexSecretRefusals: [],
      harnessManagedEntryIds: [],
      refusal: input.policyRefusal,
    }
  }
  const enabledEntryIds: string[] = []
  const mcpServers: Record<string, Record<string, unknown>> = Object.create(null)
  const pluginDirs: string[] = []
  const codexConfigOverrides: string[] = []
  const codexThreadConfig: Record<string, unknown> = {}
  const codexSecretEnv: Record<string, string> = {}
  const codexSecretRefusals: CodevalancheDesktopPluginCodexSecretRefusal[] = []
  /** Every env key already promised to a server, keyed by the OS's own identity. */
  const claimedCodexEnvKeys = new Map<string, string>()
  let mintedCodexSecretEnvCount = 0
  const harnessManagedEntryIds: string[] = []
  const claudeDisabledPluginKeys: string[] = []
  /**
   * Every key this harness's own configuration already uses, reserved before
   * anything is allocated — a disabled definition's key included, because the
   * harness still holds that definition and the key still names it.
   *
   * Nothing from another origin is ever given one of these: a server this app
   * adds may collide by display name, never by identity.
   */
  const reservedNames = new Set<string>()
  // A project-scoped row of another project is not part of this launch at
  // all: it neither reserves a name nor reaches the command line.
  const inLaunch = (entry: CodevalancheDesktopPluginEntry) =>
    entry.harnesses.includes(input.harness) && isCodevalancheDesktopPluginEntryInScope(entry, input.workspaceRoot)
  for (const entry of input.document.entries) {
    if (!inLaunch(entry)) continue
    const nativeKey = resolveCodevalancheDesktopPluginNativeKey(entry, input.harness)
    if (nativeKey) reservedNames.add(nativeKey)
  }
  /**
   * A server the harness ALREADY knows about from its own configuration.
   *
   * Skipping a disabled row is enough for a server only this app declares —
   * never mentioning it is not declaring it. It is NOT enough for one imported
   * from the harness's own config: that definition stays enabled there, so
   * Disabled in this app left the tool loaded. Those rows need the state said
   * out loud, in both directions.
   */
  const declaredByHarnessConfig = (entry: CodevalancheDesktopPluginEntry) =>
    entry.kind === "mcp" && Boolean(entry.mcp) && (entry.origin === "codex" || entry.origin === "claude-code")
  for (const entry of input.document.entries) {
    if (!inLaunch(entry)) continue
    if (!resolveCodevalancheDesktopPluginEffectiveEnabled(input.document, entry, input.workspaceId)) {
      // Owner, 17 Oct 2026: a plugin the harness loads on its own is switched
      // off for real, not shown as a switch that cannot move. Claude Code
      // takes it in `--settings`; Codex in a `-c plugins.<key>.enabled=false`
      // emitted after the server passes below.
      const harnessPluginKey = resolveCodevalancheDesktopHarnessPluginKey(entry, input.harness)
      if (harnessPluginKey && input.harness === "claude-code") claudeDisabledPluginKeys.push(harnessPluginKey)
      // Codex takes an explicit `-c mcp_servers.<name>.enabled=false`, emitted
      // below. Claude Code can only enforce it through strict MCP; without that
      // authority the row is the harness's, and this plan says so.
      if (declaredByHarnessConfig(entry) && input.harness === "claude-code" && !input.document.claudeMcpAuthority) {
        harnessManagedEntryIds.push(entry.id)
      }
      continue
    }
    if (entry.kind === "mcp" && entry.mcp) {
      const nativeKey = resolveCodevalancheDesktopPluginNativeKey(entry, input.harness)
      if (input.harness === "claude-code") {
        // `mcpServers` is keyed by server name, and a second row writing the
        // same key would replace the first without a word. The harness's own
        // definition keeps its key; anything else gets one of its own.
        let name = nativeKey
        if (!name) {
          name = allocateCodevalancheDesktopPluginLaunchName(resolveCodevalancheDesktopPluginCatalogLaunchName(entry) ?? (entry.name.trim() || "server"), reservedNames)
          reservedNames.add(name)
        }
        enabledEntryIds.push(entry.id)
        mcpServers[name] = entry.mcp.type === "http"
          ? { type: "http", url: entry.mcp.url, ...(Object.keys(entry.mcp.headers).length ? { headers: entry.mcp.headers } : {}) }
          : { command: entry.mcp.command, args: [...entry.mcp.args], ...(Object.keys(entry.mcp.env).length ? { env: entry.mcp.env } : {}) }
      } else {
        let name: string
        if (nativeKey) {
          // An override for a definition that already exists addresses it by
          // the key it already has; it never renames its own target.
          if (!isCodevalancheDesktopCodexMcpServerNameAddressable(nativeKey)) {
            harnessManagedEntryIds.push(entry.id)
            continue
          }
          name = nativeKey
        } else {
          name = allocateCodevalancheDesktopPluginLaunchName(
            resolveCodevalancheDesktopPluginCatalogLaunchName(entry) ?? sanitizeCodevalancheDesktopCodexMcpServerName(entry.name),
            reservedNames,
          )
          reservedNames.add(name)
        }
        // Built ASIDE, and committed only once every secret this row carries
        // has a channel that is not the command line. A row that cannot be
        // given its credentials is not launched at all: nothing starts
        // half-configured, and nothing falls back to argv.
        const rowOverrides: string[] = [`mcp_servers.${name}.enabled=true`]
        const rowConfig: Record<string, unknown> = { [`mcp_servers.${name}.enabled`]: true }
        const rowSecretEnv: Array<readonly [string, string]> = []
        let rowRefusal: CodevalancheDesktopPluginCodexSecretRefusal | null = null
        if (entry.mcp.type === "http") {
          rowOverrides.push(`mcp_servers.${name}.url=${tomlString(entry.mcp.url)}`)
          rowConfig[`mcp_servers.${name}.url`] = entry.mcp.url
          const headerEnvRefs: Record<string, string> = {}
          for (const [header, value] of Object.entries(entry.mcp.headers)) {
            // `env_http_headers` maps a header to WHATEVER variable holds it,
            // so this name is ours to choose. Minted unique, it can never
            // collide with another row or with a name the run already owns —
            // which is why an HTTP header never has to be refused below.
            mintedCodexSecretEnvCount += 1
            const envKey = `${CODEVALANCHE_DESKTOP_CODEX_MCP_SECRET_ENV_PREFIX}H${mintedCodexSecretEnvCount}_${sanitizeCodevalancheDesktopCodexEnvKeyFragment(header)}`
            headerEnvRefs[header] = envKey
            rowSecretEnv.push([envKey, value])
          }
          if (Object.keys(headerEnvRefs).length) {
            rowOverrides.push(`mcp_servers.${name}.env_http_headers=${tomlInlineTable(headerEnvRefs)}`)
            rowConfig[`mcp_servers.${name}.env_http_headers`] = headerEnvRefs
          }
        } else {
          rowOverrides.push(`mcp_servers.${name}.command=${tomlString(entry.mcp.command)}`)
          rowOverrides.push(`mcp_servers.${name}.args=[${entry.mcp.args.map(tomlString).join(", ")}]`)
          rowConfig[`mcp_servers.${name}.command`] = entry.mcp.command
          rowConfig[`mcp_servers.${name}.args`] = [...entry.mcp.args]
          const envKeys: string[] = []
          for (const [key, value] of Object.entries(entry.mcp.env)) {
            // `env_vars` names are read from Codex's environment AND handed to
            // the server under the same name, so this one cannot be renamed.
            if (!isCodevalancheDesktopCodexMcpEnvKeyWellFormed(key)) {
              rowRefusal = { entryId: entry.id, serverName: name, envKey: key, reason: "mcp_env_key_invalid" }
              break
            }
            const identity = codevalancheDesktopCodexEnvKeyIdentity(key)
            if (CODEVALANCHE_DESKTOP_CODEX_RESERVED_MCP_ENV_KEYS.has(identity) || identity.startsWith("CODEVALANCHE_")) {
              rowRefusal = { entryId: entry.id, serverName: name, envKey: key, reason: "mcp_env_key_reserved" }
              break
            }
            const claimed = claimedCodexEnvKeys.get(identity)
            if (claimed !== undefined && claimed !== value) {
              rowRefusal = { entryId: entry.id, serverName: name, envKey: key, reason: "mcp_env_key_conflict" }
              break
            }
            envKeys.push(key)
            rowSecretEnv.push([key, value])
          }
          if (!rowRefusal && envKeys.length) {
            rowOverrides.push(`mcp_servers.${name}.env_vars=${tomlStringArray(envKeys)}`)
            rowConfig[`mcp_servers.${name}.env_vars`] = envKeys
          }
        }
        if (rowRefusal) {
          // Not enabled, not named, not spawned — and the reason travels with
          // the plan, so the caller can say WHICH server did not load and why
          // rather than leaving a switch showing On over a tool that is absent.
          codexSecretRefusals.push(rowRefusal)
          continue
        }
        enabledEntryIds.push(entry.id)
        // Said out loud, always. A server the user enabled here may be
        // `enabled = false` in the harness's own config, and emitting only the
        // command would leave it refusing to load with the switch showing On.
        for (const override of rowOverrides) codexConfigOverrides.push(override)
        Object.assign(codexThreadConfig, rowConfig)
        for (const [key, value] of rowSecretEnv) {
          codexSecretEnv[key] = value
          claimedCodexEnvKeys.set(codevalancheDesktopCodexEnvKeyIdentity(key), value)
        }
      }
      continue
    }
    if (entry.kind === "plugin" && input.harness === "claude-code" && entry.pluginDir && !entry.harnessManaged) {
      enabledEntryIds.push(entry.id)
      pluginDirs.push(entry.pluginDir)
    }
  }
  // A SECOND pass for the Codex rows that are off. It runs after the enabled
  // ones on purpose: the names they were given must not shift because a
  // disabled row now also needs one, so nothing about an enabled launch moves.
  if (input.harness === "codex") {
    for (const entry of input.document.entries) {
      if (!inLaunch(entry)) continue
      if (resolveCodevalancheDesktopPluginEffectiveEnabled(input.document, entry, input.workspaceId)) continue
      // The exact native key, so the override lands on the definition Codex's
      // own config already holds rather than creating a second one. A row from
      // anywhere else needs no mention at all: Codex has no definition of it,
      // so leaving it off the launch line is already off. Naming it would
      // declare a server that does not exist — and, before this, could take
      // the key of one that does.
      const nativeKey = resolveCodevalancheDesktopPluginNativeKey(entry, "codex")
      if (!nativeKey) continue
      // D3: the same reasoning for the HOME being launched. A server the
      // launched configuration does not define is already off there, and a
      // bare `enabled=false` for it makes Codex refuse to load its
      // configuration and the run fail before it starts.
      if (input.codexHomeServerKeys && !input.codexHomeServerKeys.has(nativeKey)) continue
      if (!isCodevalancheDesktopCodexMcpServerNameAddressable(nativeKey)) {
        harnessManagedEntryIds.push(entry.id)
        continue
      }
      codexConfigOverrides.push(`mcp_servers.${nativeKey}.enabled=false`)
      codexThreadConfig[`mcp_servers.${nativeKey}.enabled`] = false
    }
    // Codex's own plugins that are off here. Only ever `false`: Codex resolves
    // its plugin cache outside the launched home, so turning one ON from the
    // launch line could load it into a run (a local model's) that never had
    // it. A key Codex does not know is ignored by codex-cli 0.156.1.
    for (const entry of input.document.entries) {
      if (!inLaunch(entry)) continue
      if (resolveCodevalancheDesktopPluginEffectiveEnabled(input.document, entry, input.workspaceId)) continue
      const pluginKey = resolveCodevalancheDesktopHarnessPluginKey(entry, "codex")
      if (!pluginKey) continue
      if (!isCodevalancheDesktopCodexMcpServerNameAddressable(pluginKey)) {
        harnessManagedEntryIds.push(entry.id)
        continue
      }
      codexConfigOverrides.push(`plugins.${pluginKey}.enabled=false`)
      codexThreadConfig[`plugins.${pluginKey}.enabled`] = false
    }
  }
  return {
    harness: input.harness,
    enabledEntryIds,
    mcpServers: { ...mcpServers },
    pluginDirs,
    strictMcp: input.harness === "claude-code" && input.document.claudeMcpAuthority,
    codexConfigOverrides,
    codexThreadConfig,
    codexSecretEnv,
    codexSecretRefusals,
    harnessManagedEntryIds,
    claudeDisabledPluginKeys,
  }
}

/**
 * The key a harness knows one of ITS OWN plugins by (`name@marketplace`), or
 * null when the row is not a plugin that harness loads by itself.
 */
function resolveCodevalancheDesktopHarnessPluginKey(
  entry: CodevalancheDesktopPluginEntry,
  harness: "claude-code" | "codex",
): string | null {
  if (entry.kind !== "plugin" || !entry.harnessManaged || entry.origin !== harness) return null
  const prefix = `skill:${harness}:`
  if (!entry.id.startsWith(prefix)) return null
  const key = entry.id.slice(prefix.length)
  return key.length > 0 && !/[\r\n]/u.test(key) ? key : null
}

export function buildCodevalancheDesktopPluginClaudeCliArgs(input: {
  plan: CodevalancheDesktopPluginLaunchPlan
  /** Path of the per-run `mcp.json` written from `plan.mcpServers`. */
  mcpConfigPath: string | null
}): string[] {
  const args: string[] = []
  for (const dir of input.plan.pluginDirs) args.push("--plugin-dir", dir)
  const disabledPlugins = input.plan.claudeDisabledPluginKeys ?? []
  if (disabledPlugins.length > 0) {
    args.push("--settings", JSON.stringify({ enabledPlugins: Object.fromEntries(disabledPlugins.map((key) => [key, false])) }))
  }
  if (input.plan.strictMcp) args.push("--strict-mcp-config")
  if (input.mcpConfigPath && Object.keys(input.plan.mcpServers).length > 0) {
    args.push("--mcp-config", input.mcpConfigPath)
  }
  return args
}

export function buildCodevalancheDesktopPluginCodexAppServerArgs(plan: CodevalancheDesktopPluginLaunchPlan): string[] {
  // 0.156.1 accepts config on thread/start, thread/resume AND thread/fork.
  // Even an innocuous-looking URL/argument may carry a credential.
  // Preserve startup-time native plugin toggles; they contain no MCP data.
  return plan.codexConfigOverrides.filter(value => /^plugins\.[^.=\r\n]+\.enabled=false$/u.test(value)).flatMap(value => ["-c", value])
}

export function buildCodevalancheDesktopPluginCodexThreadConfig(plan: CodevalancheDesktopPluginLaunchPlan): Readonly<Record<string, unknown>> {
  return plan.codexThreadConfig ?? {}
}

export function buildCodevalancheDesktopPluginClaudeMcpConfigDocument(plan: CodevalancheDesktopPluginLaunchPlan): string {
  return JSON.stringify({ mcpServers: plan.mcpServers }, null, 2)
}
