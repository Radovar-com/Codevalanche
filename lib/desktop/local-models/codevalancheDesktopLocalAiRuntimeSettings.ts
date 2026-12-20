import { getEnvironment } from '../../config/environment.ts'
import { randomUUID } from "node:crypto"
import { ApplicationError } from "../../errors/applicationError.ts"
import { LOCAL_AI_RUNTIME_SETTINGS_FORMAT as RUNTIME_SETTINGS_FORMAT } from "../../generated/contracts/wire-constants/wire-constants.ts"
import {
  CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS as MIN_CONTEXT_TOKENS,
  CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS as MAX_CONTEXT_TOKENS,
  CODEVALANCHE_LOCAL_AI_MAX_IDLE_UNLOAD_SECONDS as MAX_IDLE_UNLOAD_SECONDS,
  CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS,
  CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS,
} from "./codevalancheDesktopLocalAiRuntimeLimits.ts"
import fs from "node:fs"
import { createExclusiveFileSync, moveEntrySync } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { LOCAL_MODEL_THINKING_FIELD, readModelThinking, withModelThinking } from "./localModelThinking.ts"
import {
  CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO,
  codevalancheLocalAiModelSettingsKey,
  validateCodevalancheLocalAiModelSettingsPatch,
  type CodevalancheLocalAiModelBinding,
  type CodevalancheLocalAiModelRuntimeSettings,
  type CodevalancheLocalAiModelRuntimeWrite,
} from "./codevalancheDesktopLocalAiModelRuntimeSettings.ts"
import {
  CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD,
  isValidCodevalancheLocalResponseCap,
} from "./codevalancheLocalResponseCap.ts"

import type { CodevalancheDesktopHardwareFingerprint } from "../codevalancheDesktopHardwareFingerprint.ts"
import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"

/**
 * Local-model runtime knobs (LM Studio parity, 20260829): idle-TTL unload,
 * default context, and load guardrails. Kept in their OWN small file beside
 * the engine's state — the same architecture the reference app uses
 * (engine-adjacent knobs live beside the engine, not inside the main
 * settings document), and the main `codevalancheDesktopSettings` pipeline with
 * its authority/merge/diff machinery stays untouched by this wave.
 */
type CodevalancheDesktopLocalAiLoadGuardrailsMode =
  | "off"
  | "relaxed"
  | "balanced"
  | "strict"
  | "custom"

export type CodevalancheDesktopLocalAiRuntimeSettings = {
  /** Read-only provenance: an unsupported stored value has not been replaced. */
  readonly unavailableReason?: string
  readonly unavailableField?: "loadGuardrails" | "idleUnloadSeconds" | "customMaxModelBytes"
  /** Seconds of chat-door silence before the loaded model unloads; 0 = never. */
  readonly idleUnloadSeconds: number
  /** Legacy v1 provenance, retained for explicit migration; never a global load input. */
  readonly defaultContextTokens: number
  /**
   * Legacy provenance derived from `explicitFields`, never stored as a setting.
   * New model preferences use an exact model ID + artifact digest binding.
   */
  readonly defaultContextAutomatic: boolean
  readonly loadGuardrails: CodevalancheDesktopLocalAiLoadGuardrailsMode
  /** Only read in `custom` mode: the largest model bytes a load may attempt. */
  readonly customMaxModelBytes: number | null
}

/**
 * Global idle/guardrail defaults. 8192 is retained only for v1 readers and
 * explicit legacy migration; Automatic never persists or launches that value.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS: CodevalancheDesktopLocalAiRuntimeSettings = {
  idleUnloadSeconds: CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS,
  defaultContextTokens: 8192,
  defaultContextAutomatic: true,
  loadGuardrails: CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS,
  customMaxModelBytes: null,
}

export const CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_ENV = "CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS"

/**
 * H10 — the variable that carries the DEFAULT above down to the engine.
 *
 * `idleUnloadSeconds: 3600` was stated here, rendered in Local Models and
 * repeated by the voice engine's idle sweep, and then applied by nobody: with
 * no environment override and no saved settings file,
 * `codevalanche-engine-control`'s `idle_ttl_from_env()` found nothing and armed
 * no eviction ticker. On 2026-09-13 that left a 27B model resident through six
 * idle hours on a profile that had never opened the settings page.
 *
 * The fix is a hand-over, not a second constant: the default is declared ONCE,
 * in `CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS` above, and
 * travels under this name. It is the LAST arm of the engine's precedence — an
 * explicit override and a saved setting both still win — and `0` keeps meaning
 * the user's "never unload" at every level.
 */
