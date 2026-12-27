import { readModePanel } from "../../../lib/generated/contracts/workspace-routes/service-panel-reads.ts"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
  CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS,
  resolveCodevalancheNativePermissionCatalogHarness,
  supportsCodevalancheNativePermissionHarnessDefault,
  type CodevalancheNativePermissionCatalog,
  type CodevalancheNativePermissionProfile,
} from "../../../lib/ai/codevalancheNativePermission.ts"
import {
  normalizeCodevalancheHarnessPermissionModeReport,
  type CodevalancheHarnessPermissionModeReport,
} from "../../../lib/agent/codevalancheHarnessPermissionModeReport.ts"
import { resolveCodevalancheHarnessPermissionModeRowId } from "../../../lib/agent/codevalancheHarnessPermissionModeRow.ts"
import type { CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
// Relative on purpose: Node tests load this module without the app's `@/` alias.
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import {
  describeCodevalancheStudioPermissionModePresentation,
  listCodevalancheStudioPermissionModeIds,
  resolveCodevalancheStudioHarnessDefaultPermissionModeId,
  type CodevalancheStudioNativePermissionIcon,
  type CodevalancheStudioPermissionModeTone,
} from "./codevalancheStudioPermissionModes.ts"

export type { CodevalancheStudioNativePermissionIcon }

/** Discovery status describes effective policy, never persisted grants. */
export type CodevalancheStudioNativePermissionDiscoveryStatus = "idle" | "loading" | "ready" | "cached" | "refreshing" | "error"

export type CodevalancheStudioNativePermissionScope = {
  tenantId: string
  userId: string
  workspaceId: string
  workspaceRoot: string
  modelId?: string | null
  modelChoice?: CodevalancheRunModelChoice
  harnessId: string | null
  connectionId: string | null
  authorityEpoch: string
}

/**
 * The permission request may start beside model discovery when the server
 * render already supplied a durable model preference. A speculative binding
 * never invents an account connection: the live catalog atomically replaces
 * all three fields, and the hook's scope key withdraws the earlier policy
 * before it can satisfy Send.
 *
 * N29, 13 Oct: unless the list the composer holds already has the durable
 * model's row. The container renders first with the account-adjusted list
 * replayed from the discovery cache, and one render later its selection
 * resolves against that same list to that same row; so the row's own harness
 * and connection are not invented, they are the binding the live selection
 * will carry. Reading them here makes the first catalog visit's request the
 * real one, instead of a connection-less request (answered from another
 * server slot, never valid for a connection) superseded ~50 ms later by the
 * real one queued behind every other boot read. A row that names no
 * connection binds none, and a durable model with no row keeps the rule above.
 */
export function resolveCodevalancheStudioBootPermissionBinding(input: {
  liveModelId: string | null
  liveHarnessId: string | null
  liveConnectionId: string | null
  durableModelId: string | null
  listedModels?: readonly {
    readonly id: string
    readonly modelChoice?: { readonly harnessId?: string | null; readonly connectionId?: string | null } | null
  }[]
}): { modelId: string | null; harnessId: string | null; connectionId: string | null } {
  const durableModelId = input.durableModelId?.trim() || null
  const listedDurable = !input.liveModelId?.trim() && durableModelId
    ? input.listedModels?.find((model) => model.id === durableModelId) ?? null
    : null
  if (listedDurable) {
    // The container's live derivation for this row, field for field.
    return resolveCodevalancheStudioBootPermissionBinding({
      liveModelId: listedDurable.id,
      liveHarnessId: listedDurable.modelChoice?.harnessId ?? null,
      liveConnectionId: listedDurable.modelChoice?.connectionId ?? null,
      durableModelId,
    })
  }
  const liveModelId = input.liveModelId?.trim() || null
  const modelId = liveModelId ?? input.durableModelId?.trim() ?? null
  if (!modelId) return { modelId: null, harnessId: null, connectionId: null }
  const statedHarness = input.liveHarnessId?.trim() || null
  const inferredHarnesses = statedHarness ? [] : CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS
    .filter((harnessId) => resolveCodevalancheNativePermissionCatalogHarness({
      selectedModelId: modelId,
      harnessId,
    }) === harnessId)
  const harnessId = statedHarness ?? (inferredHarnesses.length === 1 ? inferredHarnesses[0]! : null)
  return {
    modelId,
    harnessId,
    connectionId: liveModelId ? input.liveConnectionId?.trim() || null : null,
  }
}
export type CodevalancheStudioNativePermissionVocabulary = {
  harnessId: string
  profiles: readonly { id: string; description: string | null }[]
}
export function buildCodevalancheStudioNativePermissionScopeKey(scope: CodevalancheStudioNativePermissionScope): string {
  return JSON.stringify({ tenantId: scope.tenantId, userId: scope.userId, workspaceId: scope.workspaceId,
    workspaceRoot: scope.workspaceRoot, modelId: scope.modelId, harnessId: scope.harnessId,
    connectionId: scope.connectionId, authorityEpoch: scope.authorityEpoch,
    ...(scope.modelChoice ? { modelChoice: scope.modelChoice } : {}) })
}
const CACHE_PREFIX = "codevalanche-studio:permission-vocabulary:v2:"

/** Legacy unscoped catalogs are deliberately never consulted. */
export function readCodevalancheStudioNativePermissionCatalogCache(
  scope: CodevalancheStudioNativePermissionScope,
): CodevalancheStudioNativePermissionVocabulary | null {
  if (!scope.harnessId) return null
  try {
    const key = buildCodevalancheStudioNativePermissionScopeKey(scope)
    const raw = globalThis.localStorage?.getItem(CACHE_PREFIX + key)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || value.version !== 2 || value.scopeKey !== key || !isRecord(value.vocabulary)) return null
    const vocabulary = value.vocabulary
    if (vocabulary.harnessId !== scope.harnessId || !Array.isArray(vocabulary.profiles)) return null
    const ids = new Set<string>()
    const profiles: { id: string; description: string | null }[] = []
    for (const row of vocabulary.profiles) {
      if (!isRecord(row) || typeof row.id !== "string" || !row.id || row.id !== row.id.trim() || row.id.length > 256
        || (row.description !== null && typeof row.description !== "string") || ids.has(row.id)) return null
      ids.add(row.id)
      profiles.push({ id: row.id, description: row.description })
    }
    return { harnessId: scope.harnessId, profiles }
  } catch { return null }
}

