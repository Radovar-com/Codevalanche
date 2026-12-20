/**
 * Whether the guided setup opens by itself, and the four reasons it does not.
 *
 * THE FAILURE THIS MODULE EXISTS TO PREVENT. An onboarding overlay that appears
 * over a two-year-old install with forty projects in it is not a welcome, it is
 * an accusation that something has been reset. So the bar for opening
 * uninvited is high and every input that could indicate an existing install
 * vetoes it: a settings FILE that already exists, any project, any configured
 * provider. Each of those alone is enough, because each alone proves somebody
 * has already used this copy of Codevalanche.
 *
 * WHY "NEW USER" IS NOT "NO ONBOARDING RECORD". An empty record means this
 * BUILD has not written one, which is exactly what an upgrade from a version
 * before this feature looks like. Reading emptiness as newness would greet
 * every existing user with a welcome slide on the release that shipped it —
 * which is the single most common way this kind of feature goes wrong.
 *
 * The permanent door is the Setup Guide in Settings. `requested: true` comes
 * from there and from Rerun, and it overrides everything below: an explicit ask
 * is not an ambush, so none of the vetoes apply to it.
 */

import {
  hasCodevalancheOnboardingBeenWalked,
  type CodevalancheOnboardingProgress,
} from "./codevalancheOnboardingProgress.ts"
import {
  resolveCodevalancheOnboardingResumeStepId,
} from "./codevalancheOnboardingMachine.ts"
import {
  CODEVALANCHE_ONBOARDING_SLIDE_IDS,
  type CodevalancheOnboardingSlideId,
} from "./codevalancheOnboardingSteps.ts"

/**
 * Mirrors `CodevalancheDesktopSettingsAuthorityState["state"]`, narrowed to the arms
 * this decision distinguishes. Structural rather than imported so this module
 * stays free of the settings loader's dependency tree.
 */
type CodevalancheOnboardingSettingsAuthorityState =
  | "settings_file"
  | "first_run_defaults"
  | "undeclared_defaults"
  | "unavailable"

export type CodevalancheOnboardingLaunchInput = {
  readonly progress: CodevalancheOnboardingProgress
  /** Where the settings snapshot came from. `file` means somebody wrote one. */
  readonly settingsSource: "file" | "default"
  readonly settingsAuthorityState: CodevalancheOnboardingSettingsAuthorityState
  /**
   * Workspaces that prove use: every one EXCEPT the reserved Tasks home the
   * shell creates at first paint on every install (R3 F1). Count them with
   * `countCodevalancheOnboardingInstallWorkspaces`.
   */
  readonly workspaceCount: number
  /** Providers with an activation or a secret already recorded. */
  readonly configuredProviderCount: number
  /** False in a browser tab; there is no first run to have there. */
  readonly isDesktop: boolean
  /** The user asked for it. Overrides every veto below. */
  readonly requested?: boolean
}

type CodevalancheOnboardingLaunchReason =
  | "requested"
  | "first_run"
  | "resumed"
  | "not_desktop"
  | "settings_unreadable"
  | "existing_install"
  | "already_walked"

export type CodevalancheOnboardingLaunchDecision =
  | {
      readonly kind: "launch"
      readonly stepId: CodevalancheOnboardingSlideId
      readonly resumed: boolean
      readonly reason: Extract<CodevalancheOnboardingLaunchReason, "requested" | "first_run" | "resumed">
    }
  | {
      readonly kind: "silent"
      readonly reason: Exclude<CodevalancheOnboardingLaunchReason, "requested" | "first_run" | "resumed">
    }

export function resolveCodevalancheOnboardingLaunch(
  input: CodevalancheOnboardingLaunchInput,
): CodevalancheOnboardingLaunchDecision {
  if (input.requested === true) {
    return {
      kind: "launch",
      stepId: resolveCodevalancheOnboardingResumeStepId(input.progress),
      resumed: input.progress.status === "in_progress",
      reason: "requested",
    }
  }

  if (!input.isDesktop) return { kind: "silent", reason: "not_desktop" }

  // An unreadable settings authority means Codevalanche cannot tell a new install
  // from a broken one. Opening a setup flow whose every write would fail is
  // worse than staying quiet; Settings already surfaces the unreadable state.
  if (input.settingsAuthorityState === "unavailable") {
    return { kind: "silent", reason: "settings_unreadable" }
  }

  if (hasCodevalancheOnboardingBeenWalked(input.progress)) {
    // Two arms, one condition. An in-progress walk resumes: the user was in the
    // middle of this and closed the window, so returning them to where they
    // were is what they expect. Completed and dismissed both stay closed.
    if (input.progress.status === "in_progress") {
      return {
        kind: "launch",
        stepId: resolveCodevalancheOnboardingResumeStepId(input.progress),
        resumed: true,
        reason: "resumed",
      }
    }
    return { kind: "silent", reason: "already_walked" }
  }

  if (isExistingCodevalancheInstall(input)) return { kind: "silent", reason: "existing_install" }

  return {
    kind: "launch",
    stepId: CODEVALANCHE_ONBOARDING_SLIDE_IDS[0],
    resumed: false,
    reason: "first_run",
  }
}

/**
 * Whether the sidebar offers "Finish setup" (R3 F12, 25 Sep 2026).
 *
 * After "Set up later" the only way back was Settings › Setup Guide, and the
 * "compact checklist in the Studio" the code referred to did not exist. The
 * entry is the one way back, and it is quiet by design: only in the desktop
 * app, only while the walk is closed, only for a walk the user left unfinished,
 * and only while nothing on this computer can run a model — the moment an AI
 * is connected, from the walk or from Settings, it goes away. An unknown answer
 * (`aiReady: null`, the inventory not read yet or unreadable) keeps it hidden:
 * the entry must never nag someone whose setup already works.
 */
export function shouldOfferCodevalancheOnboardingFinishSetup(input: {
  readonly isDesktop: boolean
  readonly walkOpen: boolean
  readonly status: CodevalancheOnboardingProgress["status"] | null
  readonly aiReady: boolean | null
}): boolean {
  if (!input.isDesktop || input.walkOpen) return false
  if (input.status !== "dismissed" && input.status !== "in_progress") return false
  return input.aiReady === false
}

/**
 * Any one of these is proof somebody has used this copy of Codevalanche before.
 *
 * They are ORed rather than weighed because there is no combination where
 * "actually it is new" is the better guess. A settings file with zero projects
 * and zero providers is still a settings file somebody's Codevalanche wrote.
 */
function isExistingCodevalancheInstall(input: {
  readonly settingsSource: "file" | "default"
  readonly settingsAuthorityState: CodevalancheOnboardingSettingsAuthorityState
  readonly workspaceCount: number
  readonly configuredProviderCount: number
}): boolean {
  if (input.settingsSource === "file") return true
  if (input.settingsAuthorityState === "settings_file") return true
  if (input.workspaceCount > 0) return true
  if (input.configuredProviderCount > 0) return true
  return false
}
