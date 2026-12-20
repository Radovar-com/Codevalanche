/**
 * Where every button in the onboarding actually goes.
 *
 * THE BUG THIS FILE IS BUILT AGAINST. A setup flow whose buttons say "Open
 * settings" and land on a settings ROOT is worse than no button: the user has
 * been told the thing exists, sent to a screen with nine sections, and left to
 * search. Worse still is the button whose deep link points at an anchor nothing
 * emits — it does nothing at all, silently, and looks like a broken app. This
 * repo has a test for exactly that failure on the settings surface
 * (`codevalanche-settings-provider-anchor-targets.test.mts`); this module inherits
 * the same discipline: every element a target scrolls to is asserted to exist
 * in a real component, so a dead link fails the suite instead of the user.
 *
 * WHAT A TARGET IS. A named intent plus everything the host needs to carry it
 * out, and — non-negotiably — a `description` that says what pressing it will
 * DO before it is pressed. "Sign in to Claude Code" is a label; "Opens Claude
 * Code's own sign-in in your browser; Codevalanche never sees the credential" is the
 * description, and it is what makes the button safe to press on a first run.
 *
 * WHAT A TARGET IS NOT. It is not an implementation. This module names the
 * intent; the React host binds it to the canonical API — the harness auth
 * routes, the Local AI action route, the desktop folder picker, the mobile
 * bridge. Nothing here fetches, and nothing here re-implements a thing that
 * already exists elsewhere in Codevalanche.
 */

import type {
  CodevalancheOnboardingEvidence,
  CodevalancheOnboardingHarnessId,
} from "./codevalancheOnboardingEvidence.ts"
import type { CodevalancheOnboardingStepId } from "./codevalancheOnboardingSteps.ts"
import { isCodevalancheDesktopLocalAiLaunchOfferable } from "../local-models/codevalancheDesktopLocalAiLaunchQualification.ts"

/**
 * The settings sections onboarding may open, spelled exactly as
 * `CodevalancheDesktopSettingsPanel` spells them. A test pins every entry against
 * the panel source, so a section rename breaks the build rather than the link.
 */
export const CODEVALANCHE_ONBOARDING_SETTINGS_SECTIONS = [
  "general",
  "setupGuide",
  "providers",
  "localAi",
  "about",
] as const

type CodevalancheOnboardingSettingsSection =
  (typeof CODEVALANCHE_ONBOARDING_SETTINGS_SECTIONS)[number]

type CodevalancheOnboardingTargetKind =
  /** Open Settings at one exact section, optionally scrolled to one element. */
  | "settings_section"
  /** Start the harness's own sign-in through Codevalanche's canonical auth route. */
  | "harness_sign_in"
  /** Start (or resume) the starter model download through the Local AI route. */
  | "local_model_install"
  /** Open the desktop folder picker. */
  | "pick_project_folder"
  /** Ask the mobile bridge for a pairing code. */
  | "open_pairing"
  /** Open Diagnostics, where the full reading behind a failure lives. */
  | "open_diagnostics"
  /** Hand the prepared read-only task to the composer. */
  | "run_first_task"
  /** Read the evidence again. */
  | "retry_check"

export type CodevalancheOnboardingTarget = {
  readonly kind: CodevalancheOnboardingTargetKind
  readonly label: string
  /** What pressing it will do. Written for someone who has not pressed it yet. */
  readonly description: string
  readonly settingsSection: CodevalancheOnboardingSettingsSection | null
  /**
   * The `data-testid` of the element to scroll to after the section opens.
   * Asserted to exist; `null` means "the section itself is the destination".
   */
  readonly settingsAnchorTestId: string | null
  readonly harnessId: CodevalancheOnboardingHarnessId | null
  /** True for the one action the step leads with. At most one per step. */
  readonly primary: boolean
}

const OPEN_PROVIDER_SETTINGS: CodevalancheOnboardingTarget = {
  kind: "settings_section",
  label: "Open provider settings",
  description:
    "Opens Settings at Your AIs, where every installed CLI, its version and its sign-in state are listed.",
  settingsSection: "providers",
  // Connections: the installed CLIs are listed in the AI Connections runtime setup.
  settingsAnchorTestId: "ai-connections-runtime-setup",
  harnessId: null,
  primary: false,
}

