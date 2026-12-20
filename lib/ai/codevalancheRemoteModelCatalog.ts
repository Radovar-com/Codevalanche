import { classifyCodevalancheModelSelection, isSameCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"

/**
 * W7-MODELS (UPF stage 3): the known models come from a signed document the
 * robot publishes next to the harness manifest, not from this build's code. A
 * new model ("GPT 7") reaches installed apps by a new revision of that
 * document, without a new EXE.
 *
 * WHY A SIBLING DOCUMENT AND NOT A FIELD OF THE HARNESS MANIFEST. The harness
 * manifest (`codevalanche.harness-manifest@1`) is read with CLOSED top-level
 * fields by the installed 0.2.9426 clients, in TypeScript AND in the native
 * host (codevalanche-cli-update). A `models` field there would make every
 * installed client refuse the whole manifest, and with it every harness
 * update. So the catalog is its own signed file on the same rolling
 * `harness-manifest` release, signed by the same trusted keys under its own
 * domain (`codevalanche.model-catalog@1\n`, so neither signature can be
 * replayed as the other). Old clients never ask for it.
 *
 * THIS document is the forward-compatible one: unknown fields at any level are
 * ignored, an entry this build cannot read is skipped (never the whole
 * document), and an entry may name the oldest app version that understands it
 * (`minAppVersion`).
 *
 * WHAT IT MAY DO. Name models, their labels, their context window and output
 * ceiling, and the reasoning levels the harness accepts for them. The built-in
 * lists stay the offline and first-run fallback; for the same id a catalog row
 * wins over the built-in one, a new id is appended. The harness's own live
 * answer still wins over both (Claude Code's `initialize`, Codex `model/list`,
 * the window the harness reports): Codevalanche stays a faithful front-end, and
 * a catalog row never admits a model the harness itself refuses.
 *
 * Pure and browser-safe: no node: imports. The desktop server verifies,
 * persists and installs a catalog (lib/desktop/codevalancheDesktopRemoteModelCatalogStore.ts);
 * in a browser bundle nothing is installed and every reader sees the built-ins.
 */

export const CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA = "codevalanche.model-catalog@1"
/** Signing domain, prefixed to the LF-normalized bytes before Ed25519. */
export const CODEVALANCHE_REMOTE_MODEL_CATALOG_DOMAIN = `${CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA}\n`
export const CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_BYTES = 1_000_000
const CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_ENTRIES = 2_000

export type CodevalancheRemoteModelCatalogEntry = {
  /** Provider-qualified model id, e.g. `codex:gpt-7` or `claude:claude-opus-6`. */
  readonly id: string
  /** The model picker group that lists it: `codex`, `anthropic-cli`, `openai`, `gemini`, ...; always the driver the id names. */
  readonly provider: string
  readonly label: string
  readonly contextWindowTokens?: number
  readonly maxOutputTokens?: number
  /** The harness's own reasoning tokens for this model; empty means no level control. */
  readonly reasoningEfforts?: readonly string[]
  readonly defaultReasoningEffort?: string | null
  /** The oldest app version that may use this entry. */
  readonly minAppVersion?: string
}

type CodevalancheRemoteModelCatalog = {
  readonly schema: typeof CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA
  readonly revision: number
  readonly generatedAt: string
  readonly models: readonly CodevalancheRemoteModelCatalogEntry[]
}

export type CodevalancheRemoteModelCatalogParseResult =
  | { readonly ok: true; readonly catalog: CodevalancheRemoteModelCatalog; readonly skipped: number }
  | { readonly ok: false; readonly code: string }

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const providerPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u
const effortPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/u
const versionPattern = /^(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u
// eslint-disable-next-line no-control-regex -- labels must not carry control characters; the range is the check
const controlCharacters = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "u")
const tokenCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 100_000_000

export const normalizeCodevalancheRemoteModelCatalogBytes = (bytes: string) => bytes.replace(/\r\n/gu, "\n")

function readEntry(value: unknown): CodevalancheRemoteModelCatalogEntry | null {
  if (!record(value)) return null
  const { id, provider, label } = value
  if (typeof id !== "string" || id.length > 200 || id !== id.trim()) return null
  const selection = classifyCodevalancheModelSelection(id)
  if (selection.kind !== "qualified") return null
  if (typeof provider !== "string" || !providerPattern.test(provider)) return null
  // The group that lists a model is the driver that runs it (`claude:` is
  // spelled for `anthropic-cli`). A row filed under another group would sit in
  // one list and run on another driver, so it is skipped like any unreadable row
  // (and `sign` refuses a document that skips one).
  if (selection.driverId !== provider) return null
  if (typeof label !== "string" || !label.trim() || label.length > 120 || controlCharacters.test(label)) return null
  const entry: { -readonly [K in keyof CodevalancheRemoteModelCatalogEntry]: CodevalancheRemoteModelCatalogEntry[K] } = { id, provider, label: label.trim() }
  if (value.contextWindowTokens !== undefined) {
    if (!tokenCount(value.contextWindowTokens)) return null
    entry.contextWindowTokens = value.contextWindowTokens
  }
  if (value.maxOutputTokens !== undefined) {
    if (!tokenCount(value.maxOutputTokens)) return null
    entry.maxOutputTokens = value.maxOutputTokens
  }
  if (value.reasoningEfforts !== undefined) {
    const efforts = value.reasoningEfforts
    if (!Array.isArray(efforts) || efforts.length > 16
      || efforts.some((effort) => typeof effort !== "string" || !effortPattern.test(effort))
      || new Set(efforts).size !== efforts.length) return null
    entry.reasoningEfforts = Object.freeze([...efforts as string[]])
  }
  if (value.defaultReasoningEffort !== undefined && value.defaultReasoningEffort !== null) {
    if (typeof value.defaultReasoningEffort !== "string" || !entry.reasoningEfforts?.includes(value.defaultReasoningEffort)) return null
    entry.defaultReasoningEffort = value.defaultReasoningEffort
  } else if (value.defaultReasoningEffort === null) {
    entry.defaultReasoningEffort = null
  }
  if (value.minAppVersion !== undefined) {
    if (typeof value.minAppVersion !== "string" || !versionPattern.test(value.minAppVersion)) return null
    entry.minAppVersion = value.minAppVersion
  }
  return Object.freeze(entry)
}

const isoDate = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value) && Number.isFinite(Date.parse(value))