export const CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_ENV =
  "CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_SECONDS"

/**
 * LAI-05 — the variable engine-control reads for the context of its load plans.
 *
 * `defaultContextTokens` was persisted, validated and rendered, and then reached
 * no production consumer: `rg` found no reader outside read/write/UI, and the
 * control-plane template launched 8,192 for all three installed models whatever
 * the setting said. This name is the contract with the Rust side; it is spelled
 * here once so the sidecar and its tests cannot drift from it.
 */
export const CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS_ENV =
  "CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS"

const RUNTIME_SETTINGS_FILE = "codevalanche-local-ai-runtime-settings.json"
const GUARDRAIL_MODES = ["off", "relaxed", "balanced", "strict", "custom"] as const

function runtimeSettingsIssue(input: unknown): Pick<CodevalancheDesktopLocalAiRuntimeSettings, "unavailableReason" | "unavailableField"> {
  const raw = asObject(input)
  const invalid = raw.loadGuardrails !== undefined && !GUARDRAIL_MODES.includes(raw.loadGuardrails as typeof GUARDRAIL_MODES[number])
    ? "loadGuardrails"
    : raw.idleUnloadSeconds !== undefined && (typeof raw.idleUnloadSeconds !== "number" || !Number.isSafeInteger(raw.idleUnloadSeconds)
      || raw.idleUnloadSeconds < 0 || raw.idleUnloadSeconds > MAX_IDLE_UNLOAD_SECONDS || (raw.idleUnloadSeconds > 0 && raw.idleUnloadSeconds < 60))
      ? "idleUnloadSeconds"
      : raw.customMaxModelBytes !== undefined && raw.customMaxModelBytes !== null && (typeof raw.customMaxModelBytes !== "number"
        || !Number.isSafeInteger(raw.customMaxModelBytes) || raw.customMaxModelBytes <= 0) ? "customMaxModelBytes" : null
  const labels = { loadGuardrails:"loading policy", idleUnloadSeconds:"idle unload interval", customMaxModelBytes:"custom memory limit" }
  return invalid ? { unavailableField: invalid,
    unavailableReason: `The saved ${labels[invalid]} value is not supported by this version. It was preserved; choose a supported value to replace it explicitly.` } : {}
}

const runtimeSettingsGlobal = globalThis as typeof globalThis & {
  __codevalancheDesktopLocalAiRuntimeSettingsCache?: {
    path: string
    mtimeMs: number
    value: CodevalancheDesktopLocalAiRuntimeSettings
  } | null
}

export function resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(
  env: NodeJS.ProcessEnv = getEnvironment(),
): string {
  return path.join(resolveCodevalancheManagedLocalEnginePaths(env).userDataRoot, RUNTIME_SETTINGS_FILE)
}

export function normalizeCodevalancheDesktopLocalAiRuntimeSettings(
  input: unknown,
): CodevalancheDesktopLocalAiRuntimeSettings {
  const defaults = CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  const idle = raw.idleUnloadSeconds
  const context = raw.defaultContextTokens
  const guardrails = raw.loadGuardrails
  const customBytes = raw.customMaxModelBytes
  return {
    idleUnloadSeconds:
      typeof idle === "number" && Number.isSafeInteger(idle) && idle >= 0 && idle <= MAX_IDLE_UNLOAD_SECONDS
        ? idle
        : defaults.idleUnloadSeconds,
    defaultContextTokens:
      typeof context === "number" &&
      Number.isSafeInteger(context) &&
      context >= MIN_CONTEXT_TOKENS &&
      context <= MAX_CONTEXT_TOKENS
        ? context
        : defaults.defaultContextTokens,
    defaultContextAutomatic:
      typeof raw.defaultContextAutomatic === "boolean" ? raw.defaultContextAutomatic : defaults.defaultContextAutomatic,
    loadGuardrails:
      guardrails === "off" ||
      guardrails === "relaxed" ||
      guardrails === "balanced" ||
      guardrails === "strict" ||
      guardrails === "custom"
        ? guardrails
        : defaults.loadGuardrails,
    customMaxModelBytes:
      typeof customBytes === "number" && Number.isSafeInteger(customBytes) && customBytes > 0
        ? customBytes
        : null,
  }
}