export function writeCodevalancheStudioNativePermissionCatalogCache(
  scope: CodevalancheStudioNativePermissionScope,
  catalog: CodevalancheNativePermissionCatalog,
): CodevalancheStudioNativePermissionVocabulary {
  const vocabulary = { harnessId: catalog.harnessId, profiles: catalog.profiles.map(({ id, description }) => ({ id, description })) }
  try {
    if (catalog.harnessId === scope.harnessId) {
      const scopeKey = buildCodevalancheStudioNativePermissionScopeKey(scope)
      globalThis.localStorage?.setItem(CACHE_PREFIX + scopeKey, JSON.stringify({ version: 2, scopeKey, vocabulary }))
    }
  } catch { /* Vocabulary persistence is optional; it carries no authority. */ }
  return vocabulary
}
/**
 * How long after a snapshot answer the shell issues its one plain follow-up.
 * Long enough that the follow-up never competes with the boot path for the
 * WebView's per-host connections; short enough that a replaced binary is
 * reflected before the first prompt in practice.
 */
export const CODEVALANCHE_STUDIO_PERMISSION_FOLLOW_UP_DELAY_MS = 2500

export async function fetchCodevalancheStudioNativePermissionCatalog(input: {
  readonly workspaceId?: string
  readonly workspaceRoot: string
  readonly modelId?: string
  readonly modelChoice?: CodevalancheRunModelChoice
  readonly harnessId: string | null
  readonly connectionId: string | null
  readonly fetchImpl?: (requestInput: string | URL, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
  readonly bootSnapshot?: boolean
}): Promise<
  | {
      readonly status: "ready"
      readonly catalog: CodevalancheNativePermissionCatalog
      /**
       * True when the host answered from its last qualified snapshot and is
       * re-qualifying the binary behind the answer. The catalogue is real (it
       * was qualified earlier), but the consumer owes one follow-up request so
       * a replaced or upgraded binary corrects the picker within one poll.
       */
      readonly revalidating: boolean
    }
  | { readonly status: "error"; readonly error: string }
> {
  try {
    const query = new URLSearchParams({
      workspaceId: input.workspaceId || "",
      workspaceRoot: input.workspaceRoot,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.modelChoice ? { modelChoice: JSON.stringify(input.modelChoice) } : {}),
      harnessId: input.harnessId || "",
      connectionId: input.connectionId || "",
      ...(input.bootSnapshot ? { boot: "1" } : {}),
    })
    const requestInit: RequestInit & { priority: "high" } = {
      cache: "no-store",
      signal: input.signal,
      priority: "high",
    }
    const response = await (input.fetchImpl || codevalancheRouteFetch)(
      `${codevalancheRoutePath("/api/codevalanche-desktop/permissions")}?${query.toString()}`,
      requestInit,
    )
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      return { status: "error", error: readPermissionDiscoveryError(payload) }
    }
    const catalog = readCodevalancheStudioNativePermissionCatalog(payload)
    return catalog && catalog.harnessId === input.harnessId
      ? { status: "ready", catalog, revalidating: isRecord(payload) && payload.revalidating === true }
      : { status: "error", error: "permission_discovery_invalid_response" }
  } catch (error) {
    if (input.signal?.aborted) return { status: "error", error: "permission_discovery_cancelled" }
    return {
      status: "error",
      error: error instanceof Error && /^[0-9A-Za-z_.:-]{1,128}$/u.test(error.message)
        ? error.message
        : "permission_discovery_failed",
    }
  }
}

