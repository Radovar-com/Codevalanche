import type { RuntimeProviderReport } from "../generated/contracts/workspace-routes/settings-reads.ts"
import { redactCodevalancheSettingsExtensionSecrets } from "./settings/settingsExtensionRedaction.ts"
import { CODEVALANCHE_DESKTOP_PROVIDER_IDENTITY_PROVENANCE, resolveCodevalancheDesktopProviderIdentityProvenance, copyCodevalancheDesktopProviderIdentityProvenance } from "./settings/providerIdentityProvenance.ts"
import { CodevalancheModelPreferenceSchema, type CodevalancheModelPreference } from "../ai/codevalancheModelPreference.ts"
import { isCodevalancheHarnessDefaultModelId } from "../ai/codevalancheHarnessDefaultModel.ts"
import { mergeCodevalancheDesktopDefaultModelPreference, mergeCodevalancheDesktopPinnedModelPreference } from "./codevalancheDesktopSettingsModelPreferences.ts"
import type { CodevalancheProviderConnectionStatus } from "../ai/codevalancheProviderConnectionStatus.ts"
import { parseCodevalancheJsonText } from "../jsonText.ts"
import { createDefaultCodevalancheModelFavorites, normalizeCodevalancheModelFavorites, type CodevalancheModelFavoritesPreference } from "./settings/modelFavoritesSettings.ts"
import { normalizeCodevalancheConnectionModelSettings } from "./settings/connectionModelSettings.ts"
import {
  isCodevalancheProviderDriverId,
  resolveCodevalanchePersistedProviderDriverId,
} from "../ai/providerIdentity.ts"
import { CODEVALANCHE_DESKTOP_DEFAULT_LOCAL_AI_ROLE_DEFAULTS } from "./codevalancheDesktopLocalAiCatalog.ts"
import {
  createDefaultCodevalancheOnboardingSettings,
  normalizeCodevalancheOnboardingSettings,
  type CodevalancheOnboardingSettings,
} from "./onboarding/codevalancheOnboardingSettings.ts"
import {
  createDefaultCodevalancheDesktopQuickAskSettings,
  normalizeCodevalancheDesktopQuickAskSettings,
  type CodevalancheDesktopQuickAskSettings,
} from "./codevalancheDesktopQuickAsk.ts"
import {
  createDefaultCodevalancheDesktopArchiveSettings,
  normalizeCodevalancheDesktopArchiveSettings,
  type CodevalancheDesktopArchiveSettings,
} from "./settings/codevalancheDesktopArchiveSettings.ts"
import {
  createDefaultCodevalancheDesktopAutomationsSettings,
  normalizeCodevalancheDesktopAutomationsSettings,
  type CodevalancheDesktopAutomationsSettings,
} from "./automations/codevalancheDesktopAutomationVisibility.ts"
import {
  createDefaultCodevalancheDesktopTerminalSettings,
  createDefaultCodevalancheDesktopDiffSettings,
  createDefaultCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopTerminalSettings,
  normalizeCodevalancheDesktopDiffSettings,
  normalizeCodevalancheDesktopGitSettings,
  type CodevalancheDesktopTerminalSettings,
  type CodevalancheDesktopDiffSettings,
  type CodevalancheDesktopGitSettings,
} from "./settings/terminalAndSourceControlSettings.ts"
export {
  CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS,
  CODEVALANCHE_DESKTOP_INTEGRATED_SHELL_PREFERENCES,
  CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS,
  CODEVALANCHE_DESKTOP_GIT_BRANCH_PREFIX_MAX_CHARS,
  createDefaultCodevalancheDesktopTerminalSettings,
  createDefaultCodevalancheDesktopDiffSettings,
  createDefaultCodevalancheDesktopGitSettings,
  isCodevalancheDesktopIntegratedShellPreference,
  normalizeCodevalancheDesktopTerminalSettings,
  normalizeCodevalancheDesktopDiffSettings,
  normalizeCodevalancheDesktopGitBranchPrefix,
  normalizeCodevalancheDesktopGitSettings,
} from "./settings/terminalAndSourceControlSettings.ts"
export type {
  CodevalancheDesktopIntegratedShellPreference,
  CodevalancheDesktopTerminalSettings,
  CodevalancheDesktopDiffSettings,
  CodevalancheDesktopGitMergeMethod,
  CodevalancheDesktopGitSettings,
} from "./settings/terminalAndSourceControlSettings.ts"
import {
  createDefaultCodevalancheDesktopCompanionSettings,
  normalizeCodevalancheDesktopCompanionSettings,
  type CodevalancheDesktopCompanionSettings,
} from "./settings/codevalancheDesktopCompanionSettings.ts"
import {
  createDefaultCodevalancheDesktopLocalizationSettings,
  normalizeCodevalancheDesktopLocalizationSettings,
  type CodevalancheDesktopLocalizationSettings,
} from "./localization/codevalancheDesktopLocalizationSettings.ts"
import {
  listPublishedCodevalancheDesktopProviderRemovals,
  publishCodevalancheDesktopProviderRemovals,
} from "./settings/codevalancheDesktopSettingsChanges.ts"
import {
  createDefaultCodevalancheDesktopUpdateSettings,
  normalizeCodevalancheDesktopUpdateSettings,
  type CodevalancheDesktopUpdateSettings,
} from "./updates/codevalancheDesktopUpdateAutoDownload.ts"
import {
  normalizeCodevalancheDesktopVoiceSettings,
  type CodevalancheDesktopVoiceSettings,
} from "./voice/codevalancheDesktopVoiceSettings.ts"
import {
  createDefaultCodevalancheDesktopBrowserSettings,
  normalizeCodevalancheDesktopBrowserSettings,
  type CodevalancheDesktopBrowserSettings,
} from "./settings/browserSettings.ts"
export {
  CODEVALANCHE_DESKTOP_BROWSER_SITE_OVERRIDE_LIMIT,
  CODEVALANCHE_DESKTOP_BROWSER_LEGACY_AGENT_CONTROL_KEY,
  createDefaultCodevalancheDesktopBrowserSettings,
  normalizeCodevalancheDesktopBrowserSiteOrigin,
  normalizeCodevalancheDesktopBrowserSiteOverrides,
  normalizeCodevalancheDesktopBrowserSettings,
  resolveCodevalancheDesktopBrowserSiteConsent,
  rememberCodevalancheDesktopBrowserSiteDecision,
} from "./settings/browserSettings.ts"
export type {
  CodevalancheDesktopBrowserLinkDestination,
  CodevalancheDesktopBrowserAnnotationScreenshotMode,
  CodevalancheDesktopBrowserConsentMode,
  CodevalancheDesktopBrowserSiteOverride,
  CodevalancheDesktopBrowserSettings,
} from "./settings/browserSettings.ts"