/**
 * Reads catalog bytes (signature checked by the caller). The envelope is strict
 * (schema, revision, date, model array); anything else at the top level is
 * ignored, and an entry this build cannot read is skipped and counted.
 */
export function parseCodevalancheRemoteModelCatalog(bytes: string): CodevalancheRemoteModelCatalogParseResult {
  if (typeof bytes !== "string" || bytes.length > CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_BYTES
    || new TextEncoder().encode(bytes).length > CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_BYTES) return { ok: false, code: "model_catalog_too_large" }
  let value: unknown
  try { value = JSON.parse(normalizeCodevalancheRemoteModelCatalogBytes(bytes)) } catch { return { ok: false, code: "model_catalog_invalid" } }
  if (!record(value) || value.schema !== CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA) return { ok: false, code: "model_catalog_schema_unknown" }
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || !isoDate(value.generatedAt)
    || !Array.isArray(value.models) || value.models.length > CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_ENTRIES) return { ok: false, code: "model_catalog_invalid" }
  const models: CodevalancheRemoteModelCatalogEntry[] = []
  let skipped = 0
  for (const raw of value.models) {
    const entry = readEntry(raw)
    if (!entry || models.some((model) => isSameCodevalancheModelSelection(model.id, entry.id))) { skipped += 1; continue }
    models.push(entry)
  }
  return {
    ok: true,
    skipped,
    catalog: Object.freeze({
      schema: CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA,
      revision: value.revision as number,
      generatedAt: value.generatedAt,
      models: Object.freeze(models),
    }),
  }
}

// ---------------------------------------------------------------------------
// The process-wide installed catalog
// ---------------------------------------------------------------------------

type Cell = {
  catalog: CodevalancheRemoteModelCatalog | null
  /** What `catalog` says, as text: the same answer installed again is not a change. */
  fingerprint: string | null
  isDisabled: (() => boolean) | null
  generation: number
}
const cellKey = Symbol.for("codevalanche.remote-model-catalog.v1")
const globalCell = globalThis as typeof globalThis & { [cellKey]?: Cell }
// A global cell, not a module variable: Next bundles the models route and the
// run path into separate chunks, and both must read the same installed catalog.
const cell = (): Cell => (globalCell[cellKey] ??= { catalog: null, fingerprint: null, isDisabled: null, generation: 0 })

function isCodevalancheRemoteModelCatalogActive(): boolean {
  const state = cell()
  if (!state.catalog) return false
  try { return state.isDisabled?.() !== true } catch { return true }
}

/** The installed catalog's revision, or null when the built-ins answer alone. */
export function readCodevalancheRemoteModelCatalogRevision(): number | null {
  return isCodevalancheRemoteModelCatalogActive() ? cell().catalog!.revision : null
}

function listCodevalancheRemoteModelCatalogEntries(): readonly CodevalancheRemoteModelCatalogEntry[] {
  return isCodevalancheRemoteModelCatalogActive() ? cell().catalog!.models : []
}

/** The catalog row for one model id, however its driver is spelled (`claude:` = `anthropic-cli:`). */
export function findCodevalancheRemoteModelCatalogEntry(modelId: string | null | undefined): CodevalancheRemoteModelCatalogEntry | null {
  if (typeof modelId !== "string" || !modelId.trim()) return null
  return listCodevalancheRemoteModelCatalogEntries().find((entry) => isSameCodevalancheModelSelection(entry.id, modelId)) ?? null
}

/**
 * One picker group's models with the catalog laid over them: a built-in row
 * the catalog names takes the catalog's label (same id, same position), and a
 * model only the catalog names is appended in catalog order.
 */
export function overlayCodevalancheRemoteModelCatalogOptions<T extends { readonly id: string; readonly label: string }>(
  provider: string,
  builtins: readonly T[],
  create: (entry: CodevalancheRemoteModelCatalogEntry) => T,
): T[] {
  const entries = listCodevalancheRemoteModelCatalogEntries().filter((entry) => entry.provider === provider)
  if (entries.length === 0) return [...builtins]
  const used = new Set<CodevalancheRemoteModelCatalogEntry>()
  const merged = builtins.map((option) => {
    const entry = entries.find((candidate) => isSameCodevalancheModelSelection(candidate.id, option.id))
    if (!entry) return option
    used.add(entry)
    return entry.label === option.label ? option : { ...option, label: entry.label }
  })
  for (const entry of entries) {
    if (used.has(entry) || merged.some((option) => isSameCodevalancheModelSelection(option.id, entry.id))) continue
    merged.push(create(entry))
  }
  return merged
}

/** The catalog's window rows, for lib/agent/codevalancheModelWindowResolver.ts. */
export function listCodevalancheRemoteModelWindowRows(): readonly { readonly modelId: string; readonly contextWindowTokens: number; readonly maxOutputTokens?: number }[] {
  return listCodevalancheRemoteModelCatalogEntries().flatMap((entry) => entry.contextWindowTokens === undefined ? [] : [{
    modelId: entry.id,
    contextWindowTokens: entry.contextWindowTokens,
    ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
  }])
}

