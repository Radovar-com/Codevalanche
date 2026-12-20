import { createHash } from "node:crypto"
import path from "node:path"
import { buildCodevalancheDesktopModelAuthoritySignature } from "../../../lib/desktop/codevalancheDesktopModelAuthoritySignature.ts"
import { retireCodevalancheDesktopModelsRouteStaleAnswers } from "../../../lib/desktop/codevalancheDesktopModelsRouteCache.ts"
import { withRecoverableFileLock } from "../../../lib/codevalanche/workspace/recoverableFileLock.ts"
import { ClaudeCliModelIdValidationError } from "../../../lib/desktop/claudeCliInvocationIdentity.ts"
import { CodevalancheModelPreferenceWriteError } from "../../../lib/ai/codevalancheModelPreference.ts"
import { assertCodevalancheDesktopSettingsModelPreferenceWrite } from "../../../lib/desktop/codevalancheDesktopSettingsModelPreferences.ts"
import { normalizeCodevalancheDesktopProviderSettings, type CodevalancheDesktopProviderSettingsWarning } from "../../../lib/desktop/settings/providerSettings.ts"
import { isValidCodevalancheModelFavorites } from "../../../lib/desktop/settings/modelFavoritesSettings.ts"
import { isValidCodevalancheConnectionModelSettings } from "../../../lib/desktop/settings/connectionModelSettings.ts"
import { readCodevalancheRemoteModelCatalogRevision } from "../../../lib/ai/codevalancheRemoteModelCatalog.ts"
import { listCodevalancheDesktopConnectionModelOptions } from "../../../lib/desktop/codevalancheDesktopModelPickerBridge.ts"

import {
  buildCodevalancheProviderConnectionDisabled,
} from "../../../lib/ai/codevalancheProviderConnectionStatus.ts"
import {
  exportCodevalancheDesktopSettingsForBackup,
  isSupportedCodevalancheDesktopSettingsSchemaVersion,
  listCodevalancheDesktopProviderReadiness,
  mergeCodevalancheDesktopSettingsBackup,
  redactCodevalancheDesktopSettings,
  validateCodevalancheDesktopSettings,
  type CodevalancheDesktopProviderReadiness,
  type CodevalancheDesktopRuntimeProviderStatus,
  type CodevalancheDesktopSettings,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  loadCodevalancheDesktopSettings,
  resolveCodevalancheDesktopSettingsAuthority,
  resolveCodevalancheDesktopSettingsPath,
  type CodevalancheDesktopSettingsAuthorityState,
  type CodevalancheDesktopSettingsLoaderEnv,
  type CodevalancheDesktopSettingsLoadState,
  type CodevalancheDesktopSettingsLoadResult,
  type CodevalancheDesktopSettingsLoadSource,
} from "../../../lib/desktop/codevalancheDesktopSettingsLoader.ts"

const CODEVALANCHE_DESKTOP_SETTINGS_UNAVAILABLE_READINESS_MESSAGE =
  "Desktop settings are unavailable; provider readiness cannot be trusted."

export type CodevalancheDesktopSettingsApiResult = {
  readonly ok: boolean
  /**
   * Compare-and-set token for the document this result describes. Derived
   * from the canonical export bytes, so it needs no schema field and two
   * processes that loaded the same file always agree on it.
   */
  readonly revision: string
  readonly statusCode: number
  readonly settings: CodevalancheDesktopSettings
  readonly providerReadiness: readonly CodevalancheDesktopProviderReadiness[]
  readonly source: CodevalancheDesktopSettingsLoadSource
  readonly loadState: CodevalancheDesktopSettingsLoadState
  readonly settingsAuthority: CodevalancheDesktopSettingsAuthorityState
  readonly settingsPath: string | null
  readonly writable: boolean
  readonly error: string | null
  readonly warnings?: readonly CodevalancheDesktopProviderSettingsWarning[]
}