import {
  createDefaultCodevalancheNotificationSettings,
  normalizeCodevalancheNotificationSettings,
  createDefaultCodevalancheDesktopComposerSettings,
  normalizeCodevalancheDesktopComposerSettings,
  type CodevalancheNotificationSettings,
  type CodevalancheDesktopComposerSettings,
} from "./settings/notificationAndComposerSettings.ts"
export {
  createDefaultCodevalancheNotificationSettings,
  normalizeCodevalancheNotificationSettings,
  createDefaultCodevalancheDesktopComposerSettings,
  normalizeCodevalancheDesktopComposerSettings,
} from "./settings/notificationAndComposerSettings.ts"
export type {
  CodevalancheNotificationFrequency,
  CodevalancheNotificationSettings,
  CodevalancheDesktopComposerSettings,
} from "./settings/notificationAndComposerSettings.ts"

import {
  createDefaultCodevalancheDesktopComputerUseSettings,
  createDefaultCodevalancheDesktopPowerSettings,
  normalizeCodevalancheDesktopComputerUseSettings,
  normalizeCodevalancheDesktopPowerSettings,
  type CodevalancheDesktopComputerUseSettings,
  type CodevalancheDesktopPowerSettings,
} from "./settings/powerAndComputerUseSettings.ts"
export {
  createDefaultCodevalancheDesktopComputerUseSettings,
  createDefaultCodevalancheDesktopPowerSettings,
  normalizeCodevalancheDesktopComputerUseSettings,
  normalizeCodevalancheDesktopPowerSettings,
} from "./settings/powerAndComputerUseSettings.ts"
export type {
  CodevalancheDesktopComputerUseSettings,
  CodevalancheDesktopPowerSettings,
} from "./settings/powerAndComputerUseSettings.ts"

import {
  isCodevalancheDesktopProviderActivation,
  normalizeCodevalancheDesktopProviderSettings,
  normalizeCodevalancheDesktopProviderSettingsForLoad,
  resolveCodevalancheDesktopProviderActivation,
  type CodevalancheDesktopProviderActivation,
  type CodevalancheDesktopProviderSettings,
  type CodevalancheDesktopProviderSettingsWarning,
} from "./settings/providerSettings.ts"
import { normalizeCodevalancheDesktopLocalAiRoleDefaults, type CodevalancheDesktopLocalAiRoleDefaults } from "./settings/localAiRoleSettings.ts"
import {
  SCHEMA_VERSION,
  isValidCodevalancheDesktopHiddenModelIdsInput,
  isValidCodevalancheDesktopSecretRefInput,
  normalizeCodevalancheDesktopLocalAiCodingModelIds,
  normalizeCodevalancheDesktopProviderOrder,
  validateCodevalancheDesktopSettings,
} from "./settings/settingsValidation.ts"
export {
  CODEVALANCHE_DESKTOP_ROUTING_POLICIES,
  isSupportedCodevalancheDesktopSettingsSchemaVersion,
  normalizeCodevalancheDesktopLocalAiCodingModelIds,
  normalizeCodevalancheDesktopProviderOrder,
  validateCodevalancheDesktopSettings,
} from "./settings/settingsValidation.ts"
export {
  resolveCodevalancheDesktopDefaultProvider,
  resolveCodevalancheDesktopDefaultModel,
  evaluateCodevalancheDesktopProviderReadiness,
  projectCodevalancheDesktopEffectiveProviderState,
  resolveCodevalancheDesktopEffectiveProviderState,
  listCodevalancheDesktopProviderReadiness,
} from "./settings/providerReadiness.ts"
export { normalizeCodevalancheDesktopLocalAiRoleDefaults } from "./settings/localAiRoleSettings.ts"
export type { CodevalancheDesktopLocalAiRole, CodevalancheDesktopLocalAiRoleDefaults } from "./settings/localAiRoleSettings.ts"
export {
  normalizeCodevalancheDesktopLocalModelId,
  normalizeCodevalancheDesktopProviderSettings,
  resolveCodevalancheDesktopProviderActivation,
} from "./settings/providerSettings.ts"
export type {
  CodevalancheDesktopSecretRef,
  CodevalancheDesktopProviderActivation,
  CodevalancheDesktopProviderSettings,
} from "./settings/providerSettings.ts"

import {
  createDefaultCodevalancheDesktopProfileSettings,
  normalizeCodevalancheDesktopProfileSettings,
  type CodevalancheDesktopProfileSettings,
} from "./settings/profileSettings.ts"
export {
  CODEVALANCHE_DESKTOP_GUEST_ADOPTION_POLICIES,
  codevalancheDesktopAccountProfileScope,
  createDefaultCodevalancheDesktopProfileSettings,
  findCodevalancheDesktopAccountProfile,
  normalizeCodevalancheDesktopGuestAdoptionPolicy,
  normalizeCodevalancheDesktopProfileSettings,
  resolveCodevalancheDesktopAccountProfile,
  updateCodevalancheDesktopAccountProfile,
} from "./settings/profileSettings.ts"
export type {
  CodevalancheDesktopAccountProfileSettings,
  CodevalancheDesktopGuestAdoptionPolicy,
  CodevalancheDesktopProfileSettings,
} from "./settings/profileSettings.ts"
export type {
  CodevalancheDesktopSettingsChangeKind,
  CodevalancheDesktopSettingsChangeSummary,
} from "./settings/codevalancheDesktopSettingsChanges.ts"
export { summarizeCodevalancheDesktopSettingsChanges } from "./settings/codevalancheDesktopSettingsChanges.ts"
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * Project-picker memory.
 *
 * Deliberately NOT a setting the user configures. The approved decision was to
 * drop "Add project starts in" and instead REMEMBER where the last successful
 * Add Project happened, so this field is written by the product and read back
 * as a starting point that falls back to the home directory whenever the
 * remembered folder is gone, unreadable, or outside the roots the picker may
 * browse.
 */