/**
 * The mode the harness itself starts in, read before any run (owner, 11 Oct
 * 2026). Presentation only: it never gates Send and never reaches a launch.
 * `null` = the harness said nothing; `undefined` = the read failed.
 */
export async function fetchCodevalancheStudioHarnessPermissionMode(input: {
  readonly workspaceId?: string
  readonly workspaceRoot: string
  readonly modelId: string
  readonly harnessId: string
  readonly connectionId: string | null
  readonly fetchImpl?: (requestInput: string | URL, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
}): Promise<CodevalancheHarnessPermissionModeReport | null | undefined> {
  try {
    const query = new URLSearchParams({
      part: "harness-mode",
      workspaceId: input.workspaceId || "",
      workspaceRoot: input.workspaceRoot,
      modelId: input.modelId,
      harnessId: input.harnessId,
      connectionId: input.connectionId || "",
    })
    const response = await (input.fetchImpl || codevalancheRouteFetch)(
      `${codevalancheRoutePath("/api/codevalanche-desktop/permissions")}?${query.toString()}`,
      { cache: "no-store", signal: input.signal },
    )
    const payload = readModePanel(await response.json().catch(() => null), response.status, input.harnessId)
    if (!response.ok || payload.kind !== "read") return undefined
    if (payload.mode === null) return null
    const mode = normalizeCodevalancheHarnessPermissionModeReport(payload.mode)
    return mode && mode.harnessId === input.harnessId ? mode : undefined
  } catch {
    return undefined
  }
}

/**
 * The last mode a harness reported, per harness, connection and project, so a
 * harness that cannot be asked before a run (ZCode; Codex on its built-in
 * default) still shows the mode it last said it runs in. Per viewer, optional,
 * never authority.
 */
const HARNESS_MODE_MEMORY_KEY = "codevalanche-studio:harness-permission-mode:v1"
const HARNESS_MODE_MEMORY_LIMIT = 32

export type CodevalancheStudioHarnessModeMemoryScope = {
  readonly harnessId: string | null | undefined
  readonly connectionId: string | null | undefined
  readonly workspaceRoot: string | null | undefined
}

function harnessModeMemoryKey(scope: CodevalancheStudioHarnessModeMemoryScope): string | null {
  if (!scope.harnessId || !scope.workspaceRoot) return null
  return JSON.stringify([scope.harnessId, scope.connectionId || "", scope.workspaceRoot])
}

/** The page's storage, or null where reading it throws (a sandboxed or opaque document). */
function pageStorage(): Storage | null {
  try { return globalThis.localStorage ?? null } catch { return null }
}

function readHarnessModeMemory(storage: Pick<Storage, "getItem"> | null | undefined): Array<[string, unknown]> {
  try {
    const raw = storage?.getItem(HARNESS_MODE_MEMORY_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is [string, unknown] => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string")
      : []
  } catch { return [] }
}

export function readCodevalancheStudioRememberedHarnessMode(
  scope: CodevalancheStudioHarnessModeMemoryScope,
  storage: Pick<Storage, "getItem"> | null | undefined = pageStorage(),
): CodevalancheHarnessPermissionModeReport | null {
  const key = harnessModeMemoryKey(scope)
  if (!key) return null
  const entry = readHarnessModeMemory(storage).find(([entryKey]) => entryKey === key)
  const mode = entry ? normalizeCodevalancheHarnessPermissionModeReport(entry[1]) : null
  return mode && mode.harnessId === scope.harnessId ? mode : null
}

/** The mode the harness last said it starts in, as a mode that can be sent; null when it is unknown or no such mode. */
export function readCodevalancheStudioRememberedHarnessModeId(scope: CodevalancheStudioHarnessModeMemoryScope): string | null {
  const harnessMode = readCodevalancheStudioRememberedHarnessMode(scope)
  return harnessMode && resolveCodevalancheHarnessPermissionModeRowId({ harnessId: scope.harnessId, harnessMode, listedModeIds: [harnessMode.modeId] })
}

export function rememberCodevalancheStudioHarnessMode(
  scope: CodevalancheStudioHarnessModeMemoryScope,
  mode: CodevalancheHarnessPermissionModeReport | null | undefined,
  storage: Pick<Storage, "getItem" | "setItem"> | null | undefined = pageStorage(),
): void {
  const key = harnessModeMemoryKey(scope)
  const normalized = normalizeCodevalancheHarnessPermissionModeReport(mode)
  if (!key || !normalized || normalized.harnessId !== scope.harnessId) return
  try {
    const entries = readHarnessModeMemory(storage).filter(([entryKey]) => entryKey !== key)
    entries.push([key, normalized])
    storage?.setItem(HARNESS_MODE_MEMORY_KEY, JSON.stringify(entries.slice(-HARNESS_MODE_MEMORY_LIMIT)))
  } catch { /* Memory is optional; the picker then waits for the harness to say. */ }
}

/**
 * The actual run report wins over the pre-run configuration read, followed by
 * the last report remembered for this binding.
 */
export function resolveCodevalancheStudioEffectiveHarnessMode(input: {
  readonly harnessId: string | null | undefined
  readonly fresh?: CodevalancheHarnessPermissionModeReport | null
  readonly reported?: CodevalancheHarnessPermissionModeReport | null
  readonly remembered?: CodevalancheHarnessPermissionModeReport | null
}): CodevalancheHarnessPermissionModeReport | null {
  for (const candidate of [input.reported, input.fresh, input.remembered]) {
    const mode = normalizeCodevalancheHarnessPermissionModeReport(candidate)
    if (mode && mode.harnessId === input.harnessId) return mode
  }
  return null
}

function readPermissionDiscoveryError(value: unknown): string {
  return isRecord(value) && typeof value.error === "string" && /^[0-9A-Za-z_.:-]{1,128}$/u.test(value.error)
    ? value.error
    : "permission_discovery_failed"
}

export function readCodevalancheStudioNativePermissionCatalog(
  value: unknown,
): CodevalancheNativePermissionCatalog | null {
  if (!isRecord(value)
    || value.ok !== true
    || typeof value.harnessId !== "string"
    || typeof value.providerSupported !== "boolean"
    || !Array.isArray(value.profiles)) return null
  const profiles: CodevalancheNativePermissionProfile[] = []
  const seen = new Set<string>()
  for (const profile of value.profiles) {
    if (!isRecord(profile)
      || typeof profile.id !== "string"
      || profile.id.length === 0
      || profile.id.length > 256
      || profile.id !== profile.id.trim()
      || (profile.description !== null && typeof profile.description !== "string")
      || typeof profile.allowed !== "boolean"
      || seen.has(profile.id)) return null
    seen.add(profile.id)
    profiles.push({ id: profile.id, description: profile.description, allowed: profile.allowed })
  }
  return { harnessId: value.harnessId, providerSupported: value.providerSupported, profiles }
}

/**
 * A row's words come from the locale bundle, never from the runtime. A harness
 * that advertises a profile this build has no copy for keeps its own id as the
 * NAME (that id is the only name such a profile has) and borrows a neutral
 * sentence for the subtitle — the raw id is never presented as prose.
 */
export type CodevalancheStudioNativePermissionPickerRow = {
  id: string
  labelKey: CodevalancheStudioLocaleKey | null
  /** Only set for a harness-defined profile with no authored copy. */
  fallbackLabel: string | null
  descriptionKey: CodevalancheStudioLocaleKey
  icon: CodevalancheStudioNativePermissionIcon
  tone: CodevalancheStudioPermissionModeTone
  /** 1-9, shown at the right edge and typed to select. */
  hotkey: number | null
}

/** A trigger with no label at all names nothing: the icon alone stands for the control. */
export type CodevalancheStudioNativePermissionPickerTrigger =
  Omit<CodevalancheStudioNativePermissionPickerRow, "id" | "hotkey">

/** Whether the mode the harness starts in is still being read. */
export type CodevalancheStudioHarnessModeStatus = "loading" | "ready"

export function describeCodevalancheStudioNativePermissionProfile(input: {
  harnessId: string | null | undefined
  profileId: string
}): Omit<CodevalancheStudioNativePermissionPickerRow, "id" | "hotkey"> {
  const presentation = describeCodevalancheStudioPermissionModePresentation({
    harnessId: input.harnessId,
    modeId: input.profileId,
  })
  return presentation
    ? {
      labelKey: presentation.labelKey,
      fallbackLabel: null,
      descriptionKey: presentation.descriptionKey,
      icon: presentation.icon,
      tone: presentation.tone,
    }
    : {
      labelKey: null,
      fallbackLabel: input.profileId,
      descriptionKey: "studio.permission.generic.custom.description",
      icon: "native",
      tone: "neutral",
    }
}

/**
 * WHAT THE PICKER SHOWS (owner, 11 Oct 2026, replacing #54's "Harness default"
 * row): exactly the harness's own modes, in its own order, under its own names —
 * no row, label, suffix or chip of Codevalanche's.
 *
 * With nothing picked, a Claude Code, Codex, ZCode or Gemini CLI run still
 * carries no permission of ours (the internal "nothing picked" selection), and
 * the harness's own setting applies. The picker shows THAT setting: the row of
 * the mode the harness reports it starts in (`harnessMode`: Claude Code's
 * `initialize` / `system/init` mode, Codex's profile with its approval policy
 * and reviewer, ZCode's session mode, Gemini CLI's own settings resolved as the
 * CLI resolves them). A reported mode that is no row of the
 * menu (Claude's hidden `dontAsk`, a Codex profile running under other approval
 * settings than the row it shares an id with, a legacy Codex `sandbox_mode`) is
 * named on the trigger as the harness names it, and no row is checked. Until
 * the harness has said, nothing is guessed: the trigger reads "checking" while
 * the read is out, and is the icon alone after it.
 *
 * A harness that publishes no modes of its own gets no control (`hidden`).
 */
export function resolveCodevalancheStudioNativePermissionPickerView(input: {
  harnessId: string | null
  catalog: CodevalancheNativePermissionCatalog | null
  selectedProfileId: string | null
  policyReady: boolean
  vocabulary?: CodevalancheStudioNativePermissionVocabulary | null
  discoveryStatus?: CodevalancheStudioNativePermissionDiscoveryStatus
  /** The mode the harness itself starts in, as it reported it (pre-run read, a run's report, or the last one known). */
  harnessMode?: CodevalancheHarnessPermissionModeReport | null
  /** Whether that mode is still being read. */
  harnessModeStatus?: CodevalancheStudioHarnessModeStatus
}): {
  rows: CodevalancheStudioNativePermissionPickerRow[]
  trigger: CodevalancheStudioNativePermissionPickerTrigger
  /** What the composer resolves with nothing picked: the internal "nothing picked" id, or the first mode. */
  defaultProfileId: string | null
  /** The row the menu checks: the picked mode, or the harness's own when nothing is picked. */
  checkedProfileId: string | null
  /** True while nothing is picked, so the harness's own setting applies. */
  unpicked: boolean
  /** True when the harness publishes no permission modes: no control is shown. */
  hidden: boolean
  canRetry: boolean
} {
  const harnessMode = normalizeCodevalancheHarnessPermissionModeReport(input.harnessMode)
  // 1.1.72.13 probe (21 Nov 2026): a conversation whose model is no longer
  // listed has no harness, yet its stored Codex mode read ":read-only" under a
  // "Codex permission" name. No harness, no modes to name: no control.
  if (!input.harnessId || !supportsCodevalancheNativePermissionHarnessDefault(input.harnessId)) {
    // A harness with no permission modes of its own (DeepSeek Harness, Grok):
    // no control, not even a "checking" one on the way there. Gemini CLI has
    // modes without requiring a pick, so it is not hidden here.
    return {
      rows: [], defaultProfileId: null, checkedProfileId: null, unpicked: false, hidden: true, canRetry: false,
      trigger: { labelKey: null, fallbackLabel: null, descriptionKey: "studio.core.nativeHarnessPermissions", icon: "native", tone: "neutral" },
    }
  }
  const hasUsableCatalog = input.policyReady && input.catalog?.harnessId === input.harnessId
  if (!hasUsableCatalog) {
    const failed = input.discoveryStatus === "error" || input.discoveryStatus === "cached"
    const vocabularyIds = input.vocabulary?.harnessId === input.harnessId ? input.vocabulary.profiles.map(profile => profile.id) : []
    const vocabularyListed = listCodevalancheStudioPermissionModeIds({ harnessId: input.harnessId, advertisedModeIds: vocabularyIds })
    const preferred = input.selectedProfileId ?? resolveCodevalancheStudioHarnessDefaultPermissionModeId({
      harnessId: input.harnessId,
      listedModeIds: vocabularyListed,
    })
    const unpicked = preferred === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
    const label = unpicked
      ? describeCodevalancheStudioHarnessMode({ harnessId: input.harnessId, harnessMode, listedModeIds: vocabularyListed })
      : preferred ? describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId: preferred }) : null
    return {
      rows: [], defaultProfileId: null, checkedProfileId: null, unpicked, hidden: false, canRetry: failed,
      trigger: {
        labelKey: label?.labelKey ?? (label ? null : failed ? "studio.permission.status.unavailable.label" : "studio.permission.status.checking.label"),
        fallbackLabel: label?.fallbackLabel ?? null,
        descriptionKey: failed ? "studio.permission.status.unavailable.description" : "studio.permission.status.checking.description",
        icon: failed ? "error" : "loading",
        tone: failed ? "warning" : "neutral",
      },
    }
  }
  const advertisedModeIds = input.catalog?.harnessId === input.harnessId && input.catalog.providerSupported
    ? input.catalog.profiles.filter((profile) => profile.allowed).map((profile) => profile.id)
    : []
  const listedModeIds = listCodevalancheStudioPermissionModeIds({ harnessId: input.harnessId, advertisedModeIds })
  const defaultProfileId = resolveCodevalancheStudioHarnessDefaultPermissionModeId({
    harnessId: input.harnessId,
    listedModeIds,
  })
  const rows = listedModeIds.map((profileId, index) => ({
    id: profileId,
    ...describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId }),
    hotkey: index < 9 ? index + 1 : null,
  }))
  if (rows.length === 0) {
    // Owner, 11 Oct 2026: a harness with no modes of its own shows no control,
    // never a mode name of Codevalanche's.
    return {
      rows, defaultProfileId: null, checkedProfileId: null, unpicked: false, hidden: true, canRetry: false,
      trigger: { labelKey: null, fallbackLabel: null, descriptionKey: "studio.core.nativeHarnessPermissions", icon: "native", tone: "neutral" },
    }
  }
  // A selected mode that is no longer listed (a stored `dontAsk`) still names
  // itself on the trigger; only the MENU stops offering it.
  const selectedProfileId = input.selectedProfileId
    && (advertisedModeIds.includes(input.selectedProfileId) || listedModeIds.includes(input.selectedProfileId))
    ? input.selectedProfileId
    : defaultProfileId
  if (selectedProfileId === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID) {
    return {
      rows,
      defaultProfileId,
      checkedProfileId: resolveCodevalancheStudioHarnessModeRowId({ harnessId: input.harnessId, harnessMode, listedModeIds }),
      unpicked: true,
      hidden: false,
      canRetry: false,
      trigger: describeCodevalancheStudioHarnessMode({ harnessId: input.harnessId, harnessMode, listedModeIds })
        ?? (input.harnessModeStatus === "loading"
          ? { labelKey: "studio.permission.status.checking.label", fallbackLabel: null, descriptionKey: "studio.permission.status.checking.description", icon: "loading", tone: "neutral" }
          : { labelKey: null, fallbackLabel: null, descriptionKey: "studio.core.nativeHarnessPermissions", icon: "native", tone: "neutral" }),
    }
  }
  const active = rows.find((row) => row.id === selectedProfileId)
  return {
    rows,
    defaultProfileId,
    checkedProfileId: active ? active.id : null,
    unpicked: false,
    hidden: false,
    canRetry: false,
    trigger: active
      ? {
        labelKey: active.labelKey,
        fallbackLabel: active.fallbackLabel,
        descriptionKey: active.descriptionKey,
        icon: active.icon,
        tone: active.tone,
      }
      : describeCodevalancheStudioNativePermissionProfile({
        harnessId: input.harnessId,
        profileId: selectedProfileId ?? "",
      }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The menu row that IS the mode the harness reports it starts in, or null.
 * Owner, 11 Oct 2026: the rule lives in `codevalancheHarnessPermissionModeRow.ts`
 * so the permissions route names the same row to the paired phone.
 */
const resolveCodevalancheStudioHarnessModeRowId = resolveCodevalancheHarnessPermissionModeRowId

/** A legacy Codex `sandbox_mode` value and the built-in profile of the same sandbox. */
const CODEX_LEGACY_SANDBOX_PROFILE_IDS: Readonly<Record<string, string>> = {
  "read-only": ":read-only",
  "workspace-write": ":workspace",
  "danger-full-access": ":danger-full-access",
}

/**
 * The trigger for the mode the harness reports, named the harness's own way;
 * null when it has not said. A mode that is a row reads as that row. Otherwise
 * Claude Code's mode keeps its authored name (its `default` is titled
 * "Manual"; `dontAsk` "Don't ask"); a ZCode mode as its id. The tone stays the
 * mode's.
 *
 * Owner, 20 Oct 2026 (1.0.1): a Codex built-in profile under other approval
 * settings, or a legacy `sandbox_mode`, reads as the menu row of the same
 * sandbox ("Full access", never `danger-full-access`); no row is checked, since
 * the approval half differs. Only a custom profile keeps its own id, the only
 * name it has.
 */
function describeCodevalancheStudioHarnessMode(input: {
  readonly harnessId: string | null
  readonly harnessMode: CodevalancheHarnessPermissionModeReport | null
  readonly listedModeIds: readonly string[]
}): CodevalancheStudioNativePermissionPickerTrigger | null {
  const mode = input.harnessMode
  if (!mode || mode.harnessId !== input.harnessId) return null
  const rowId = resolveCodevalancheStudioHarnessModeRowId(input)
  if (rowId) return describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId: rowId })
  if (mode.harnessId === "claude-code") {
    return describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId: mode.modeId === "default" ? "manual" : mode.modeId })
  }
  if (mode.harnessId === "codex") {
    const builtInProfileId = mode.legacySandbox ? CODEX_LEGACY_SANDBOX_PROFILE_IDS[mode.modeId] : mode.modeId
    if (builtInProfileId && describeCodevalancheStudioPermissionModePresentation({ harnessId: "codex", modeId: builtInProfileId })) {
      return describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId: builtInProfileId })
    }
    const unrestricted = mode.legacySandbox ? mode.modeId === "danger-full-access" : describeCodevalancheStudioPermissionModePresentation({ harnessId: "codex", modeId: mode.modeId })?.tone === "warning"
    return {
      labelKey: null,
      fallbackLabel: mode.legacySandbox ? mode.modeId : mode.modeId.replace(/^:/u, ""),
      descriptionKey: "studio.permission.generic.custom.description",
      icon: "native",
      tone: unrestricted ? "warning" : "neutral",
    }
  }
  return describeCodevalancheStudioNativePermissionProfile({ harnessId: input.harnessId, profileId: mode.modeId })
}