export type CodevalancheDesktopSettingsApiIo = {
  readonly env?: CodevalancheDesktopSettingsLoaderEnv
  readonly readText?: (filePath: string) => Promise<string>
  readonly writeText?: (filePath: string, text: string) => Promise<void>
  readonly ensureDir?: (dirPath: string) => Promise<void>
  readonly runtimeProviderStatuses?: readonly CodevalancheDesktopRuntimeProviderStatus[]
  /**
   * The revision the caller believes it is writing over. Omitted (or empty)
   * keeps the pre-CAS behaviour, so a caller that has not adopted it is not
   * broken; supplied and stale is refused with settings_revision_conflict.
   */
  readonly expectedRevision?: string | null
  /** Exact snapshot already loaded by a composition root; avoids split reads. */
  readonly loadedSettings?: CodevalancheDesktopSettingsLoadResult
  /** An embedding with custom I/O may supply the same store's writer lock. */
  readonly withWriteLock?: (callback: () => Promise<CodevalancheDesktopSettingsApiResult>) => Promise<CodevalancheDesktopSettingsApiResult>
}

export async function executeCodevalancheDesktopSettingsGet(
  input: CodevalancheDesktopSettingsApiIo = {},
): Promise<CodevalancheDesktopSettingsApiResult> {
  const loaded = input.loadedSettings ?? await loadCodevalancheDesktopSettings({
    env: input.env,
    readText: input.readText,
  })
  const settingsAuthority = resolveCodevalancheDesktopSettingsAuthority({
    env: input.env,
    loaded,
  })
  // `writable` states whether a PUT would be ADMITTED, so it mirrors the PUT's
  // own refusal below. A damaged or unreadable file used to answer
  // `writable: true` here while every save was refused with 409, which is how
  // the dialog offered controls that could never work.
  const admitsWrites = settingsAuthority.ready
    && loaded.state !== "invalid_file"
    && loaded.state !== "read_failed"
  return buildCodevalancheDesktopSettingsApiResult({
    ok: true,
    statusCode: 200,
    settings: loaded.settings,
    source: loaded.source,
    loadState: loaded.state,
    warnings: loaded.warnings,
    settingsAuthority,
    settingsPath: loaded.settingsPath,
    writable: admitsWrites && isWritableCodevalancheDesktopSettingsPath(loaded.settingsPath) && Boolean(input.writeText),
    error: settingsAuthority.state === "first_run_defaults" ? null : loaded.error,
    runtimeProviderStatuses: input.runtimeProviderStatuses,
  })
}

export async function executeCodevalancheDesktopSettingsPut(
  input: CodevalancheDesktopSettingsApiIo & {
    readonly body?: unknown
    /** Internal field-scoped mutation, evaluated on fresh state under the lock. */
    readonly updateSettings?: (current: CodevalancheDesktopSettings) => CodevalancheDesktopSettings
  },
): Promise<CodevalancheDesktopSettingsApiResult> {
  const perform = () => executeCodevalancheDesktopSettingsPutLocked({
    ...input,
    // A route's earlier GET is presentation evidence, not write authority.
    loadedSettings: input.readText ? undefined : input.loadedSettings,
  })
  const settingsPath = resolveCodevalancheDesktopSettingsPath(input.env)
  if (!isWritableCodevalancheDesktopSettingsPath(settingsPath) || !input.writeText) return perform()
  if (input.withWriteLock) return input.withWriteLock(perform)
  return withCodevalancheDesktopSettingsWriteLock(settingsPath, perform)
}

/** The one writer lock over settings.json, shared by every mutation of it. */
export function withCodevalancheDesktopSettingsWriteLock<T>(
  settingsPath: string,
  perform: () => Promise<T>,
): Promise<T> {
  return withRecoverableFileLock({
    lockPath: `${settingsPath}.write.lock`, timeoutMs: 15_000, staleMs: 30_000, retryMs: 20,
    isLegacyOwnerAlive: () => false,
    createTimeoutError: () => new Error("settings_write_busy"),
    acceptReleaseErrorAfterSuccessfulExecution: true,
  }, perform)
}