export type CodevalancheDesktopProjectsSettings = {
  /** Absolute directory, or "" when nothing has been successfully added yet. */
  readonly lastAddProjectDirectory: string
}

/** Top-level Codevalanche Desktop settings object. */
/** Auto Model Routing ranking policy. Absent = balanced (or env override). */
export type CodevalancheDesktopRoutingPolicy = "balanced" | "best_quality" | "local_first"
export type CodevalancheDesktopSettings = {
  /** Semantic version of the settings schema. */
  readonly schemaVersion: string
  /** Auto Model Routing ranking policy; missing on legacy files (balanced). */
  readonly routingPolicy?: CodevalancheDesktopRoutingPolicy
  /** User-controlled priority for provider families shown in Settings. */
  readonly providerOrder?: readonly string[]
  /** Explicitly selected default provider, or null to use auto-resolution. */
  readonly defaultProviderId: string | null
  /** Explicitly selected default model, or null to use auto-resolution. */
  readonly defaultModelId: string | null
  /** Descriptive canonical selection; never an execution or verification grant. */
  readonly defaultModelPreference?: CodevalancheModelPreference | null
  /** Per-role Codevalanche Local model defaults used by the Desktop agent router. */
  readonly localAiRoleDefaults?: CodevalancheDesktopLocalAiRoleDefaults
  /** Exact local model ids the user explicitly enabled for coding runs. */
  readonly localAiCodingModelIds?: readonly string[]
  /** Simplified notification preferences. Missing on legacy files; defaults apply. */
  readonly notifications?: CodevalancheNotificationSettings
  /** User profile preferences. Missing on legacy files; defaults apply. */
  readonly profile?: CodevalancheDesktopProfileSettings
  /** Composer behavior preferences. Missing on legacy files; defaults apply. */
  readonly composer?: CodevalancheDesktopComposerSettings
  /** Terminal location and integrated shell. Missing on legacy files; defaults apply. */
  readonly terminal?: CodevalancheDesktopTerminalSettings
  /** Diff / Source Control preferences. Missing on legacy files; defaults apply. */
  readonly diff?: CodevalancheDesktopDiffSettings
  /** Git preferences (branch prefix, PR defaults, watch-and-fix). Missing on legacy files; defaults apply. */
  readonly git?: CodevalancheDesktopGitSettings
  /** Product-written project-picker memory. Missing on legacy files; defaults apply. */
  readonly projects?: CodevalancheDesktopProjectsSettings
  /**
   * Interface language and clock. Missing on legacy files, which normalizes to
   * "follow this machine" — the same answer a first launch gets, and the only
   * one that is not a guess about the person reading the screen.
   *
   * This is the ONLY writable authority for either preference. The appearance
   * store still carries a `timestampFormat` field, but it is now a one-way
   * projection target for surfaces that have not migrated, never a second place
   * the user can set the clock.
   */
  readonly localization?: CodevalancheDesktopLocalizationSettings
  /** Performance & Power preferences. Missing on legacy files; defaults apply. */
  readonly power?: CodevalancheDesktopPowerSettings
  /**
   * W6-TRAY: the global Quick Ask shortcut. Missing on legacy files, which
   * normalizes to on with Ctrl+Alt+Space; the desktop shell reads this block.
   */
  readonly quickAsk?: CodevalancheDesktopQuickAskSettings
  /** Computer Use enablement preferences. Application grants live in native authority state. */
  readonly computerUse?: CodevalancheDesktopComputerUseSettings
  /**
   * Built-in browser preferences. Missing on legacy files, which normalizes to
   * the shipped defaults: links open in the app, the agent may use the built-in
   * browser and asks once per new site, and no page it drives may save a file.
   */
  readonly browser?: CodevalancheDesktopBrowserSettings
  /**
   * The companion that stands on the composer: which creature, whether it makes
   * a sound, an imported sprite sheet, and the play record. Missing on legacy
   * files; defaults apply (on, Crownling, silent, no imported sheet).
   */
  readonly companion?: CodevalancheDesktopCompanionSettings
  /**
   * App Archive preferences. Missing on legacy files, which normalizes to
   * auto-archive OFF with a seven-day threshold — the same state a fresh
   * install is in, and the only one that does not act on somebody's
   * conversations because their settings file predates the feature.
   */
  readonly archive?: CodevalancheDesktopArchiveSettings
  /**
   * Automations preferences. Today exactly one: whether automation run threads
   * are listed in Tasks. Missing on legacy files, which normalizes to ON,
   * because that is what those installs already do.
   */
  readonly automations?: CodevalancheDesktopAutomationsSettings
  /**
   * Application-update download consent. Missing or malformed legacy input is
   * OFF; installation and restart are never represented by this preference.
   */
  readonly updates?: CodevalancheDesktopUpdateSettings
  /**
   * Guided-setup state: where the walk stopped, the permission level chosen,
   * and when the privacy step was acknowledged. Missing on legacy files, which
   * normalizes to "nobody has walked it" - deliberately NOT to "new user", a
   * distinction `codevalancheOnboardingLaunch.ts` owns.
   */
  readonly onboarding?: CodevalancheOnboardingSettings
  /**
   * Settings > Voice: where speech becomes text, the spoken language and how
   * voice mode reads replies aloud. ABSENT until the user (or the one-time move
   * out of a legacy window's storage) writes it, which is how that move knows
   * it has not run yet; absent normalizes to the shipped defaults everywhere.
   */
  readonly voice?: CodevalancheDesktopVoiceSettings
  /** Per-provider configurations, keyed by providerId. */
  readonly providers: ReadonlyArray<CodevalancheDesktopProviderSettings>
  /** Ordered UI shortcuts, independent from defaults and execution authority. */
  readonly modelFavorites?: CodevalancheModelFavoritesPreference
}
export type CodevalancheDesktopProviderReadyState =
  | "ready"
  | "disabled"
  | "missing_secret"
  | "not_signed_in"
  | "unavailable"
  | "mode_excluded"
  | "unknown_provider"