export function readCodevalancheDesktopLocalAiRuntimeSettings(
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheDesktopLocalAiRuntimeSettings {
  const filePath = resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(env)
  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(/*turbopackIgnore: true*/ filePath).mtimeMs
  } catch (error) {
    runtimeSettingsGlobal.__codevalancheDesktopLocalAiRuntimeSettingsCache = null
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS
      : unavailableRuntimeSettings()
  }
  const cached = runtimeSettingsGlobal.__codevalancheDesktopLocalAiRuntimeSettingsCache
  if (cached && cached.path === filePath && cached.mtimeMs === mtimeMs) return cached.value
  try {
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as Record<string, unknown>
    if (parsed?.format !== RUNTIME_SETTINGS_FORMAT) {
      return unavailableRuntimeSettings()
    }
    assertRuntimeSettingsContainers(parsed)
    const value = runtimeSettingsFromDocument(parsed)
    runtimeSettingsGlobal.__codevalancheDesktopLocalAiRuntimeSettingsCache = { path: filePath, mtimeMs, value }
    return value
  } catch {
    return unavailableRuntimeSettings()
  }
}

function runtimeSettingsFromDocument(document: Record<string, unknown>): CodevalancheDesktopLocalAiRuntimeSettings {
  return { ...normalizeCodevalancheDesktopLocalAiRuntimeSettings(document.settings),
    defaultContextAutomatic: !readExplicitFields(document).includes("defaultContextTokens"),
    ...runtimeSettingsIssue(document.settings) }
}

function unavailableRuntimeSettings(): CodevalancheDesktopLocalAiRuntimeSettings {
  return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS,
    unavailableField:"loadGuardrails", unavailableReason:"Runtime settings could not be interpreted by this version. Stored values were preserved." }
}

/**
 * Audit REL-14 (26 Sep 2026): the file could not be read, so nothing is written
 * over it. The reader turns every failure into the defaults, and merging a
 * patch into those used to reset every other setting on disk.
 */
class CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError extends ApplicationError {
  constructor(message: string) {
    super({ code: "local_ai_runtime_settings_unreadable", area: "local-models", messageKey: "errors.localModels.corrupt", retryable: false, diagnosticMessage: message })
  }
}

class CodevalancheDesktopLocalAiRuntimeSettingsValidationError extends ApplicationError {
  constructor(message: string) {
    super({ code: "local_ai_runtime_settings_invalid", area: "local-models", messageKey: "errors.localModels.invalid", retryable: false, diagnosticMessage: message })
  }
}