async function executeCodevalancheDesktopSettingsPutLocked(
  input: Parameters<typeof executeCodevalancheDesktopSettingsPut>[0],
): Promise<CodevalancheDesktopSettingsApiResult> {
  const settingsPath = resolveCodevalancheDesktopSettingsPath(input.env)
  const loaded = input.loadedSettings ?? await loadCodevalancheDesktopSettings({
    env: input.env,
    readText: input.readText,
  })
  const loadedSettingsAuthority = resolveCodevalancheDesktopSettingsAuthority({
    env: input.env,
    loaded,
  })
  const writable = isWritableCodevalancheDesktopSettingsPath(settingsPath) && Boolean(input.writeText)

  if (!writable || !settingsPath || !input.writeText) {
    return buildCodevalancheDesktopSettingsApiResult({
      ok: false,
      statusCode: 400,
      settings: loaded.settings,
      source: loaded.source,
      loadState: loaded.state,
      warnings: loaded.warnings,
      settingsAuthority: loadedSettingsAuthority,
      settingsPath,
      writable: false,
      error: "codevalanche_desktop_settings_path_unavailable",
      runtimeProviderStatuses: input.runtimeProviderStatuses,
    })
  }

  // A declared Desktop settings file is the authority for provider access.
  // If it exists but is invalid or cannot be read, merging the submitted body
  // over loader defaults would silently replace the user's configuration.
  // For declared Desktop authority, only canonical userData ENOENT is
  // `first_run_defaults` and may create settings.json below.
  // Legacy browser reads may use undeclared defaults. That compatibility does
  // not authorize overwriting a document the reader failed to understand.
  if (!loadedSettingsAuthority.ready || loaded.state === "invalid_file" || loaded.state === "read_failed") {
    return buildCodevalancheDesktopSettingsApiResult({
      ok: false,
      statusCode: 409,
      settings: loaded.settings,
      source: loaded.source,
      loadState: loaded.state,
      warnings: loaded.warnings,
      settingsAuthority: { ...loadedSettingsAuthority, ready: false, state: "unavailable", error: "settings_unavailable" },
      settingsPath,
      writable: false,
      error: "settings_unavailable",
      runtimeProviderStatuses: input.runtimeProviderStatuses,
    })
  }

  // Compare-and-set. A whole-document PUT that states the revision it read
  // may only land on that exact document: without this, two windows both
  // reading N and each changing a DIFFERENT field both returned 200 and the
  // later write restored the earlier one's field, with nothing on either
  // screen saying a preference was lost. A caller that states no revision
  // keeps the old behaviour.
  const expectedRevision = input.expectedRevision?.trim()
  if (expectedRevision) {
    const currentRevision = computeCodevalancheDesktopSettingsRevision(loaded.settings)
    if (expectedRevision !== currentRevision) {
      return buildCodevalancheDesktopSettingsApiResult({
        ok: false,
        statusCode: 409,
        settings: loaded.settings,
        source: loaded.source,
        loadState: loaded.state,
        warnings: loaded.warnings,
        settingsAuthority: loadedSettingsAuthority,
        settingsPath,
        writable: true,
        error: CODEVALANCHE_DESKTOP_SETTINGS_REVISION_CONFLICT,
        runtimeProviderStatuses: input.runtimeProviderStatuses,
      })
    }
  }

  const body = input.updateSettings ? input.updateSettings(loaded.settings) : input.body
  if (!isCodevalancheDesktopSettingsLike(body) || !isSupportedCodevalancheDesktopSettingsSchemaVersion(body.schemaVersion)
    || (body.modelFavorites !== undefined && !isValidCodevalancheModelFavorites(body.modelFavorites))
    || body.providers.some(provider => !provider || typeof provider !== "object" || Array.isArray(provider)
      || (provider.connectionModelSettings !== undefined && !isValidCodevalancheConnectionModelSettings(provider.connectionModelSettings, provider.providerId)))) {
    return buildCodevalancheDesktopSettingsApiResult({
      ok: false,
      statusCode: 400,
      settings: loaded.settings,
      source: loaded.source,
      loadState: loaded.state,
      warnings: loaded.warnings,
      settingsAuthority: loadedSettingsAuthority,
      settingsPath,
      writable: true,
      error: "invalid_codevalanche_desktop_settings_shape",
      runtimeProviderStatuses: input.runtimeProviderStatuses,
    })
  }

  // Validate the original incoming bytes before tolerant upcast/merge can
  // recover a pin or publish provider removals. A mutation must be explicit.
  try {
    assertCodevalancheDesktopSettingsModelPreferenceWrite(loaded.settings, body)
    for (const provider of body.providers) {
      if (provider && typeof provider === "object" && !Array.isArray(provider)) {
        normalizeCodevalancheDesktopProviderSettings(provider as unknown as Record<string, unknown>)
      }
    }
  } catch (error) {
    if (!(error instanceof ClaudeCliModelIdValidationError) && !(error instanceof CodevalancheModelPreferenceWriteError)) throw error
    return buildCodevalancheDesktopSettingsApiResult({
      ok: false, statusCode: 400, settings: loaded.settings, source: loaded.source,
      loadState: loaded.state, settingsAuthority: loadedSettingsAuthority, settingsPath,
      writable: true, error: error.code, warnings: loaded.warnings,
      runtimeProviderStatuses: input.runtimeProviderStatuses,
    })
  }
  const merged = mergeCodevalancheDesktopSettingsBackup(loaded.settings, body)
  const validation = validateCodevalancheDesktopSettings(merged)
  if (!validation.valid) {
    return buildCodevalancheDesktopSettingsApiResult({
      ok: false,
      statusCode: 400,
      settings: loaded.settings,
      source: loaded.source,
      loadState: loaded.state,
      warnings: loaded.warnings,
      settingsAuthority: loadedSettingsAuthority,
      settingsPath,
      writable: true,
      error: validation.errors.join(", "),
      runtimeProviderStatuses: input.runtimeProviderStatuses,
    })
  }

  const safeJson = `${exportCodevalancheDesktopSettingsForBackup(merged)}\n`
  if (!input.updateSettings || body !== loaded.settings || loaded.source !== "file") {
    if (input.ensureDir) await input.ensureDir(path.dirname(settingsPath))
    await input.writeText(settingsPath, safeJson)
  }

  // A write that moved the model authority makes every models answer this
  // process already computed describe settings that no longer exist. Retiring
  // them is what stops the next picker mount - one that does not send
  // fresh=1 - from being handed the pre-change list (audit #8). Keyed on the
  // model-authority signature, so writing a terminal font or a diff view still
  // retires nothing (audit #6).
  if (buildCodevalancheDesktopModelAuthoritySignature(loaded.settings)
    !== buildCodevalancheDesktopModelAuthoritySignature(merged)) {
    retireCodevalancheDesktopModelsRouteStaleAnswers()
  }

  return buildCodevalancheDesktopSettingsApiResult({
    ok: true,
    statusCode: 200,
    settings: merged,
    source: "file",
    loadState: "file",
    settingsAuthority: {
      declared: Boolean(
        input.env?.CODEVALANCHE_DESKTOP_SETTINGS_PATH?.trim()
        || input.env?.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
      ),
      ready: true,
      state: "settings_file",
      error: null,
    },
    settingsPath,
    writable: true,
    error: null,
    runtimeProviderStatuses: input.runtimeProviderStatuses,
  })
}