/**
 * What the provider observation reports. A row this app writes itself can leave the evidence out.
 * `accountRef` is the producer-verified account name, never a token or credential scope.
 * `capabilities` is the narrow runtime authority; absence is unknown and grants nothing.
 */
export type CodevalancheDesktopRuntimeProviderStatus =
  Pick<RuntimeProviderReport, "providerId" | "status" | "message" | "accountRef"> & Partial<Pick<RuntimeProviderReport, "capabilities">> & {
  readonly authMode?: RuntimeProviderReport["authMode"] & ("chatgpt" | "api_key" | "unknown" | null)
  /**
   * The exhaustive typed connection union, emitted alongside the legacy
   * vocabulary. Consumers must read it through
   * deriveCodevalancheProviderConnectionStatusFromRuntimeStatus, which lets an
   * attached union deny beyond `status` but never grant beyond it.
   */
  readonly connection?: RuntimeProviderReport["connection"] & CodevalancheProviderConnectionStatus
}
export type CodevalancheDesktopProviderReadiness = {
  readonly providerId: string
  readonly label: string
  readonly status: CodevalancheDesktopProviderReadyState
  readonly isLocal: boolean
  readonly requiresSecret: boolean
  readonly message: string
  readonly authMode?: "chatgpt" | "api_key" | "unknown" | null
  /** Typed connection union emitted alongside the readiness enum. */
  readonly connection?: CodevalancheProviderConnectionStatus
  /**
   * W7-MODELS: this provider's concrete models as the server's picker lists
   * them, sent only while a signed model catalog is installed (the browser has
   * none). The Settings row renders its "show in model selector" boxes from it,
   * so a model only the catalog names can be hidden too.
   */
  readonly modelOptions?: readonly { readonly id: string; readonly label: string }[]
}

// ---------------------------------------------------------------------------
// Projects memory defaults & normalization
// ---------------------------------------------------------------------------
export function createDefaultCodevalancheDesktopProjectsSettings(): CodevalancheDesktopProjectsSettings {
  return { lastAddProjectDirectory: "" }
}

/** Absolute paths only, bounded. Anything else normalizes to "no memory yet". */
function normalizeCodevalancheDesktopProjectsSettings(
  input: unknown,
): CodevalancheDesktopProjectsSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return createDefaultCodevalancheDesktopProjectsSettings()
  }
  const raw = input as Record<string, unknown>
  const value = typeof raw.lastAddProjectDirectory === "string" ? raw.lastAddProjectDirectory.trim() : ""
  const absolute = /^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\") || value.startsWith("/")
  // n10 NATIV / B2-limita: an old `maxActiveAgents` is dropped (no PC-wide limit);
  // B1-curat: an old `pauseAllAgents` too ("Pause all" is deleted). Such a file still reads.
  return {
    lastAddProjectDirectory: absolute && value.length <= 4_096 ? value : "",
  }
}

// ---------------------------------------------------------------------------
// createDefaultCodevalancheDesktopSettings
// ---------------------------------------------------------------------------
/**
 * Returns a default settings object with all local providers enabled and no
 * raw API keys. Remote providers are included but disabled by default.
 */
export function createDefaultCodevalancheDesktopSettings(): CodevalancheDesktopSettings {
  return {
    schemaVersion: SCHEMA_VERSION,
    providerOrder: [],
    defaultProviderId: null,
    defaultModelId: null,
    localAiRoleDefaults: CODEVALANCHE_DESKTOP_DEFAULT_LOCAL_AI_ROLE_DEFAULTS,
    localAiCodingModelIds: [],
    modelFavorites: createDefaultCodevalancheModelFavorites(),
    notifications: createDefaultCodevalancheNotificationSettings(),
    profile: createDefaultCodevalancheDesktopProfileSettings(),
    composer: createDefaultCodevalancheDesktopComposerSettings(),
    terminal: createDefaultCodevalancheDesktopTerminalSettings(),
    diff: createDefaultCodevalancheDesktopDiffSettings(),
    git: createDefaultCodevalancheDesktopGitSettings(),
    projects: createDefaultCodevalancheDesktopProjectsSettings(),
    localization: createDefaultCodevalancheDesktopLocalizationSettings(),
    power: createDefaultCodevalancheDesktopPowerSettings(),
    quickAsk: createDefaultCodevalancheDesktopQuickAskSettings(),
    computerUse: createDefaultCodevalancheDesktopComputerUseSettings(),
    browser: createDefaultCodevalancheDesktopBrowserSettings(),
    companion: createDefaultCodevalancheDesktopCompanionSettings(),
    archive: createDefaultCodevalancheDesktopArchiveSettings(),
    automations: createDefaultCodevalancheDesktopAutomationsSettings(),
    updates: createDefaultCodevalancheDesktopUpdateSettings(),
    onboarding: createDefaultCodevalancheOnboardingSettings(),
    providers: [
      { providerId: "acp", enabled: false },
      { providerId: "pi", enabled: false },
      { providerId: "opencode", enabled: false },
      { providerId: "muse", enabled: false },
      // Local providers – enabled by default, no secret ref needed.
      {
        providerId: "creator-local",
        enabled: true,
      },
      {
        providerId: "lmstudio",
        enabled: true,
      },
      {
        providerId: "openai-compatible-local",
        enabled: true,
      },
      // Remote providers – disabled by default, secret ref required to enable.
      { providerId: "openai-compatible-cloud", enabled: false },
      {
        providerId: "openai",
        enabled: false,
      },
      {
        providerId: "codex",
        activation: "auto",
        enabled: false,
      },
      {
        providerId: "anthropic",
        enabled: false,
      },
      {
        providerId: "anthropic-cli",
        activation: "auto",
        enabled: false,
      },
      {
        providerId: "gemini",
        enabled: false,
      },
      {
        providerId: "deepseek",
        enabled: false,
      },
      {
        providerId: "grok",
        enabled: false,
      },
      {
        providerId: "zai",
        enabled: false,
      },
      {
        providerId: "moonshot",
        enabled: false,
      },
      {
        providerId: "meta",
        enabled: false,
      },
      {
        providerId: "openrouter",
        enabled: false,
      },
      {
        providerId: "zai-plan",
        activation: "auto",
        // Subscription availability is still proven by the live ZCode probe.
        // Keep the driver eligible so a newly installed/authenticated ZCode
        // account is usable even when an older settings file predates it.
        enabled: true,
      },
    ],
  }
}
// ---------------------------------------------------------------------------
// redactCodevalancheDesktopSettings
// ---------------------------------------------------------------------------
/**
 * Returns a deep copy of the settings where any field that could leak a raw
 * secret is removed or replaced with a safe sentinel.
 *
 * The `secretRef` is preserved (it contains only logical names, not values).
 * Any stray `apiKey`, `secret`, or `token` fields on provider objects are
 * stripped entirely.
 */