const OPEN_CLAUDE_CARD: CodevalancheOnboardingTarget = {
  kind: "settings_section",
  label: "Open AI Connections",
  description:
    "Opens Settings at AI Connections, where the Claude Code subscription and API key connections are listed.",
  settingsSection: "providers",
  // Connections: the provider family cards were replaced by the AI Connections list.
  settingsAnchorTestId: "ai-connections-section",
  harnessId: "claude-code",
  primary: false,
}

const OPEN_LOCAL_AI_SETTINGS: CodevalancheOnboardingTarget = {
  kind: "settings_section",
  label: "Open Local Models",
  description:
    "Opens Settings at Local Models, with the full catalogue, the engine controls and every download.",
  settingsSection: "localAi",
  settingsAnchorTestId: null,
  harnessId: null,
  primary: false,
}

const OPEN_COMPANION_SETTINGS: CodevalancheOnboardingTarget = {
  kind: "settings_section",
  label: "Open phone settings",
  description:
    "Opens Settings at General, where paired devices, their permissions and the revoke controls live.",
  settingsSection: "general",
  settingsAnchorTestId: null,
  harnessId: null,
  primary: false,
}

const OPEN_DIAGNOSTICS: CodevalancheOnboardingTarget = {
  kind: "open_diagnostics",
  label: "Open Diagnostics",
  description:
    "Shows the full reading behind this failure, including the exact error Codevalanche received.",
  settingsSection: "about",
  settingsAnchorTestId: null,
  harnessId: null,
  primary: false,
}

const RETRY_CHECK: CodevalancheOnboardingTarget = {
  kind: "retry_check",
  label: "Check again",
  description: "Reads the current state again. Nothing is changed by checking.",
  settingsSection: null,
  settingsAnchorTestId: null,
  harnessId: null,
  primary: false,
}

const PICK_PROJECT_FOLDER: CodevalancheOnboardingTarget = {
  kind: "pick_project_folder",
  label: "Choose a folder",
  description:
    "Opens your system's folder picker. The folder you choose becomes the only place an agent may read and change.",
  settingsSection: null,
  settingsAnchorTestId: null,
  harnessId: null,
  primary: true,
}

const RUN_FIRST_TASK: CodevalancheOnboardingTarget = {
  kind: "run_first_task",
  label: "Run the safe task",
  description:
    "Puts a read-only task in the composer and starts it. It reads your project and proposes a change; nothing is written until you approve it.",
  settingsSection: null,
  settingsAnchorTestId: null,
  harnessId: null,
  primary: true,
}

const OPEN_PAIRING: CodevalancheOnboardingTarget = {
  kind: "open_pairing",
  label: "Show pairing code",
  description:
    "Generates a one-time code and QR for your local network. It expires in a few minutes and can be revoked any time.",
  settingsSection: null,
  settingsAnchorTestId: null,
  harnessId: null,
  primary: true,
}

const INSTALL_LOCAL_MODEL: CodevalancheOnboardingTarget = {
  kind: "local_model_install",
  label: "Install the starter model",
  description:
    "Downloads the model into Codevalanche's model store on this computer. You can keep using Codevalanche while it runs.",
  settingsSection: null,
  settingsAnchorTestId: null,
  harnessId: null,
  primary: true,
}

function signInTarget(harness: {
  readonly harnessId: CodevalancheOnboardingHarnessId
  readonly label: string
}): CodevalancheOnboardingTarget {
  return {
    kind: "harness_sign_in",
    label: `Sign in to ${harness.label}`,
    description:
      `Starts ${harness.label}'s own sign-in. The credential is held by ${harness.label}; Codevalanche never reads, stores or transmits it.`,
    settingsSection: null,
    settingsAnchorTestId: null,
    harnessId: harness.harnessId,
    primary: true,
  }
}

/**
 * Every target this module can ever produce, for the dead-link test.
 *
 * Kept as an explicit list rather than derived by calling `buildTargets` over
 * fixtures, because a target that only appears under a rare evidence shape is
 * exactly the one whose anchor nobody notices has rotted.
 */