function isCodevalancheDesktopSettingsLike(value: unknown): value is CodevalancheDesktopSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Partial<CodevalancheDesktopSettings>
  return typeof candidate.schemaVersion === "string" &&
    Array.isArray(candidate.providers)
}

export function isWritableCodevalancheDesktopSettingsPath(
  settingsPath: string | null | undefined,
): settingsPath is string {
  return Boolean(settingsPath && path.isAbsolute(settingsPath) && path.basename(settingsPath) === "settings.json")
}

/**
 * One settings document, one revision. The digest is taken over the canonical
 * backup export -- the exact bytes a write persists -- so a load of what a
 * write produced hashes back to the revision that write reported.
 */
export function computeCodevalancheDesktopSettingsRevision(
  settings: CodevalancheDesktopSettings,
): string {
  return createHash("sha256")
    .update(exportCodevalancheDesktopSettingsForBackup(settings), "utf8")
    .digest("hex")
    .slice(0, 32)
}

export const CODEVALANCHE_DESKTOP_SETTINGS_REVISION_HEADER = "x-codevalanche-settings-revision"
export const CODEVALANCHE_DESKTOP_SETTINGS_REVISION_CONFLICT = "settings_revision_conflict"

/**
 * W7-MODELS: while a signed model catalog is installed in this process, each
 * row carries the server's own picker list for its provider. Without one the
 * answer is unchanged and the client's built-in list is the same list.
 */