export function redactCodevalancheDesktopSettings(settings: CodevalancheDesktopSettings): CodevalancheDesktopSettings {
  const settingsWithoutRetiredLocalAiMode = redactCodevalancheSettingsExtensionSecrets(settings) as CodevalancheDesktopSettings & Record<string, unknown>
  delete settingsWithoutRetiredLocalAiMode.localAiMode
  // Universal workspace permission preferences are retired. Drop legacy
  // persisted input at the settings authority instead of reflecting it back
  // through GET/backup payloads.
  delete settingsWithoutRetiredLocalAiMode.permissions
  // Manual network configuration is deliberately NOT a Codevalanche setting.
  //
  // Codevalanche uses the platform's own networking: Chromium resolves the
  // Windows system proxy (including WPAD and per-connection settings) and
  // validates TLS against the Windows trust store, which is what makes a
  // corporate root certificate work without anybody pasting a PEM into a text
  // box. A hand-typed proxy or a user-supplied CA is a security decision with no
  // evidence behind it and a support burden with no end, so the keys are dropped
  // at the authority rather than merely left unrendered. THE SEAM IS THIS
  // FUNCTION: a future, evidence-backed enterprise requirement re-admits them
  // here, in one place, with the verification it requires.
  delete settingsWithoutRetiredLocalAiMode.proxy
  delete settingsWithoutRetiredLocalAiMode.noProxy
  delete settingsWithoutRetiredLocalAiMode.customCertificates
  const redacted = {
    ...settingsWithoutRetiredLocalAiMode,
    modelFavorites: normalizeCodevalancheModelFavorites(settings.modelFavorites),
    ...(settings.defaultModelPreference !== undefined ? { defaultModelPreference: CodevalancheModelPreferenceSchema.nullable().parse(settings.defaultModelPreference) } : {}),
    providerOrder: normalizeCodevalancheDesktopProviderOrder(settings.providerOrder),
    localAiRoleDefaults: normalizeCodevalancheDesktopLocalAiRoleDefaults(settings.localAiRoleDefaults),
    localAiCodingModelIds: normalizeCodevalancheDesktopLocalAiCodingModelIds(settings.localAiCodingModelIds),
    notifications: normalizeCodevalancheNotificationSettings(settings.notifications),
    profile: normalizeCodevalancheDesktopProfileSettings(settings.profile),
    composer: normalizeCodevalancheDesktopComposerSettings(settings.composer),
    terminal: normalizeCodevalancheDesktopTerminalSettings(settings.terminal),
    diff: normalizeCodevalancheDesktopDiffSettings(settings.diff),
    git: normalizeCodevalancheDesktopGitSettings(settings.git),
    projects: normalizeCodevalancheDesktopProjectsSettings(settings.projects),
    localization: normalizeCodevalancheDesktopLocalizationSettings(settings.localization),
    power: normalizeCodevalancheDesktopPowerSettings(settings.power),
    quickAsk: normalizeCodevalancheDesktopQuickAskSettings(settings.quickAsk),
    computerUse: normalizeCodevalancheDesktopComputerUseSettings(settings.computerUse),
    browser: normalizeCodevalancheDesktopBrowserSettings(settings.browser),
    companion: normalizeCodevalancheDesktopCompanionSettings(settings.companion),
    archive: normalizeCodevalancheDesktopArchiveSettings(settings.archive),
    automations: normalizeCodevalancheDesktopAutomationsSettings(settings.automations),
    updates: normalizeCodevalancheDesktopUpdateSettings(settings.updates),
    onboarding: normalizeCodevalancheOnboardingSettings(settings.onboarding),
    // Normalized when present, left ABSENT when absent: absence is what tells
    // the one-time move out of a legacy window's storage that it has not run.
    ...(settings.voice !== undefined ? { voice: normalizeCodevalancheDesktopVoiceSettings(settings.voice) } : {}),
    providers: settings.providers.map((p) => {
      // Start from a safe subset – only copy known typed fields.
      const safe: CodevalancheDesktopProviderSettings = {
        providerId: p.providerId,
        ...(p.activation !== undefined
          ? { activation: resolveCodevalancheDesktopProviderActivation(p) }
          : {}),
        enabled: p.enabled,
        ...(p.secretRef !== undefined ? { secretRef: { ...p.secretRef } } : {}),
        ...(p.baseUrlOverride !== undefined ? { baseUrlOverride: p.baseUrlOverride } : {}),
        ...(p.pinnedModelId !== undefined ? { pinnedModelId: p.pinnedModelId } : {}),
        ...(p.pinnedModelPreference !== undefined ? { pinnedModelPreference: CodevalancheModelPreferenceSchema.nullable().parse(p.pinnedModelPreference) } : {}),
        ...(p.connectionModelSettings !== undefined ? { connectionModelSettings: normalizeCodevalancheConnectionModelSettings(p.connectionModelSettings, p.providerId) } : {}),
        ...(p.hiddenModelIds !== undefined ? { hiddenModelIds: [...p.hiddenModelIds] } : {}),
      }
      copyCodevalancheDesktopProviderIdentityProvenance(p, safe)
      return safe
    }),
  }
  // Preserve live change publications across the safe API projection.
  publishCodevalancheDesktopProviderRemovals(
    redacted,
    listPublishedCodevalancheDesktopProviderRemovals(settings),
  )
  return redacted
}