type BootPermissionResult = Awaited<ReturnType<typeof fetchCodevalancheStudioNativePermissionCatalog>>
type BootPermissionRequest = { readonly promise: Promise<BootPermissionResult>; readonly controller: AbortController; joined: number }
const bootPermissionRequests = new Map<string, BootPermissionRequest>()
const BOOT_PERMISSION_CANCELLED: BootPermissionResult = { status: "error", error: "permission_discovery_cancelled" }

/**
 * One request per scope, shared by every caller that asks while it is going.
 * Each caller's own signal cancels only ITS wait; the request itself is
 * aborted only when every caller that joined it has left. Before 14 Oct 2026
 * the first caller's signal aborted the request for all of them, so a picker
 * that joined a visit another view then left read "cancelled" and stayed
 * unavailable until Retry.
 */
export function preloadCodevalancheStudioNativePermissionCatalog(input: {
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly modelId?: string
  readonly modelChoice?: CodevalancheRunModelChoice
  readonly harnessId: string | null
  readonly connectionId: string | null
  readonly fetchImpl?: (requestInput: string | URL, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
}) {
  const key = JSON.stringify([
    input.workspaceId,
    input.workspaceRoot,
    input.modelId,
    input.harnessId,
    input.connectionId,
    ...(input.modelChoice ? [input.modelChoice] : []),
  ])
  const signal = input.signal
  if (signal?.aborted) return Promise.resolve(BOOT_PERMISSION_CANCELLED)
  let shared = bootPermissionRequests.get(key)
  if (!shared) {
    const controller = new AbortController()
    const promise: Promise<BootPermissionResult> = fetchCodevalancheStudioNativePermissionCatalog({
      ...input,
      signal: controller.signal,
      bootSnapshot: true,
    }).finally(() => {
      if (bootPermissionRequests.get(key)?.controller === controller) bootPermissionRequests.delete(key)
    })
    shared = { promise, controller, joined: 0 }
    bootPermissionRequests.set(key, shared)
  }
  const request = shared
  request.joined += 1
  // A caller that cannot leave keeps the request alive to its answer.
  if (!signal) return request.promise
  return new Promise<BootPermissionResult>((resolve) => {
    // A caller leaves when its visit ends, answered or not; the request's own
    // signal reads aborted once the last one has left, as each caller's did.
    signal.addEventListener("abort", () => {
      request.joined -= 1
      if (request.joined === 0) {
        if (bootPermissionRequests.get(key) === request) bootPermissionRequests.delete(key)
        request.controller.abort()
      }
      resolve(BOOT_PERMISSION_CANCELLED)
    }, { once: true })
    void request.promise.then(resolve)
  })
}