function attachCodevalancheRemoteModelCatalogOptions(
  readiness: readonly CodevalancheDesktopProviderReadiness[],
): readonly CodevalancheDesktopProviderReadiness[] {
  if (readCodevalancheRemoteModelCatalogRevision() === null) return readiness
  return readiness.map((provider) => ({
    ...provider,
    modelOptions: listCodevalancheDesktopConnectionModelOptions(provider.providerId),
  }))
}

function buildCodevalancheDesktopSettingsApiResult(input: {
  readonly ok: boolean
  readonly statusCode: number
  readonly settings: CodevalancheDesktopSettings
  readonly source: CodevalancheDesktopSettingsLoadSource
  readonly loadState: CodevalancheDesktopSettingsLoadState
  readonly settingsAuthority: CodevalancheDesktopSettingsAuthorityState
  readonly settingsPath: string | null
  readonly writable: boolean
  readonly error: string | null
  readonly warnings?: readonly CodevalancheDesktopProviderSettingsWarning[]
  readonly runtimeProviderStatuses?: readonly CodevalancheDesktopRuntimeProviderStatus[]
}): CodevalancheDesktopSettingsApiResult {
  // The revision identifies the DOCUMENT, not the projection, so it is taken
  // before redaction: a client must never be able to change the identity of
  // what it is writing over by echoing a redacted secret back.
  const revision = computeCodevalancheDesktopSettingsRevision(input.settings)
  const settings = redactCodevalancheDesktopSettings(input.settings)
  const providerReadiness = attachCodevalancheRemoteModelCatalogOptions(
    listCodevalancheDesktopProviderReadiness(settings, input.runtimeProviderStatuses),
  )
  return {
    ok: input.ok,
    revision,
    statusCode: input.statusCode,
    settings,
    providerReadiness: input.settingsAuthority.state === "unavailable"
      ? providerReadiness.map((provider) => ({
          ...provider,
          status: "disabled" as const,
          message: CODEVALANCHE_DESKTOP_SETTINGS_UNAVAILABLE_READINESS_MESSAGE,
          // The spread carries `connection` too. Forcing only the legacy word to
          // "disabled" while leaving a `runnable` union attached would ship a
          // row that reads "Ready" the moment the UI prefers the union — the
          // untrusted-authority denial has to hold in BOTH vocabularies.
          connection: buildCodevalancheProviderConnectionDisabled({
            providerId: provider.providerId,
            source: "settings",
            detail: CODEVALANCHE_DESKTOP_SETTINGS_UNAVAILABLE_READINESS_MESSAGE,
          }),
        }))
      : providerReadiness,
    source: input.source,
    loadState: input.loadState,
    settingsAuthority: input.settingsAuthority,
    settingsPath: input.settingsPath,
    writable: input.writable,
    error: input.error,
    ...(input.warnings?.length ? { warnings: input.warnings } : {}),
  }
}