/**
 * Canonicalizes persisted provider identities before validation or provider-keyed
 * operations. Unknown rows keep only the safe typed settings fields and are
 * always inert in this Codevalanche version.
 */
export function upcastCodevalancheDesktopSettings(
  settings: CodevalancheDesktopSettings,
  onWarning?: (warning: CodevalancheDesktopProviderSettingsWarning) => void,
): CodevalancheDesktopSettings {
  const raw = settings as CodevalancheDesktopSettings & Record<string, unknown>
  const settingsWithoutRetiredLocalAiMode = { ...raw }
  delete settingsWithoutRetiredLocalAiMode.localAiMode
  const rawProviders = Array.isArray(raw.providers) ? raw.providers : null
  const explicitCanonicalIds = new Set<string>()

  for (const provider of rawProviders ?? []) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue
    const providerId = typeof provider.providerId === "string" ? provider.providerId.trim() : ""
    if (
      isCodevalancheProviderDriverId(providerId)
      && resolveCodevalancheDesktopProviderIdentityProvenance(provider) === "canonical"
    ) {
      explicitCanonicalIds.add(providerId)
    }
  }

  const providers = rawProviders?.flatMap((provider) => {
    const input = provider && typeof provider === "object" && !Array.isArray(provider)
      ? provider as unknown as Record<string, unknown>
      : {}
    const persistedProviderId = typeof input.providerId === "string" ? input.providerId.trim() : ""
    const canonicalProviderId = resolveCodevalanchePersistedProviderDriverId(persistedProviderId)
    if (
      canonicalProviderId
      && resolveCodevalancheDesktopProviderIdentityProvenance(input) === "alias"
      && explicitCanonicalIds.has(canonicalProviderId)
    ) {
      return []
    }
    return [normalizeCodevalancheDesktopProviderSettingsForUpcast(input, onWarning)]
  })

  const defaultProviderId = typeof raw.defaultProviderId === "string"
    ? resolveCodevalanchePersistedProviderDriverId(raw.defaultProviderId) ?? raw.defaultProviderId.trim()
    : raw.defaultProviderId
  const defaultModelId = typeof raw.defaultModelId === "string"
    ? isCodevalancheHarnessDefaultModelId(raw.defaultModelId) ? raw.defaultModelId : raw.defaultModelId.trim()
    : raw.defaultModelId

  return {
    ...settingsWithoutRetiredLocalAiMode,
    modelFavorites: normalizeCodevalancheModelFavorites(raw.modelFavorites),
    providerOrder: normalizeCodevalancheDesktopProviderOrder(raw.providerOrder),
    defaultProviderId: defaultProviderId as string | null,
    defaultModelId: defaultModelId as string | null,
    ...(raw.defaultModelPreference !== undefined ? { defaultModelPreference: CodevalancheModelPreferenceSchema.nullable().parse(raw.defaultModelPreference) } : {}),
    localAiRoleDefaults: normalizeCodevalancheDesktopLocalAiRoleDefaults(raw.localAiRoleDefaults),
    localAiCodingModelIds: normalizeCodevalancheDesktopLocalAiCodingModelIds(raw.localAiCodingModelIds),
    updates: normalizeCodevalancheDesktopUpdateSettings(raw.updates),
    providers: (providers ?? raw.providers) as CodevalancheDesktopSettings["providers"],
  }
}

function normalizeCodevalancheDesktopProviderSettingsForUpcast(
  input: Record<string, unknown>,
  onWarning?: (warning: CodevalancheDesktopProviderSettingsWarning) => void,
): CodevalancheDesktopProviderSettings {
  const provenance = resolveCodevalancheDesktopProviderIdentityProvenance(input)
  const normalized: Record<string, unknown> = { ...normalizeCodevalancheDesktopProviderSettingsForLoad(input, onWarning) }
  if (
    "activation" in input
    && input.activation !== undefined
    && !isCodevalancheDesktopProviderActivation(input.activation)
  ) {
    normalized.activation = input.activation
  }
  if ("enabled" in input && typeof input.enabled !== "boolean") normalized.enabled = input.enabled
  if (
    "secretRef" in input
    && input.secretRef !== undefined
    && !isValidCodevalancheDesktopSecretRefInput(input.secretRef)
  ) {
    normalized.secretRef = input.secretRef
  }
  if ("baseUrlOverride" in input && input.baseUrlOverride !== undefined && typeof input.baseUrlOverride !== "string") {
    normalized.baseUrlOverride = input.baseUrlOverride
  }
  if (
    "pinnedModelId" in input
    && input.pinnedModelId !== undefined
    && (
      typeof input.pinnedModelId !== "string"
      || input.pinnedModelId.trim().length === 0
    )
  ) {
    normalized.pinnedModelId = input.pinnedModelId
  }
  if (
    "hiddenModelIds" in input
    && input.hiddenModelIds !== undefined
    && !isValidCodevalancheDesktopHiddenModelIdsInput(input.hiddenModelIds)
  ) {
    normalized.hiddenModelIds = input.hiddenModelIds
  }
  const provider = normalized as CodevalancheDesktopProviderSettings
  CODEVALANCHE_DESKTOP_PROVIDER_IDENTITY_PROVENANCE.set(provider, provenance)
  return provider
}

export type CodevalancheDesktopEffectiveProviderState = {
  readonly providerId: string
  readonly activation: CodevalancheDesktopProviderActivation
  readonly configured: boolean
  readonly effectiveEnabled: boolean
  readonly secretConfigured: boolean
  readonly readiness: CodevalancheDesktopProviderReadiness
}

/**
 * Backfills any provider from the default settings that is missing from a
 * persisted settings object. Older settings files were saved before providers
 * like `zai` existed in the default list, so their `providers` array never
 * contained them — which left the matching provider family card (e.g. Z.ai)
 * with no connectable API-key row, even though the code shipped one.
 *
 * Existing provider entries are preserved untouched (enabled state, secretRef,
 * overrides). Only entries that are entirely absent are appended. This is a
 * safe, idempotent, forward-only migration: a re-save writes the full set.
 */
