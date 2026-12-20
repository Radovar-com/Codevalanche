/**
 * Where the onboarding record lives, and why it lives there.
 *
 * IT IS A FIELD ON `CodevalancheDesktopSettings`, not a file of its own and not
 * `localStorage`. Three consequences follow from that, and all three are the
 * reason:
 *
 *   1. It travels with Settings backup and restore, so exporting a machine's
 *      configuration carries "this person has been onboarded" with it.
 *   2. Safe Reset clears it along with everything else, so a reset install
 *      genuinely IS a first run rather than a first run that has been told it
 *      is not one.
 *   3. It inherits the settings authority. On a machine whose settings file is
 *      unreadable, the onboarding record is unreadable too — which is exactly
 *      right, because a walk whose every write would fail should not open.
 *
 * `localStorage` would have failed all three, and its per-origin scoping means
 * the record would be silently invisible to the Electron main process.
 *
 * WHAT IS STORED, AND WHAT DELIBERATELY IS NOT. Navigation history, when they
 * acknowledged the privacy step, and how they chose to run models. Nothing
 * about a permission level (#99, owner 11 Oct 2026: the Ask / Plan / Full
 * access choice is gone; a value an older build stored is dropped on read, and
 * the composer's picker starts from the harness's own setting, #54). Nothing
 * about whether a provider is connected, whether a model is
 * installed or whether a phone is paired: all three are re-observed live, and
 * storing a copy would create a second answer that goes stale the moment the
 * machine changes underneath it.
 */

import {
  isCodevalancheOnboardingModelPathId,
  type CodevalancheOnboardingModelPathId,
} from "./codevalancheOnboardingModelPath.ts"
import {
  createCodevalancheOnboardingProgress,
  normalizeCodevalancheOnboardingProgress,
  type CodevalancheOnboardingProgress,
} from "./codevalancheOnboardingProgress.ts"

export type CodevalancheOnboardingSettings = {
  readonly progress: CodevalancheOnboardingProgress
  /**
   * When the privacy step was acknowledged.
   *
   * A timestamp rather than a boolean because "have they been told" is a
   * question about a MOMENT: a disclosure the user read before a clause of it
   * changed is a different acknowledgement from one read after, and a boolean
   * cannot tell those apart.
   */
  readonly privacyAcknowledgedAt: string | null
  /**
   * How the user chose to run models: a Claude or ChatGPT sign-in, an API
   * key, or a local model. Null until the models slide is answered.
   *
   * ONLY THE CHOICE IS STORED, never the outcome. Whether the choice works is
   * a probe the verify slide runs every time it is shown, so a tick can never
   * be a memory of a session that has since expired.
   */
  readonly modelPathId: CodevalancheOnboardingModelPathId | null
  /** The provider the API-key path targets. Only meaningful with `modelPathId: "api_key"`. */
  readonly apiKeyProviderId: string | null
}

/**
 * The settings shape this module reads, structurally rather than by import.
 *
 * Structural on purpose: `codevalancheDesktopSettings.ts` imports THIS file for its
 * normalizer, so importing the settings type back would close a cycle. The one
 * field named here is the one field this module owns.
 */
type CodevalancheSettingsWithOnboarding = {
  readonly onboarding?: unknown
}

export function createDefaultCodevalancheOnboardingSettings(): CodevalancheOnboardingSettings {
  return {
    progress: createCodevalancheOnboardingProgress(),
    privacyAcknowledgedAt: null,
    modelPathId: null,
    apiKeyProviderId: null,
  }
}

/**
 * Total, and idempotent. Called on every settings read AND every settings
 * write, so a value that changed under normalization would drift a little
 * further on every save; the test pins `normalize(normalize(x)) === normalize(x)`.
 */
export function normalizeCodevalancheOnboardingSettings(value: unknown): CodevalancheOnboardingSettings {
  if (!isRecord(value)) return createDefaultCodevalancheOnboardingSettings()
  // #99: an older build's `permissionChoiceId` / `permissionChosenAt` are not read.
  return {
    progress: normalizeCodevalancheOnboardingProgress(value.progress),
    privacyAcknowledgedAt: normalizeInstant(value.privacyAcknowledgedAt),
    modelPathId: isCodevalancheOnboardingModelPathId(value.modelPathId) ? value.modelPathId : null,
    apiKeyProviderId: typeof value.apiKeyProviderId === "string" && value.apiKeyProviderId.trim()
      ? value.apiKeyProviderId.trim()
      : null,
  }
}

export function readCodevalancheOnboardingSettings(
  settings: CodevalancheSettingsWithOnboarding,
): CodevalancheOnboardingSettings {
  return normalizeCodevalancheOnboardingSettings(settings.onboarding)
}

export function applyCodevalancheOnboardingProgress<T extends CodevalancheSettingsWithOnboarding>(
  settings: T,
  progress: CodevalancheOnboardingProgress,
): T {
  return {
    ...settings,
    onboarding: { ...readCodevalancheOnboardingSettings(settings), progress },
  }
}

/**
 * `now` acknowledges; `null` withdraws it.
 *
 * Withdrawable on purpose: the control is a checkbox, and a checkbox that
 * cannot be unticked is a button wearing a checkbox's clothes. Someone who
 * ticks it by reflex and then realises they have not read the disclosure should
 * be able to say so, and the check must go back to "not read yet" when they do.
 */
export function applyCodevalancheOnboardingPrivacyAcknowledgement<T extends CodevalancheSettingsWithOnboarding>(
  settings: T,
  now: string | null,
): T {
  return {
    ...settings,
    onboarding: {
      ...readCodevalancheOnboardingSettings(settings),
      privacyAcknowledgedAt: now === null ? null : normalizeInstant(now),
    },
  }
}

export function applyCodevalancheOnboardingModelPathChoice<T extends CodevalancheSettingsWithOnboarding>(
  settings: T,
  modelPathId: CodevalancheOnboardingModelPathId | null,
  apiKeyProviderId: string | null,
): T {
  if (modelPathId !== null && !isCodevalancheOnboardingModelPathId(modelPathId)) return settings
  return {
    ...settings,
    onboarding: {
      ...readCodevalancheOnboardingSettings(settings),
      modelPathId,
      apiKeyProviderId: modelPathId === "api_key" && apiKeyProviderId?.trim() ? apiKeyProviderId.trim() : null,
    },
  }
}

function normalizeInstant(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString() === trimmed ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