export function listCodevalancheOnboardingTargetCatalog(): readonly CodevalancheOnboardingTarget[] {
  return [
    OPEN_PROVIDER_SETTINGS,
    OPEN_CLAUDE_CARD,
    OPEN_LOCAL_AI_SETTINGS,
    OPEN_COMPANION_SETTINGS,
    OPEN_DIAGNOSTICS,
    RETRY_CHECK,
    PICK_PROJECT_FOLDER,
    RUN_FIRST_TASK,
    OPEN_PAIRING,
    INSTALL_LOCAL_MODEL,
    signInTarget({ harnessId: "claude-code", label: "Claude Code" }),
    signInTarget({ harnessId: "codex", label: "Codex" }),
  ]
}

/**
 * The actions this step offers, given what has actually been observed.
 *
 * Every branch returns at least one target. A step that says "this failed" and
 * offers nothing is a dead end, and a dead end in a setup flow is where users
 * decide the product does not work.
 */
export function buildCodevalancheOnboardingTargets(
  stepId: CodevalancheOnboardingStepId,
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingTarget[] {
  switch (stepId) {
    case "providers": return buildProviderTargets(evidence)
    case "local_ai": return buildLocalAiTargets(evidence)
    case "project": return [PICK_PROJECT_FOLDER, RETRY_CHECK]
    case "first_task": return buildFirstTaskTargets(evidence)
    case "companion": return buildCompanionTargets(evidence)
    default: return []
  }
}

function buildProviderTargets(
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingTarget[] {
  if (evidence.providers.state === "failed") {
    return [RETRY_CHECK, OPEN_DIAGNOSTICS, OPEN_PROVIDER_SETTINGS]
  }
  // Sign-in is offered for a harness Codevalanche can SEE. Offering it for a harness
  // that is not installed would open a flow that cannot complete, which is the
  // provider equivalent of a dead link.
  const signInCandidate = evidence.providers.harnesses
    .find((harness) => harness.installed && !harness.signedIn)
  return [
    ...(signInCandidate ? [signInTarget(signInCandidate)] : []),
    OPEN_PROVIDER_SETTINGS,
    OPEN_CLAUDE_CARD,
    RETRY_CHECK,
  ]
}

function buildLocalAiTargets(
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingTarget[] {
  if (evidence.localAi.state === "failed") {
    return [RETRY_CHECK, OPEN_DIAGNOSTICS, OPEN_LOCAL_AI_SETTINGS]
  }
  // No install button when the machine cannot hold it or there is no room:
  // a button that starts a download Codevalanche already knows will fail is a worse
  // answer than the sentence explaining why it is missing.
  // Lot C · C2: nor where engine-control would refuse to start the model.
  const canOffer = evidence.localAi.installedModelCount === 0
    && evidence.localAi.hardwareVerdict !== "insufficient"
    && isCodevalancheDesktopLocalAiLaunchOfferable(evidence.localAi.starterLaunch)
    && !isCodevalancheOnboardingLocalDiskShort(evidence)
  return [
    ...(canOffer ? [INSTALL_LOCAL_MODEL] : []),
    OPEN_LOCAL_AI_SETTINGS,
    RETRY_CHECK,
  ]
}

function buildFirstTaskTargets(
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingTarget[] {
  if (evidence.firstTask.state === "failed") return [RETRY_CHECK, OPEN_DIAGNOSTICS]
  return [RUN_FIRST_TASK, RETRY_CHECK]
}

function buildCompanionTargets(
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingTarget[] {
  if (evidence.companion.state === "failed") return [RETRY_CHECK, OPEN_DIAGNOSTICS]
  // The honest arm: no bridge means no pairing button. The step still routes to
  // the settings section that would show devices if the capability returns.
  if (evidence.companion.state === "read" && !evidence.companion.supported) {
    return [OPEN_COMPANION_SETTINGS]
  }
  return [OPEN_PAIRING, OPEN_COMPANION_SETTINGS, RETRY_CHECK]
}

/** True only when both numbers were measured and the free one is smaller. */
function isCodevalancheOnboardingLocalDiskShort(evidence: CodevalancheOnboardingEvidence): boolean {
  const required = evidence.localAi.starterModelSizeBytes
  const free = evidence.localAi.freeDiskBytes
  return typeof required === "number" && typeof free === "number" && free < required
}