export function migrateCodevalancheDesktopSettings(
  settings: CodevalancheDesktopSettings,
  onWarning?: (warning: CodevalancheDesktopProviderSettingsWarning) => void,
): CodevalancheDesktopSettings {
  const upcast = upcastCodevalancheDesktopSettings(settings, onWarning)
  if (!Array.isArray(upcast.providers)) return upcast
  const defaults = createDefaultCodevalancheDesktopSettings()
  const existingIds = new Set(upcast.providers.map((provider) => provider.providerId))
  const missing = defaults.providers.filter(
    (provider) => !existingIds.has(provider.providerId),
  )
  if (missing.length === 0) return upcast
  return {
    ...upcast,
    providers: [...upcast.providers, ...missing],
  }
}

export function buildCodevalancheDesktopSettingsWithLocalAiCodingModel(
  settings: CodevalancheDesktopSettings,
  modelId: string,
  enabled: boolean,
): CodevalancheDesktopSettings {
  const normalizedModelIds = normalizeCodevalancheDesktopLocalAiCodingModelIds([
    ...(settings.localAiCodingModelIds ?? []),
    modelId,
  ])
  const exactModelId = normalizeCodevalancheDesktopLocalAiCodingModelIds([modelId])[0]
  if (!exactModelId) return settings
  return {
    ...settings,
    localAiCodingModelIds: enabled
      ? normalizedModelIds
      : normalizedModelIds.filter((candidate) => candidate !== exactModelId),
  }
}
export type CodevalancheDesktopSettingsValidationResult =
  | { valid: true }
  | { valid: false; errors: string[] }
// ---------------------------------------------------------------------------
// Backup & Restore
// ---------------------------------------------------------------------------
export function exportCodevalancheDesktopSettingsForBackup(settings: CodevalancheDesktopSettings): string {
  const safeSettings = redactCodevalancheDesktopSettings(settings)
  return JSON.stringify(safeSettings, null, 2)
}
export function parseCodevalancheDesktopSettingsBackup(
  jsonText: string,
): { ok: boolean; settings: CodevalancheDesktopSettings | null; error: string | null; warnings?: readonly CodevalancheDesktopProviderSettingsWarning[] } {
  let parsed: unknown
  try {
    parsed = parseCodevalancheJsonText(jsonText)
  } catch {
    return { ok: false, settings: null, error: "Failed to parse JSON" }
  }
  return decodeCodevalancheDesktopSettingsBackup(parsed)
}

