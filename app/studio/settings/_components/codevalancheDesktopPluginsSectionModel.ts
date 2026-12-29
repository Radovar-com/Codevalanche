import type { ConnectorAction } from "../../../../lib/generated/contracts/workspace-routes/plugin-operations.ts"
import type { ConnectorDisconnectReceipt } from "../../../../lib/generated/contracts/connector-disconnect-receipt.ts"
import { connectDesktopService, type ConnectorReply } from "../../../../lib/client-runtime/codevalancheConnectorWait.ts"
import type {
  CodevalancheDesktopPluginAvailability,
} from "@/lib/desktop/plugins/index.ts"
import { createCodevalancheSettingsMessage, type CodevalancheSettingsMessage } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { isCodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import type {
  CodevalancheDesktopPluginHarness,
  CodevalancheDesktopPluginKind,
  CodevalancheDesktopPluginOrigin,
} from "@/lib/desktop/codevalancheDesktopPluginRegistry.ts"

type CodevalancheConnectorStatus = Readonly<{
  connectorId: string
  entryId: string
  state: "connected" | "needs_sign_in"
  accountLabel: string | null
  connectedAt: string
}>

/** Client-side shape of `GET /api/codevalanche-desktop/plugins` (MCP secrets already redacted). */
export type CodevalancheDesktopPluginsRegistryEntryView = Readonly<{
  id: string
  kind: CodevalancheDesktopPluginKind
  name: string
  description: string
  origin: CodevalancheDesktopPluginOrigin
  sourceLabel: string
  catalogId: string | null
  iconId: string
  enabled: boolean
  effectiveEnabled: boolean
  workspaceOverride: boolean | null
  harnessManaged: boolean
  harnesses: readonly CodevalancheDesktopPluginHarness[]
  mcp:
    | Readonly<{ type: "http"; url: string; headerNames: readonly string[] }>
    | Readonly<{ type: "stdio"; command: string; args: readonly string[]; envNames: readonly string[] }>
    | null
  pluginDir: string | null
  builtinToolNames: readonly string[]
  /** The project a row imported from Claude Code is limited to, when it is. */
  projectPath?: string | null
  /** Only the native registry can admit a check for a local, credential-free endpoint. */
  localCheck?: string | null
  localScope?: string | null
  projectInScope?: boolean | null
  /** Set when this server did not start in the latest run that tried it. */
  launchSignals?: Readonly<Record<string, { issue: "failed" | "needs_sign_in" | null; at?: number } | null>>
  launchProblems?: Readonly<Record<string, "failed" | "needs_sign_in">>
  startupProblem?: "failed" | "needs_sign_in" | null
}>

export type CodevalancheDesktopPluginsCatalogEntryView = Readonly<{
  id: string
  kind: CodevalancheDesktopPluginKind
  name: string
  descriptionKey: string
  iconId: string
  sourceLabel: string
  sourceUrl: string
  installKind: "mcp-http" | "claude-plugin" | "codex-plugin" | "builtin" | "coming-soon"
  requiresDiscovery?: boolean
  installUrl: string | null
  installCommand: string | null
  availability: CodevalancheDesktopPluginAvailability
  matchedEntryIds: readonly string[]
  verifiedAt: string
  sources: readonly string[]
  /**
   * Hosted rows only (lane O): "available" offers Connect (in-app sign-in);
   * "hidden" rows cannot complete a sign-in from Codevalanche today and are
   * omitted unless supported via an agent-side setup. Older answers may omit this.
   */
  connect?: Readonly<{ state: "available" | "hidden" | "token"; reason?: string }> | null
}>

/** What a launch of one harness would carry, as the route reports it. */
type CodevalancheDesktopPluginsLaunchView = Readonly<{
  enabledEntryIds: readonly string[]
  /** Rows whose effective state this harness would NOT enforce. */
  harnessManagedEntryIds?: readonly string[]
}>

export type CodevalancheDesktopPluginsSnapshot = Readonly<{
  ok: boolean
  workspaceId: string | null
  registry: Readonly<{
    claudeMcpAuthority: boolean
    imports: Readonly<{ claudeCode: string | null; codex: string | null }>
    entries: readonly CodevalancheDesktopPluginsRegistryEntryView[]
  }>
  catalog: readonly CodevalancheDesktopPluginsCatalogEntryView[]
  /** Offered only for an active official Figma server with a managed Codex client. */
  codexAvailable?: readonly string[]
  gitSignInAvailable?: boolean
  gitSignedIn?: boolean
  figmaCodexLoginAvailable?: boolean
  /** Absent from an older route answer; the rows then carry no launch note. */
  launch?: Readonly<{
    claudeCode: CodevalancheDesktopPluginsLaunchView
    codex: CodevalancheDesktopPluginsLaunchView
  }>
  /** Lane O: connected services. Absent from an older route answer. */
  connectors?: Readonly<{
    storeAvailable: boolean
    pendingConnectorIds: readonly string[]
    items: readonly CodevalancheConnectorStatus[]
  }>
  platform: string
}>

export type CodevalancheDesktopPluginsTab = "plugins" | "mcps"

export const CODEVALANCHE_DESKTOP_PLUGINS_TABS: readonly CodevalancheDesktopPluginsTab[] = ["plugins", "mcps"]

export type CodevalancheDesktopPluginsImportReceipt = Readonly<{
  summary: CodevalancheSettingsMessage
  warning: CodevalancheSettingsMessage | null
}>

export function buildCodevalancheDesktopPluginsImportReceipt(payload: unknown): CodevalancheDesktopPluginsImportReceipt {
  const imported = (payload as { imported?: Record<string, {
    added: number; updated: number; skippedRows?: readonly unknown[]
  }> }).imported ?? {}
  let added = 0
  let updated = 0
  let skippedDiagnostics = 0
  for (const count of Object.values(imported)) {
    added += count.added
    updated += count.updated
    if (Array.isArray(count.skippedRows)) skippedDiagnostics += count.skippedRows.length
  }
  return {
    summary: createCodevalancheSettingsMessage("settings.plugins.importResult", { added, updated }),
    warning: skippedDiagnostics > 0
      ? createCodevalancheSettingsMessage("settings.plugins.importSkippedDiagnostics", { count: skippedDiagnostics })
      : null,
  }
}

type CodevalancheDesktopPluginsRowToggle =
  | "editable"
  | "harness-managed"
  | "settings-managed"
  | "builtin"
  | "not-installed"

export type CodevalancheDesktopPluginsRow = Readonly<{
  rowId: string
  installReview?: ReturnType<typeof createPluginInstallReview>
  entry: CodevalancheDesktopPluginsRegistryEntryView | null
  catalog: CodevalancheDesktopPluginsCatalogEntryView | null
  kind: CodevalancheDesktopPluginKind
  name: string
  description: string
  sourceLabel: string
  iconId: string
  toggle: CodevalancheDesktopPluginsRowToggle
  effectiveEnabled: boolean
  availability: CodevalancheDesktopPluginAvailability | null
  /**
   * Built-in rows only: the Settings page that owns the capability, and the
   * state READ FROM that page's own setting — null when it is not known. The
   * registry's constant `enabled: true` for a built-in is never shown (audit
   * B, D2): the real switch lives on that page and defaults to off.
   */
  settingsSection?: CodevalancheDesktopPluginsSettingsSection | null
  settingsState?: boolean | null
  /**
   * Lane O: a service that signs in from Codevalanche. On a directory row the
   * state is "not_connected" (the row offers Connect); on an installed row it
   * is the stored sign-in's state, or "not_connected" for a row added before
   * sign-in existed.
   */
  connector?: CodevalancheDesktopPluginsRowConnector | null
}>

export type CodevalancheDesktopPluginsRowConnector = Readonly<{
  connectorId: string
  /** "unavailable": the stored sign-ins cannot be read now, so nothing is known about this one. */
  state: "connected" | "needs_sign_in" | "not_connected" | "unavailable"
  accountLabel: string | null
}>

export type CodevalancheDesktopPluginsSettingsSection = "computerUse" | "browser"

// The list and the details drawer share the same install callback. Only a
// synchronous click inside the review may submit, once, for this snapshot's row.
function createPluginInstallReview() {
  let approved = false
  return {
    confirm(install: () => void) {
      approved = true
      try { install() } finally { approved = false }
    },
    consume() {
      const allowed = approved
      approved = false
      return allowed
    },
  }
}

/**
 * The real state of the two built-in capabilities, read by the Settings panel
 * from the same settings object the Computer Use and Browser pages render.
 * A value that is not known is null, and the row then shows no state at all.
 */
export type CodevalancheDesktopPluginsBuiltinSettings = Readonly<{
  computerUse: boolean | null
  browser: boolean | null
}>

function resolveCodevalancheDesktopPluginsSettingsSection(
  entry: Pick<CodevalancheDesktopPluginsRegistryEntryView, "id" | "kind">,
): CodevalancheDesktopPluginsSettingsSection | null {
  if (entry.kind !== "builtin") return null
  if (entry.id === "builtin:computer-use") return "computerUse"
  if (entry.id === "builtin:browser") return "browser"
  return null
}

/**
 * The scope the LIST switch acts on (audit B, D5).
 *
 * The list shows the state in the open workspace. It used to send a GLOBAL
 * change every time, so on a row whose workspace override differed from the
 * global state a click changed nothing and the switch snapped back. Now: a
 * row with an override in this workspace is changed there (which drops the
 * override when it comes back into line with "Enabled everywhere"); a row
 * without one changes everywhere, as before. Either way the switch the user
 * clicked ends in the position they clicked it to.
 */
export function resolveCodevalancheDesktopPluginsListToggleScope(
  entry: Pick<CodevalancheDesktopPluginsRegistryEntryView, "workspaceOverride">,
  workspaceId: string | null,
): "global" | "workspace" {
  return workspaceId && typeof entry.workspaceOverride === "boolean" ? "workspace" : "global"
}

/**
 * What an import has done to this registry, for the notice and the "Undo
 * import" control (audit B, D6). `managing` is the strong form: Claude Code
 * runs get `--strict-mcp-config`, so the Claude Code MCP list is this page's.
 */
export function readCodevalancheDesktopPluginsImportState(
  snapshot: CodevalancheDesktopPluginsSnapshot | null,
): "none" | "imported" | "managing" {
  if (!snapshot?.registry) return "none"
  if (snapshot.registry.claudeMcpAuthority) return "managing"
  const imports = snapshot.registry.imports ?? { claudeCode: false, codex: false }
  const entries = Array.isArray(snapshot.registry?.entries) ? snapshot.registry.entries : []
  const importedRows = entries.some((entry) => entry.origin === "claude-code" || entry.origin === "codex")
  return imports.claudeCode || imports.codex || importedRows ? "imported" : "none"
}

function matchesTab(kind: CodevalancheDesktopPluginKind, tab: CodevalancheDesktopPluginsTab): boolean {
  return tab === "mcps" ? kind === "mcp" : kind !== "mcp"
}

function matchesQuery(row: { name: string; description: string; sourceLabel: string }, query: string): boolean {
  if (!query) return true
  const haystack = `${row.name} ${row.description} ${row.sourceLabel}`.toLowerCase()
  return query.split(/\s+/u).every((token) => haystack.includes(token))
}

/**
 * The harnesses that would NOT apply this row's switch on their next launch.
 *
 * A switch the run cannot reach is not a disabled tool, so the row says which
 * harness keeps the last word instead of letting the position stand for the
 * state. Only harnesses the row actually targets are considered.
 */
export function resolveCodevalancheDesktopPluginsUnenforceableHarnesses(
  snapshot: CodevalancheDesktopPluginsSnapshot | null,
  entry: CodevalancheDesktopPluginsRegistryEntryView,
): CodevalancheDesktopPluginHarness[] {
  const launch = snapshot?.launch
  if (!launch) return []
  const unenforceable: CodevalancheDesktopPluginHarness[] = []
  for (const harness of ["claude-code", "codex"] as const) {
    if (!entry.harnesses.includes(harness)) continue
    const plan = harness === "codex" ? launch.codex : launch.claudeCode
    if (plan.harnessManagedEntryIds?.includes(entry.id)) unenforceable.push(harness)
  }
  return unenforceable
}

function resolveCodevalancheDesktopPluginsRowToggle(
  entry: CodevalancheDesktopPluginsRegistryEntryView,
): CodevalancheDesktopPluginsRowToggle {
  // Both built-ins are switched on their own Settings pages; the Browser row
  // used to be "builtin" with a note saying it was always available, which
  // contradicted its own description (audit B, D2).
  if (entry.kind === "builtin") return resolveCodevalancheDesktopPluginsSettingsSection(entry) ? "settings-managed" : "builtin"
  // Owner, 17 Oct 2026: a plugin Claude Code or Codex loads on its own is
  // switched off for real at launch (`--settings` / `-c plugins.<key>`), so
  // its switch works like every other one instead of sitting disabled.
  if (entry.harnessManaged && !(entry.kind === "plugin" && (entry.origin === "claude-code" || entry.origin === "codex"))) {
    return "harness-managed"
  }
  return "editable"
}

/**
 * Two lists: what is in the registry (installed) and what the directory still
 * offers. A catalog row that a registry entry satisfies is folded into that
 * entry so a thing is never listed twice.
 */
export function buildCodevalancheDesktopPluginsRows(input: {
  snapshot: CodevalancheDesktopPluginsSnapshot | null
  tab: CodevalancheDesktopPluginsTab
  query: string
  describeCatalog: (descriptionKey: string) => string
  builtinSettings?: CodevalancheDesktopPluginsBuiltinSettings | null
}): { installed: CodevalancheDesktopPluginsRow[]; directory: CodevalancheDesktopPluginsRow[] } {
  if (!input.snapshot) return { installed: [], directory: [] }
  const query = input.query.trim().toLowerCase()
  const catalogList = Array.isArray(input.snapshot.catalog) ? input.snapshot.catalog : []
  const registryEntries = Array.isArray(input.snapshot.registry?.entries) ? input.snapshot.registry.entries : []
  const catalogByEntryId = new Map<string, CodevalancheDesktopPluginsCatalogEntryView>()
  for (const catalog of catalogList) {
    for (const entryId of catalog.matchedEntryIds ?? []) {
      if (!catalogByEntryId.has(entryId)) catalogByEntryId.set(entryId, catalog)
    }
  }
  const connectorItems = Array.isArray(input.snapshot.connectors?.items) ? input.snapshot.connectors.items : []
  // Claude ships these four capabilities as one package. Keep all four
  // names and descriptions searchable, including after installation.
  const formats = catalogList.filter(item => item.installKind === "claude-plugin"
    && item.installCommand?.endsWith("document-skills@anthropic-agent-skills"))
  const packageName = formats.map(item => item.name).join(" · ")
  const packageCopy = formats.map(item => input.describeCatalog(item.descriptionKey)).join(" ")
  const installed: CodevalancheDesktopPluginsRow[] = []
  for (const entry of registryEntries) {
    if (!matchesTab(entry.kind, input.tab)) continue
    const catalog = catalogByEntryId.get(entry.id) ?? null
    const connector = resolveCodevalancheDesktopPluginsRowConnector({
      entry, catalog, items: connectorItems, storeAvailable: input.snapshot.connectors?.storeAvailable,
    })
    const documentPackage = formats.length > 1 && entry.id === "skill:claude-code:document-skills@anthropic-agent-skills"
    // A built-in's own registry text is English only; the catalog says the same in the reader's language.
    const translated = catalog ? input.describeCatalog(catalog.descriptionKey) : ""
    const description = documentPackage ? packageCopy
      : entry.kind === "builtin" ? translated || entry.description : entry.description || translated
    const settingsSection = resolveCodevalancheDesktopPluginsSettingsSection(entry)
    const settingsState = settingsSection ? (input.builtinSettings?.[settingsSection] ?? null) : null
    const row: CodevalancheDesktopPluginsRow = {
      rowId: entry.id,
      entry,
      catalog,
      kind: entry.kind,
      name: documentPackage ? packageName : catalog && entry.kind === "builtin" ? catalog.name : entry.name,
      description,
      sourceLabel: entry.sourceLabel,
      iconId: catalog?.iconId ?? entry.iconId,
      toggle: resolveCodevalancheDesktopPluginsRowToggle(entry),
      // A built-in's state is its Settings page's, never the registry's.
      effectiveEnabled: settingsSection ? settingsState === true : entry.projectInScope !== false && entry.effectiveEnabled,
      availability: catalog?.availability ?? "installed",
      settingsSection,
      settingsState,
      connector,
    }
    if (matchesQuery(row, query)) installed.push(row)
  }
  const directory: CodevalancheDesktopPluginsRow[] = []
  const pendingFormats = formats.filter(item => !item.matchedEntryIds?.length)
  for (const catalog of catalogList) {
    if (catalog.installKind === "codex-plugin" && (catalog.requiresDiscovery || input.snapshot.codexAvailable)
      && !input.snapshot.codexAvailable?.includes(catalog.id)) continue
    const documentPackage = pendingFormats.length > 1 && pendingFormats.includes(catalog)
    if (documentPackage && pendingFormats[0] !== catalog) continue
    if ((catalog.matchedEntryIds ?? []).length > 0) continue
    // A directory row must offer an action the user can finish today.
    if (catalog.installKind === "coming-soon" || catalog.availability === "coming_soon") continue
    if (!matchesTab(catalog.kind, input.tab)) continue
    // The Figma panel and Settings install the same official MCP server.
    // Its OAuth flow belongs to the agent, so this row only offers Install.
    const agentFigma = catalog.id === "figma" && catalog.installKind === "mcp-http"
      && catalog.installUrl === "https://mcp.figma.com/mcp" && catalog.connect?.reason === "approved_clients_only"
    if (catalog.connect?.state === "hidden" && !agentFigma) continue
    const row: CodevalancheDesktopPluginsRow = {
      rowId: `catalog:${catalog.id}`,
      ...(catalog.kind === "plugin" ? { installReview: createPluginInstallReview() } : {}),
      entry: null,
      catalog,
      kind: catalog.kind,
      name: documentPackage ? packageName : catalog.name,
      description: documentPackage ? packageCopy : input.describeCatalog(catalog.descriptionKey),
      sourceLabel: catalog.sourceLabel,
      iconId: catalog.iconId,
      toggle: "not-installed",
      effectiveEnabled: false,
      availability: catalog.availability,
      connector: catalog.connect?.state === "available"
        ? { connectorId: catalog.id, state: "not_connected", accountLabel: null }
        : null,
    }
    if (matchesQuery(row, query)) directory.push(row)
  }
  return { installed, directory }
}

/**
 * The sign-in state of an installed row that is a connectable service: its
 * stored sign-in (matched by row id, then by service), or "not_connected",
 * or "unavailable" when the stored sign-ins cannot be read.
 * Null for every other row.
 */
export function resolveCodevalancheDesktopPluginsRowConnector(input: {
  entry: CodevalancheDesktopPluginsRegistryEntryView
  catalog: CodevalancheDesktopPluginsCatalogEntryView | null
  items: readonly CodevalancheConnectorStatus[]
  storeAvailable?: boolean
}): CodevalancheDesktopPluginsRowConnector | null {
  const byEntry = input.items.find((item) => item.entryId === input.entry.id)
  if (byEntry) return { connectorId: byEntry.connectorId, state: byEntry.state, accountLabel: byEntry.accountLabel }
  if (input.catalog?.connect?.state !== "available" || input.entry.mcp?.type !== "http") return null
  const byService = input.items.find((item) => item.connectorId === input.catalog!.id)
  if (byService) return { connectorId: byService.connectorId, state: byService.state, accountLabel: byService.accountLabel }
  return { connectorId: input.catalog.id, state: input.storeAvailable === false ? "unavailable" : "not_connected", accountLabel: null }
}

/** What the page says when a sign-in does not finish, as a Settings bundle key. */
export function resolveCodevalancheDesktopConnectorFailureKey(error: string | null | undefined): string {
  switch (error) {
    case "denied":
      return "settings.plugins.connector.error.denied"
    case "timeout":
      return "settings.plugins.connector.error.timeout"
    case "not_supported":
    case "insecure_endpoint":
    case "unknown_connector":
      return "settings.plugins.connector.error.notSupported"
    case "store_unavailable":
      return "settings.plugins.connector.error.storeUnavailable"
    case "registry_refused":
      return "settings.plugins.connector.error.registryRefused"
    default:
      return "settings.plugins.connector.error.failed"
  }
}

type ConnectorBrowserHost = {
  codevalancheDesktop?: { openExternal?: (url: string) => Promise<{ ok?: boolean } | undefined> }
  open?: (url: string, target: string, features: string) => unknown
}

/**
 * Opens a service's sign-in page in the SYSTEM browser: the desktop shell's
 * `openExternal` (ShellExecuteW, http/https only), else a new browser window
 * when the page runs in a plain browser. Kept in this Node-free module so the
 * Settings section needs no further import.
 *
 * Inside the desktop app a failed `openExternal` is NOT retried with
 * `window.open`: that would put the service's password page inside
 * Codevalanche's own webview, which RFC 8252 §8.12 rules out for sign-in.
 */
export async function openCodevalancheDesktopConnectorSignInPage(url: string, globalLike: unknown): Promise<boolean> {
  const host = (globalLike ?? {}) as ConnectorBrowserHost
  const openExternal = host.codevalancheDesktop?.openExternal
  if (typeof openExternal === "function") {
    const result = await openExternal(url).catch(() => ({ ok: false }))
    return result?.ok !== false
  }
  if (typeof host.open === "function") {
    host.open(url, "_blank", "noopener,noreferrer")
    return true
  }
  return false
}

/**
 * The header's "N of M enabled". It used to leave every built-in out, so with
 * only the Browser switched on the header said "0 of 0 enabled" above a row
 * that said On. A built-in whose Settings page state is known now counts, with
 * that page's state -- the same state its row draws; one whose state is not
 * known is still left out, as its row shows no state either.
 */
export function countCodevalancheDesktopPluginsEnabled(
  snapshot: CodevalancheDesktopPluginsSnapshot | null,
  builtinSettings?: CodevalancheDesktopPluginsBuiltinSettings | null,
  tab?: CodevalancheDesktopPluginsTab,
): { enabled: number; total: number } {
  if (!snapshot) return { enabled: 0, total: 0 }
  let enabled = 0
  let total = 0
  for (const entry of Array.isArray(snapshot.registry?.entries) ? snapshot.registry.entries : []) {
    if (tab && !matchesTab(entry.kind, tab)) continue
    if (entry.kind === "builtin") {
      const section = resolveCodevalancheDesktopPluginsSettingsSection(entry)
      const state = section ? (builtinSettings?.[section] ?? null) : null
      if (state === null) continue
      total += 1
      if (state) enabled += 1
      continue
    }
    total += 1
    if (entry.projectInScope !== false && entry.effectiveEnabled) enabled += 1
  }
  return { enabled, total }
}

export function summarizeCodevalancheDesktopPluginTransport(
  entry: CodevalancheDesktopPluginsRegistryEntryView,
): string | null {
  if (entry.mcp?.type === "http") return entry.mcp.url
  if (entry.mcp?.type === "stdio") return [entry.mcp.command, ...entry.mcp.args].join(" ")
  return entry.pluginDir
}

/** The exact body sent for a toggle, so the workspace scope is never guessed. */
export function buildCodevalancheDesktopPluginToggleRequest(input: {
  entryId: string
  enabled: boolean
  workspaceId: string | null
  scope: "global" | "workspace"
}): Record<string, unknown> {
  return {
    action: "set_enabled",
    entryId: input.entryId,
    enabled: input.enabled,
    ...(input.scope === "workspace" && input.workspaceId ? { scope: "workspace", workspaceId: input.workspaceId } : {}),
  }
}

/**
 * BUG-P28: who may publish a Plugins snapshot on screen.
 *
 * Every GET or POST answer carries a full copy of the saved registry as it was
 * when that request was served. Answers can arrive in any order, so:
 * - each request is numbered when it starts, and an answer only publishes if
 *   no later-started request has published already;
 * - the caller drops answers whose workspace scope is no longer on screen;
 * - when mutations (or a read) overlap in one scope, the numbering alone
 *   cannot know the server's commit order, so once they have all settled the
 *   section reads the authoritative saved registry again.
 */

type CodevalancheDesktopPluginsSnapshotTicket = {
  readonly scope: string
  readonly sequence: number
}

export type CodevalancheDesktopPluginsSnapshotFence = {
  /** A read is starting; it marks overlapping mutations for reconciliation. */
  beginRead(scope: string): CodevalancheDesktopPluginsSnapshotTicket
  /** A mutation is starting in this scope. */
  beginMutation(scope: string): CodevalancheDesktopPluginsSnapshotTicket
  /** True when this answer may replace what is shown; records it as shown. */
  publish(ticket: CodevalancheDesktopPluginsSnapshotTicket): boolean
  /** A mutation settled (success or failure); true when a reconciling read is due. */
  endMutation(ticket: CodevalancheDesktopPluginsSnapshotTicket): boolean
}

export function createCodevalancheDesktopPluginsSnapshotFence(): CodevalancheDesktopPluginsSnapshotFence {
  let issued = 0
  let published = 0
  const scopes = new Map<string, { inFlight: number; reconcile: boolean }>()
  const scopeState = (scope: string) => {
    let state = scopes.get(scope)
    if (!state) {
      state = { inFlight: 0, reconcile: false }
      scopes.set(scope, state)
    }
    return state
  }
  return {
    beginRead(scope) {
      const pending = scopes.get(scope)
      if (pending && pending.inFlight > 0) pending.reconcile = true
      return { scope, sequence: ++issued }
    },
    beginMutation(scope) {
      const state = scopeState(scope)
      state.inFlight += 1
      if (state.inFlight > 1) state.reconcile = true
      return { scope, sequence: ++issued }
    },
    publish(ticket) {
      if (ticket.sequence <= published) return false
      published = ticket.sequence
      return true
    },
    endMutation(ticket) {
      const state = scopeState(ticket.scope)
      state.inFlight = Math.max(0, state.inFlight - 1)
      if (state.inFlight > 0 || !state.reconcile) return false
      state.reconcile = false
      return true
    },
  }
}

type PluginsTranslate = (key: string, values?: Readonly<Record<string, string | number>>) => string

export function createCodevalancheDesktopPluginsLabels(
  translate: PluginsTranslate,
  harnessLabels: Readonly<Record<string, string>>,
) {
  function tabLabel(tab: CodevalancheDesktopPluginsTab): string {
    if (tab === "mcps") return translate("settings.plugins.tabs.mcps")
    return translate("settings.plugins.tabs.plugins")
  }

  function availabilityLabel(availability: CodevalancheDesktopPluginsRow["availability"]): string | null {
    if (availability === "installed") return translate("settings.plugins.availability.installed")
    if (availability === "available") return translate("settings.plugins.availability.available")
    if (availability === "needs_auth") return translate("settings.plugins.availability.needsAuth")
    if (availability === "not_available_on_windows") return translate("settings.plugins.availability.notAvailableOnWindows")
    if (availability === "coming_soon") return translate("settings.plugins.availability.comingSoon")
    return null
  }

  function kindLabel(kind: CodevalancheDesktopPluginsRow["kind"]): string {
    if (kind === "mcp") return translate("settings.plugins.kind.mcp")
    if (kind === "plugin") return translate("settings.plugins.tabs.plugins")
    return translate("settings.plugins.kind.builtin")
  }

  function hostedSignInNote(catalogId: string): string | null {
    // Figma's own description points to the Codex login in Browser.
    if (catalogId === "figma") return null
    return catalogId === "google-drive" || catalogId === "gmail"
      ? translate("settings.plugins.installHint.googleNotInApp")
      : translate("settings.plugins.installHint.signInNotInApp")
  }

  function connectorStatusText(connector: CodevalancheDesktopPluginsRowConnector): string {
    if (connector.state === "connected") {
      return connector.accountLabel
        ? translate("settings.plugins.connector.status.connectedAs", { account: connector.accountLabel })
        : translate("settings.plugins.connector.status.connected")
    }
    if (connector.state === "needs_sign_in") return translate("settings.plugins.connector.status.needsSignIn")
    if (connector.state === "unavailable") return translate("settings.providers.statusUnavailable")
    return translate("settings.plugins.connector.status.notConnected")
  }

  function connectorActionLabel(row: CodevalancheDesktopPluginsRow, connecting: boolean): string {
    if (connecting) return translate("settings.plugins.connector.waiting")
    if (row.toggle === "not-installed") return translate("settings.plugins.connector.connect")
    return row.connector?.state === "needs_sign_in"
      ? translate("settings.plugins.connector.signInAgain")
      : translate("settings.plugins.connector.signIn")
  }

  function installHint(row: CodevalancheDesktopPluginsRow): string | null {
    const catalog = row.catalog
    if (!catalog) return null
    if (row.connector) return translate("settings.plugins.connector.connectHint")
    if (catalog.availability === "coming_soon") return translate("settings.plugins.installHint.comingSoon")
    if (catalog.availability === "not_available_on_windows") return translate("settings.plugins.availability.notAvailableOnWindows")
    if (catalog.installKind === "mcp-http") return hostedSignInNote(catalog.id)
    if (catalog.installKind === "claude-plugin") return translate("settings.plugins.installHint.claudePlugin")
    if (catalog.installKind === "codex-plugin") return translate("settings.plugins.installHint.codexPlugin")
    return null
  }

  function settingsStateLabel(state: boolean | null | undefined): string | null {
    if (state === true) return translate("settings.plugins.state.on")
    if (state === false) return translate("settings.plugins.state.off")
    return null
  }

  function harnessNames(harnesses: readonly string[]): string {
    return harnesses.map((harness) => harnessLabels[harness] ?? harness).join(", ")
  }

  return {
    tabLabel,
    availabilityLabel,
    kindLabel,
    hostedSignInNote,
    connectorStatusText,
    connectorActionLabel,
    installHint,
    settingsStateLabel,
    harnessNames,
  }
}

/**
 * Lane O sign-in flow: start -> open system browser -> bounded wait loop -> reload.
 */
export async function runCodevalancheDesktopConnectorSignIn(input: {
  row: CodevalancheDesktopPluginsRow
  postConnector: (body: ConnectorAction, signal: AbortSignal) => Promise<ConnectorReply>
  signal?: AbortSignal
  openSignInPage: typeof openCodevalancheDesktopConnectorSignInPage
  resolveFailureKey: typeof resolveCodevalancheDesktopConnectorFailureKey
  isMounted: () => boolean
  hasActiveSignIn: () => boolean
  setConnectingState: (next: { connectorId: string; name: string; pendingId: string | null } | null) => void
  setError: (value: string | null) => void
  setNotice: (value: string | null) => void
  reload: () => Promise<void>
  translate: PluginsTranslate
  globalLike: unknown
}) {
  const connector = input.row.connector
  if (!connector || input.hasActiveSignIn()) return
  const name = input.row.name
  input.setConnectingState({ connectorId: connector.connectorId, name, pendingId: null })
  input.setError(null)
  input.setNotice(null)
  try {
    const result = await connectDesktopService({
      connectorId: connector.connectorId,
      signal: input.signal,
      post: input.postConnector,
      onPending: pendingId => input.setConnectingState({ connectorId: connector.connectorId, name, pendingId }),
      open: url => input.openSignInPage(url, input.globalLike),
    })
    if (!input.isMounted() || result.state === "cancelled" || input.signal?.aborted) return
    if (result.state === "connected") {
      input.setNotice(input.translate("settings.plugins.connector.connected", { name }))
      await input.reload()
    } else {
      const key = result.state === "expired" ? "settings.plugins.connector.error.expired"
        : result.state === "browserFailed" ? "settings.plugins.connector.error.browserFailed"
        : result.error ? input.resolveFailureKey(result.error) : "settings.plugins.connector.error.failed"
      input.setError(input.translate(key, { name }))
    }
  } catch {
    if (input.isMounted() && !input.signal?.aborted) input.setError(input.translate("settings.plugins.connector.error.failed", { name }))
  } finally {
    input.setConnectingState(null)
  }
}

/** Lane O: revoke at the service when it offers that, then delete here. */
export async function runCodevalancheDesktopConnectorDisconnect(input: {
  row: CodevalancheDesktopPluginsRow
  postConnector: (body: ConnectorAction) => Promise<ConnectorReply>
  setBusyRowId: (rowId: string | null) => void
  setError: (value: string | null) => void
  setNotice: (value: string | null) => void
  clearSelectedRow: () => void
  reload: () => Promise<void>
  translate: PluginsTranslate
}) {
  const connector = input.row.connector
  if (!connector) return
  input.setBusyRowId(input.row.rowId)
  input.setError(null)
  input.setNotice(null)
  try {
    const result = await input.postConnector({ action: "disconnect", connectorId: connector.connectorId })
    if (!result.ok) {
      input.setError(input.translate("settings.plugins.connector.disconnectFailed", { name: input.row.name }))
      return
    }
    const revoked = (result.payload as Partial<ConnectorDisconnectReceipt>).revoked
    input.setNotice(revoked === "no"
      ? input.translate("settings.plugins.connector.disconnectedNotConfirmed", { name: input.row.name })
      : revoked === "not_offered"
        ? input.translate("settings.plugins.connector.disconnectedNotOffered", { name: input.row.name })
        : input.translate("settings.plugins.connector.disconnected", { name: input.row.name }))
    input.clearSelectedRow()
    await input.reload()
  } catch {
    input.setError(input.translate("settings.plugins.connector.disconnectFailed", { name: input.row.name }))
  } finally {
    input.setBusyRowId(null)
  }
}

type PluginsPostResult =
  | (CodevalancheDesktopPluginsSnapshot & {
    imported?: Record<string, { added: number; updated: number }>
    installCommand?: string | null
    entryId?: string
  })
  | null

export function createCodevalancheDesktopPluginsRowActions(input: {
  workspaceId: string | null
  post: (body: Record<string, unknown>) => Promise<PluginsPostResult>
  buildToggleRequest: typeof buildCodevalancheDesktopPluginToggleRequest
  buildImportReceipt: typeof buildCodevalancheDesktopPluginsImportReceipt
  setBusyRowId: (rowId: string | null) => void
  setImporting: (value: boolean) => void
  setImportConfirmOpen: (value: boolean) => void
  setUndoConfirmOpen: (value: boolean) => void
  setSelectedRowId: (rowId: string | null) => void
  setError: (value: string | null) => void
  setNotice: (value: string | CodevalancheDesktopPluginsImportReceipt | null) => void
  translate: PluginsTranslate
}) {
  const toggle = async (row: CodevalancheDesktopPluginsRow, enabled: boolean, scope: "global" | "workspace") => {
    if (!row.entry) return
    input.setBusyRowId(row.rowId)
    input.setError(null)
    try {
      await input.post(input.buildToggleRequest({
        entryId: row.entry.id,
        enabled,
        workspaceId: input.workspaceId,
        scope,
      }))
    } catch {
      input.setError(input.translate("settings.plugins.saveFailed"))
    } finally {
      input.setBusyRowId(null)
    }
  }

  const install = async (row: CodevalancheDesktopPluginsRow) => {
    if (!row.catalog) return
    if (row.catalog.installKind === "claude-plugin" || row.catalog.installKind === "codex-plugin") {
      if (row.entry || row.toggle !== "not-installed" || row.catalog.matchedEntryIds?.length) return
      if (!row.installReview?.consume()) {
        input.setSelectedRowId(row.rowId)
        return
      }
    }
    input.setBusyRowId(row.rowId)
    input.setError(null)
    try {
      const payload = await input.post({ action: "install_catalog", catalogId: row.catalog.id })
      if (!payload) return
      if (payload.entryId) input.setSelectedRowId(payload.entryId)
    } catch (error) {
      const harness = row.catalog.installKind === "claude-plugin" ? "Claude Code" : row.catalog.installKind === "codex-plugin" ? "Codex" : null
      input.setError(isCodevalancheSettingsError(error, "plugin_marketplace_unavailable")
        ? input.translate("settings.plugins.access.market")
        : harness && isCodevalancheSettingsError(error, "plugin_install_failed")
        ? input.translate("settings.plugins.installFailed", { name: row.name, harness })
        : input.translate("settings.plugins.saveFailed"))
    } finally {
      input.setBusyRowId(null)
    }
  }

  const remove = async (row: CodevalancheDesktopPluginsRow) => {
    if (!row.entry) return
    input.setBusyRowId(row.rowId)
    input.setError(null)
    input.setNotice(null)
    try {
      if (!await input.post({ action: "remove", entryId: row.entry.id })) return
      input.setSelectedRowId(null)
      input.setNotice(input.translate("settings.plugins.removed", { name: row.name }))
    } catch {
      input.setError(input.translate("settings.plugins.saveFailed"))
    } finally {
      input.setBusyRowId(null)
    }
  }

  const importAll = async () => {
    input.setImportConfirmOpen(false)
    input.setImporting(true)
    input.setError(null)
    input.setNotice(null)
    try {
      const payload = await input.post({ action: "import", source: "all" })
      if (!payload) return
      input.setNotice(input.buildImportReceipt(payload))
    } catch {
      input.setError(input.translate("settings.plugins.saveFailed"))
    } finally {
      input.setImporting(false)
    }
  }

  const undoImport = async () => {
    input.setUndoConfirmOpen(false)
    input.setImporting(true)
    input.setError(null)
    input.setNotice(null)
    try {
      if (!await input.post({ action: "undo_import" })) return
      input.setSelectedRowId(null)
      input.setNotice(input.translate("settings.plugins.undoImportResult"))
    } catch {
      input.setError(input.translate("settings.plugins.saveFailed"))
    } finally {
      input.setImporting(false)
    }
  }

  return { toggle, install, remove, importAll, undoImport }
}