/** Preserve torn bytes before publication without removing the live settings locator. */
function preserveUnreadableLocalAiRuntimeSettings(filePath: string, bytes: Buffer): void {
  const backupPath = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`
  try {
    // Exclusive create; a failed write removes the partial backup before throwing.
    createExclusiveFileSync(/*turbopackIgnore: true*/ backupPath, bytes)
  } catch {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError("Local model runtime settings could not be read, so nothing was changed. Try again in a moment.")
  }
}

/** Reading and validation must have no recovery side effects, even for a torn file. */
function readLocalAiRuntimeSettingsDocumentForWrite(filePath: string): { document: Record<string, unknown> | null; tornBytes: Buffer | null } {
  let raw: Buffer
  try {
    // This is a user's runtime document, not a file to discover while packaging.
    raw = fs.readFileSync(/*turbopackIgnore: true*/ filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { document: null, tornBytes: null }
    throw new CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError("Local model runtime settings could not be read, so nothing was changed. Try again in a moment.")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    // Recovery is deferred until the complete request is validated and staged.
    return { document: null, tornBytes: raw }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>).format !== RUNTIME_SETTINGS_FORMAT) {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError("Local model runtime settings are in a form this version cannot read, so nothing was changed.")
  }
  assertRuntimeSettingsContainers(parsed as Record<string, unknown>)
  return { document: parsed as Record<string, unknown>, tornBytes: null }
}

function assertRuntimeSettingsContainers(document: Record<string, unknown>): void {
  for (const field of ["settings", "modelSettings", LOCAL_MODEL_THINKING_FIELD]) {
    const value = document[field]
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw new CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError("Runtime settings contain an unsupported settings container; nothing was changed.")
    }
  }
}

export function writeCodevalancheDesktopLocalAiRuntimeSettings(
  patch: Partial<CodevalancheDesktopLocalAiRuntimeSettings>,
  env: NodeJS.ProcessEnv = getEnvironment(),
  modelWrite?: CodevalancheLocalAiModelRuntimeWrite,
): CodevalancheDesktopLocalAiRuntimeSettings {
  if (patch.loadGuardrails !== undefined && !GUARDRAIL_MODES.includes(patch.loadGuardrails)) {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Invalid loading policy; choose a supported guardrail mode.")
  }
  if (patch.customMaxModelBytes !== undefined && patch.customMaxModelBytes !== null
    && (typeof patch.customMaxModelBytes !== "number" || !Number.isSafeInteger(patch.customMaxModelBytes) || patch.customMaxModelBytes <= 0)) {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Invalid custom memory limit; enter a positive byte count.")
  }
  if (patch.defaultContextAutomatic !== undefined && typeof patch.defaultContextAutomatic !== "boolean") {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Automatic context must be a boolean.")
  }
  if (Object.hasOwn(patch,"unavailableReason") || Object.hasOwn(patch,"unavailableField")) {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Invalid settings patch: availability provenance is read-only.")
  }
  if (patch.defaultContextAutomatic === false || Object.hasOwn(patch, "defaultContextTokens")) {
    const tokens = patch.defaultContextTokens
    if (!Number.isSafeInteger(tokens) || tokens! < MIN_CONTEXT_TOKENS || tokens! > MAX_CONTEXT_TOKENS) {
      throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Manual context requires a number between 1024 and 1048576 tokens.")
    }
  }
  if (patch.idleUnloadSeconds !== undefined && (!Number.isSafeInteger(patch.idleUnloadSeconds)
    || patch.idleUnloadSeconds < 0 || patch.idleUnloadSeconds > MAX_IDLE_UNLOAD_SECONDS
    || (patch.idleUnloadSeconds > 0 && patch.idleUnloadSeconds < 60))) {
    throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Idle unload must be 0 (never) or at least 60 seconds.")
  }
  const filePath = resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(env)
  // REL-14: read without effects; validate the whole request before torn-JSON recovery.
  const { document: persistedDocument, tornBytes } = readLocalAiRuntimeSettingsDocumentForWrite(filePath)
  const modelSettings = { ...asObject(persistedDocument?.modelSettings) }
  // W6 item 10: one answer's cap, per exact artifact, OUTSIDE `modelSettings`.
  const responseTokenCaps = { ...asObject(persistedDocument?.[CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD]) }
  const thinkingModes = { ...asObject(persistedDocument?.[LOCAL_MODEL_THINKING_FIELD]) }
  if (modelWrite && Object.hasOwn(modelWrite, "thinking")) {
    const mode = modelWrite.thinking
    if (mode !== null && typeof mode !== "boolean") {
      throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Thinking must be Automatic, On or Off.")
    }
    let key: string
    try { key = codevalancheLocalAiModelSettingsKey(modelWrite.binding) }
    catch (error) { throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError((error as Error).message) }
    if (mode === null) delete thinkingModes[key]
    else thinkingModes[key] = mode
  }
  if (modelWrite && Object.hasOwn(modelWrite, "responseTokenCap")) {
    const cap = modelWrite.responseTokenCap
    if (cap !== null && cap !== undefined && !isValidCodevalancheLocalResponseCap(cap)) {
      throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError("Invalid answer length limit; enter a whole number between 256 and 1048576 tokens, or choose Automatic.")
    }
    let key: string
    try { key = codevalancheLocalAiModelSettingsKey(modelWrite.binding) }
    catch (error) { throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError((error as Error).message) }
    if (cap === null || cap === undefined) delete responseTokenCaps[key]
    else responseTokenCaps[key] = cap
  }
  if (modelWrite) {
    try {
      const key = codevalancheLocalAiModelSettingsKey(modelWrite.binding)
      validateCodevalancheLocalAiModelSettingsPatch(modelWrite.settings)
      const prior = asObject(modelSettings[key])
      if (Object.hasOwn(modelSettings,key)) {
        if (!modelSettings[key] || typeof modelSettings[key] !== "object" || Array.isArray(modelSettings[key])) {
          throw new Error("Saved model settings record is unsupported; nothing was changed.")
        }
        if (codevalancheLocalAiModelSettingsKey(prior.binding as CodevalancheLocalAiModelBinding) !== key) {
          throw new Error("Saved model settings binding is incompatible; nothing was changed.")
        }
        if (!prior.settings || typeof prior.settings !== "object" || Array.isArray(prior.settings)) {
          throw new Error("Saved model settings are unsupported; nothing was changed.")
        }
      }
      const priorSettings = asObject(prior.settings)
      // Do not edit a record written by a newer schema into a partial downgrade.
      validateCodevalancheLocalAiModelSettingsPatch(priorSettings)
      const legacy = asObject(persistedDocument?.settings).defaultContextTokens
      const migrate = modelWrite.migrateLegacyContext === true
        && persistedDocument && readExplicitFields(persistedDocument).includes("defaultContextTokens")
        && Number.isSafeInteger(legacy) && (legacy as number) >= MIN_CONTEXT_TOKENS && (legacy as number) <= MAX_CONTEXT_TOKENS
      modelSettings[key] = {
        ...prior, binding: modelWrite.binding,
        settings: { ...CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, ...priorSettings,
          ...(migrate ? { contextTokens: legacy } : {}), ...modelWrite.settings },
      }
    } catch (error) {
      throw new CodevalancheDesktopLocalAiRuntimeSettingsValidationError((error as Error).message)
    }
  }
  const current = persistedDocument
    ? normalizeCodevalancheDesktopLocalAiRuntimeSettings(persistedDocument.settings)
    : CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS
  const next = normalizeCodevalancheDesktopLocalAiRuntimeSettings({ ...current, ...patch })
  let explicitFields = persistedDocument ? readExplicitFields(persistedDocument) : []
  if (patch.defaultContextAutomatic === true) {
    explicitFields = explicitFields.filter((field) => field !== "defaultContextTokens")
  } else if ((Object.prototype.hasOwnProperty.call(patch, "defaultContextTokens") || patch.defaultContextAutomatic === false)
    && !explicitFields.includes("defaultContextTokens")) {
    explicitFields.push("defaultContextTokens")
  }
  const contextAutomatic = !explicitFields.includes("defaultContextTokens")
  const { defaultContextAutomatic: _derived, ...storable } = next
  const { defaultContextTokens: _displayOnlyContext, ...withoutImplicitContext } = storable
  const priorSettings = asObject(persistedDocument?.settings)
  const persistedSettings: Record<string, unknown> = { ...priorSettings }
  for (const [field,value] of Object.entries(contextAutomatic ? withoutImplicitContext : storable)) {
    // A normalized display fallback is not authority to overwrite untouched data.
    if (!Object.hasOwn(priorSettings,field) || Object.hasOwn(patch,field)) persistedSettings[field]=value
  }
  delete persistedSettings.defaultContextAutomatic
  const priorContext = priorSettings.defaultContextTokens
  if (contextAutomatic && (patch.defaultContextAutomatic === true || priorContext === undefined
    || (typeof priorContext === "number" && Number.isSafeInteger(priorContext) && priorContext >= MIN_CONTEXT_TOKENS && priorContext <= MAX_CONTEXT_TOKENS))) {
    delete persistedSettings.defaultContextTokens
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  // Audit REL-14: a temporary file of its own (two writers cannot share one),
  // synced before the rename publishes it.
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    createExclusiveFileSync(
      /*turbopackIgnore: true*/ tempPath,
      `${JSON.stringify(withModelThinking(withResponseTokenCaps({ ...persistedDocument, format: RUNTIME_SETTINGS_FORMAT, settings: persistedSettings, explicitFields,
        ...(Object.keys(modelSettings).length ? { modelSettings } : {}),
      }, responseTokenCaps), thinkingModes), null, 2)}\n`,
    )
    if (tornBytes) preserveUnreadableLocalAiRuntimeSettings(filePath, tornBytes)
    moveEntrySync(tempPath, filePath)
  } finally {
    // Includes write/fsync/backup failures, not only a failed final rename.
    try { fs.rmSync(tempPath, { force: true }) } catch { /* Do not mask a publication failure. */ }
  }
  runtimeSettingsGlobal.__codevalancheDesktopLocalAiRuntimeSettingsCache = null
  return { ...next, defaultContextAutomatic: contextAutomatic, ...runtimeSettingsIssue(persistedSettings) }
}

/** W6 item 10: the caps container is written only while it holds a cap. */
function withResponseTokenCaps(document: Record<string, unknown>, caps: Record<string, unknown>): Record<string, unknown> {
  const { [CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD]: _previous, ...rest } = document
  return Object.keys(caps).length ? { ...rest, [CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD]: caps } : rest
}

/** W6 item 10: the saved cap on one answer for this artifact; null = Automatic (or an unusable value). */
function responseTokenCapFromDocument(binding: CodevalancheLocalAiModelBinding, document: Record<string, unknown> | null): number | null {
  try {
    const cap = asObject(document?.[CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD])[codevalancheLocalAiModelSettingsKey(binding)]
    return isValidCodevalancheLocalResponseCap(cap) ? cap : null
  } catch {
    return null
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function readCodevalancheDesktopLocalAiModelRuntimeSettings(
  binding: CodevalancheLocalAiModelBinding,
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheLocalAiModelRuntimeSettings {
  const state=readCodevalancheDesktopLocalAiModelRuntimeSettingsState(binding,env)
  if (state.reason) throw new CodevalancheDesktopLocalAiRuntimeSettingsUnreadableError(state.reason)
  return state.settings
}

export function readCodevalancheDesktopLocalAiModelRuntimeSettingsState(
  binding: CodevalancheLocalAiModelBinding,
  env: NodeJS.ProcessEnv = getEnvironment(),
): { settings: CodevalancheLocalAiModelRuntimeSettings; reason: string | null } {
  try {
    codevalancheLocalAiModelSettingsKey(binding)
    const file = resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(env)
    if (!fs.existsSync(file)) return { settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, reason: null }
    const document = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8"))
    if (document.format !== RUNTIME_SETTINGS_FORMAT) throw new Error("Model settings format is not supported; stored values were preserved.")
    assertRuntimeSettingsContainers(document)
    return modelRuntimeSettingsFromDocument(binding, document)
  } catch (error) {
    return { settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, reason: (error as Error).message }
  }
}

function modelRuntimeSettingsFromDocument(binding: CodevalancheLocalAiModelBinding, document: Record<string, unknown> | null)
  : { settings: CodevalancheLocalAiModelRuntimeSettings; reason: string | null } {
  try {
    const key = codevalancheLocalAiModelSettingsKey(binding)
    const modelRecords=asObject(document?.modelSettings)
    if (!Object.hasOwn(modelRecords,key)) return { settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, reason: null }
    const rawRecord=modelRecords[key]
    if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) throw new Error("Saved model settings record is unsupported; stored values were preserved.")
    const record = rawRecord as Record<string, unknown>
    if (codevalancheLocalAiModelSettingsKey(record.binding as CodevalancheLocalAiModelBinding) !== key) throw new Error("Model settings binding does not match this artifact.")
    validateCodevalancheLocalAiModelSettingsPatch(record.settings)
    return { settings: { ...CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, ...record.settings }, reason: null }
  } catch (error) {
    return { settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, reason: (error as Error).message }
  }
}

/** One disk document supplies the global policy and every exact-artifact response entry. */
export function readCodevalancheDesktopLocalAiSettingsSnapshot(bindings: readonly CodevalancheLocalAiModelBinding[], env: NodeJS.ProcessEnv = getEnvironment()) {
  let document: Record<string, unknown> | null = null
  let reason: string | null = null
  try {
    document = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(env), "utf8"))
    if (document?.format !== RUNTIME_SETTINGS_FORMAT) throw new Error("Model settings format is not supported; stored values were preserved.")
    assertRuntimeSettingsContainers(document)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") reason = (error as Error).message
  }
  return {
    runtimeSettings: reason ? unavailableRuntimeSettings() : document ? runtimeSettingsFromDocument(document) : CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS,
    models: bindings.map(binding => reason
      ? { settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, reason, responseTokenCap: null }
      : { ...modelRuntimeSettingsFromDocument(binding, document), responseTokenCap: responseTokenCapFromDocument(binding, document),
          ...thinkingFromDocument(binding, document) }),
  }
}

function thinkingFromDocument(binding: CodevalancheLocalAiModelBinding, document: Record<string, unknown> | null): { thinking?: boolean; reason?: string } {
  try { const thinking = readModelThinking(document, binding); return thinking === null ? {} : { thinking } }
  catch (error) { return { reason: (error as Error).message } }
}

/**
 * Which settings a person chose by hand. v1 files predate provenance: a valid
 * context in one of them is kept as chosen rather than invented as the display
 * default. engine-control reads the same marker (`saved_runtime_setting`).
 */
function readExplicitFields(document: Record<string, unknown>): string[] {
  if (document.format !== RUNTIME_SETTINGS_FORMAT) return []
  if (Array.isArray(document.explicitFields)) {
    return document.explicitFields.filter((field): field is string => typeof field === "string")
  }
  const legacySettings = document.settings
  const legacyContext = legacySettings && typeof legacySettings === "object" && !Array.isArray(legacySettings)
    ? (legacySettings as Record<string, unknown>).defaultContextTokens
    : undefined
  return typeof legacyContext === "number" && Number.isSafeInteger(legacyContext)
    && legacyContext >= MIN_CONTEXT_TOKENS && legacyContext <= MAX_CONTEXT_TOKENS
    ? ["defaultContextTokens"]
    : []
}

/**
 * The idle TTL the engine spawn passes down. An explicit environment value is
 * an operator override and wins; otherwise the settings file speaks; 0 means
 * the eviction ticker is never armed.
 */
export function resolveCodevalancheDesktopLocalAiIdleUnloadSeconds(
  env: NodeJS.ProcessEnv = getEnvironment(),
): number {
  const explicit = env[CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_ENV]?.trim()
  if (explicit !== undefined && explicit !== "") {
    const parsed = Number.parseInt(explicit, 10)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return Math.min(parsed, MAX_IDLE_UNLOAD_SECONDS)
  }
  return readCodevalancheDesktopLocalAiRuntimeSettings(env).idleUnloadSeconds
}

export type CodevalancheDesktopLocalAiLoadGuardrailVerdict = {
  readonly allowed: boolean
  readonly reason: string | null
}

/**
 * Load guardrails (LM Studio parity): a pre-start size check against the
 * OBSERVED machine. Missing facts always ALLOW — unknown hardware is
 * unavailable, not incompatibility (the compatibility module's law) — so the
 * guardrail can only ever refuse a load the fingerprint proves oversized.
 */
export function evaluateCodevalancheDesktopLocalAiLoadGuardrail(input: {
  readonly modelLabel: string
  readonly sizeBytes: number | null
  readonly fingerprint: Pick<CodevalancheDesktopHardwareFingerprint, "totalRamBytes" | "maxVramBytes">
  readonly settings?: CodevalancheDesktopLocalAiRuntimeSettings
}): CodevalancheDesktopLocalAiLoadGuardrailVerdict {
  const settings = input.settings ?? readCodevalancheDesktopLocalAiRuntimeSettings()
  if (settings.loadGuardrails === "off") return { allowed: true, reason: null }
  const sizeBytes = input.sizeBytes
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { allowed: true, reason: null }
  }

  if (settings.loadGuardrails === "custom") {
    if (settings.customMaxModelBytes === null) return { allowed: true, reason: null }
    if (sizeBytes <= settings.customMaxModelBytes) return { allowed: true, reason: null }
    return {
      allowed: false,
      reason: `${input.modelLabel} is larger than the custom guardrail limit you set (${formatGuardrailGib(sizeBytes)} > ${formatGuardrailGib(settings.customMaxModelBytes)}).`,
    }
  }

  const ram = typeof input.fingerprint.totalRamBytes === "number" && input.fingerprint.totalRamBytes > 0
    ? input.fingerprint.totalRamBytes
    : null
  if (ram === null) return { allowed: true, reason: null }
  const vram = typeof input.fingerprint.maxVramBytes === "number" && input.fingerprint.maxVramBytes > 0
    ? input.fingerprint.maxVramBytes
    : 0
  const ramFraction =
    settings.loadGuardrails === "relaxed" ? 0.9 : settings.loadGuardrails === "balanced" ? 0.75 : 0.6
  const budget = ram * ramFraction + vram
  if (sizeBytes <= budget) return { allowed: true, reason: null }
  return {
    allowed: false,
    reason: `${input.modelLabel} (${formatGuardrailGib(sizeBytes)}) exceeds this PC's ${settings.loadGuardrails} loading guardrail (${formatGuardrailGib(budget)} budget). Lower the guardrail in Local Models settings to load it anyway.`,
  }
}

function formatGuardrailGib(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`
}