export function decodeCodevalancheDesktopSettingsBackup(parsed: unknown): ReturnType<typeof parseCodevalancheDesktopSettingsBackup> {
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, settings: null, error: "Parsed JSON is not an object" }
  }
  const warnings: CodevalancheDesktopProviderSettingsWarning[] = []
  const candidate = migrateCodevalancheDesktopSettings(parsed as CodevalancheDesktopSettings, warning => warnings.push(warning))
  // Keep omission through parsing so an old backup cannot clear a newer field.
  if (!Object.prototype.hasOwnProperty.call(parsed, "modelFavorites")) delete (candidate as { modelFavorites?: CodevalancheModelFavoritesPreference }).modelFavorites
  const validation = validateCodevalancheDesktopSettings(candidate)
  if (!validation.valid) {
    return { ok: false, settings: null, error: validation.errors.join(", ") }
  }
  return { ok: true, settings: candidate, error: null, ...(warnings.length ? { warnings } : {}) }
}
export function mergeCodevalancheDesktopSettingsBackup(
  currentSettings: CodevalancheDesktopSettings,
  importedSettings: CodevalancheDesktopSettings,
): CodevalancheDesktopSettings {
  const importedHasLocalAiCodingModelIds = Object.prototype.hasOwnProperty.call(
    importedSettings,
    "localAiCodingModelIds",
  )
  const importedHasProviderOrder = Object.prototype.hasOwnProperty.call(importedSettings, "providerOrder")
  const importedHasModelFavorites = Object.prototype.hasOwnProperty.call(importedSettings, "modelFavorites")
  const importedHasUpdates = Object.prototype.hasOwnProperty.call(importedSettings, "updates")
  const currentUpcast = upcastCodevalancheDesktopSettings(currentSettings)
  const importedUpcast = upcastCodevalancheDesktopSettings(importedSettings)
  // Missing rows are intentionally retained below for catalog/secret safety,
  // but their omission still represents a provider-configuration removal to
  // the immediate settings-change consumer.
  const importedProviderIds = new Set(importedUpcast.providers.map((provider) => provider.providerId))
  const removedProviderIds = currentUpcast.providers
    .map((provider) => provider.providerId)
    .filter((providerId) => !importedProviderIds.has(providerId))
  const providerMap = new Map<string, CodevalancheDesktopProviderSettings>()
  // Add all current providers first
  for (const p of currentUpcast.providers) {
    providerMap.set(p.providerId, p)
  }
  // Merge in imported providers
  for (const importedP of importedUpcast.providers) {
    const currentP = providerMap.get(importedP.providerId)
    const currentProvenance = currentP
      ? resolveCodevalancheDesktopProviderIdentityProvenance(currentP as CodevalancheDesktopProviderSettings & Record<string, unknown>)
      : null
    const importedProvenance = resolveCodevalancheDesktopProviderIdentityProvenance(
      importedP as CodevalancheDesktopProviderSettings & Record<string, unknown>,
    )
    if (
      currentP
      && currentProvenance === "canonical"
      && importedProvenance === "alias"
    ) {
      continue
    }
    if (
      currentP
      && currentProvenance === "alias"
      && importedProvenance === "canonical"
    ) {
      providerMap.set(importedP.providerId, importedP)
      continue
    }
    // If we have a current provider, keep its secretRef if the imported one doesn't provide a new one
    const mergedSecretRef = importedP.secretRef !== undefined
      ? importedP.secretRef
      : currentP?.secretRef
    const mergedProvider = normalizeCodevalancheDesktopProviderSettings({
      ...(currentP || {}),
      ...importedP,
      ...(mergedSecretRef !== undefined ? { secretRef: mergedSecretRef } : {}),
      ...mergeCodevalancheDesktopPinnedModelPreference(currentP, importedP),
    })
    providerMap.set(mergedProvider.providerId, mergedProvider)
  }
  const merged = migrateCodevalancheDesktopSettings({
    ...currentUpcast,
    modelFavorites: normalizeCodevalancheModelFavorites(importedHasModelFavorites ? importedUpcast.modelFavorites : currentUpcast.modelFavorites),
    ...(importedUpcast.routingPolicy !== undefined ? { routingPolicy: importedUpcast.routingPolicy } : {}),
    providerOrder: normalizeCodevalancheDesktopProviderOrder(
      importedHasProviderOrder ? importedUpcast.providerOrder : currentUpcast.providerOrder,
    ),
    defaultProviderId: importedUpcast.defaultProviderId,
    ...mergeCodevalancheDesktopDefaultModelPreference(currentUpcast, importedUpcast),
    localAiRoleDefaults: normalizeCodevalancheDesktopLocalAiRoleDefaults(importedUpcast.localAiRoleDefaults),
    localAiCodingModelIds: normalizeCodevalancheDesktopLocalAiCodingModelIds(
      importedHasLocalAiCodingModelIds
        ? importedUpcast.localAiCodingModelIds
        : currentUpcast.localAiCodingModelIds,
    ),
    notifications: normalizeCodevalancheNotificationSettings(
      importedUpcast.notifications ?? currentUpcast.notifications,
    ),
    profile: normalizeCodevalancheDesktopProfileSettings(
      importedUpcast.profile ?? currentUpcast.profile,
    ),
    // `imported ?? current`, for the reason spelled out at `onboarding` below:
    // this function REBUILDS the object, so an older client that does not know
    // `composer` must not be able to erase a preference it never sent.
    composer: normalizeCodevalancheDesktopComposerSettings(
      importedUpcast.composer ?? currentUpcast.composer,
    ),
    // Same `imported ?? current` rule, same reason. `projects` matters most
    // here: it is written by the product, not by the Settings UI, so an ordinary
    // settings save from a client that does not carry it must not erase the
    // remembered Add Project folder.
    terminal: normalizeCodevalancheDesktopTerminalSettings(
      importedUpcast.terminal ?? currentUpcast.terminal,
    ),
    diff: normalizeCodevalancheDesktopDiffSettings(
      importedUpcast.diff ?? currentUpcast.diff,
    ),
    // `imported ?? current` again: a Settings client that predates the Git
    // card sends no `git` key, and rebuilding the object without this line
    // would silently reset the branch prefix and every watcher instruction.
    git: normalizeCodevalancheDesktopGitSettings(
      importedUpcast.git ?? currentUpcast.git,
    ),
    projects: normalizeCodevalancheDesktopProjectsSettings(
      importedUpcast.projects ?? currentUpcast.projects,
    ),
    // `imported ?? current`, for the same reason as `composer` and `onboarding`
    // above. A renderer that predates the Language and time section sends no
    // `localization` key, and this function REBUILDS the object — so without
    // this line, saving any unrelated preference from an older window would
    // silently reset the user's interface language to "follow this machine".
    localization: normalizeCodevalancheDesktopLocalizationSettings(
      importedUpcast.localization ?? currentUpcast.localization,
    ),
    // Same `imported ?? current` rule, and it matters more here than anywhere:
    // an older client that never heard of Performance & Power must not silently
    // turn the user's keep-awake choice back off by omitting the block.
    power: normalizeCodevalancheDesktopPowerSettings(
      importedUpcast.power ?? currentUpcast.power,
    ),
    // `imported ?? current`: a renderer that predates Quick Ask sends no
    // `quickAsk` key and must not reset the person's shortcut by omitting it.
    quickAsk: normalizeCodevalancheDesktopQuickAskSettings(
      importedUpcast.quickAsk ?? currentUpcast.quickAsk,
    ),
    computerUse: normalizeCodevalancheDesktopComputerUseSettings(
      importedUpcast.computerUse ?? currentUpcast.computerUse,
    ),
    // Same `imported ?? current` rule: a renderer that predates the Browser
    // section sends no `browser` key and must not reset the user's remembered
    // site answers by omitting the block.
    browser: normalizeCodevalancheDesktopBrowserSettings(
      importedUpcast.browser ?? currentUpcast.browser,
    ),
    companion: normalizeCodevalancheDesktopCompanionSettings(
      importedUpcast.companion ?? currentUpcast.companion,
    ),
    // Same `imported ?? current` rule. It matters in BOTH directions here: an
    // older client omitting `archive` must not silently turn a user's sweep off
    // (their threshold would come back as 7 the next time they looked), and it
    // must not turn one on either — which `normalize` guarantees, since a
    // missing block reads as off.
    archive: normalizeCodevalancheDesktopArchiveSettings(
      importedUpcast.archive ?? currentUpcast.archive,
    ),
    automations: normalizeCodevalancheDesktopAutomationsSettings(
      importedUpcast.automations ?? currentUpcast.automations,
    ),
    // An older client cannot erase consent it never loaded. Explicit false is
    // still authoritative, so the block (not a truthy member) chooses the side.
    updates: normalizeCodevalancheDesktopUpdateSettings(
      importedHasUpdates ? importedUpcast.updates : currentUpcast.updates,
    ),
    // Named explicitly, like every field above it, because this function
    // REBUILDS the settings object rather than spreading it: a field nobody
    // names here is dropped, the PUT still answers `ok: true`, and the value
    // silently never lands. `imported ?? current` means an older client that
    // does not know the field cannot erase a record it never sent.
    onboarding: normalizeCodevalancheOnboardingSettings(
      importedUpcast.onboarding ?? currentUpcast.onboarding,
    ),
    // `imported ?? current`, and absent stays absent: an older window that
    // never heard of Settings > Voice must not erase the user's route, and a
    // save of some other section must not write voice defaults over a legacy
    // window's choices before they have been moved in.
    ...((importedUpcast.voice ?? currentUpcast.voice) !== undefined
      ? { voice: normalizeCodevalancheDesktopVoiceSettings(importedUpcast.voice ?? currentUpcast.voice) }
      : {}),
    providers: Array.from(providerMap.values()),
  })
  publishCodevalancheDesktopProviderRemovals(merged, removedProviderIds)
  return merged
}
