/**
 * The only place in this feature where a step is allowed to be marked done.
 *
 * THE INVARIANT. `satisfied` is returned from exactly one shape of input: a
 * slice whose `state` is `read`, carrying a positive observation, made now.
 * Every other combination lands on `checking`, `attention`, `unavailable`,
 * `skipped` or `error`. There is no branch that consults the persisted progress
 * record to decide success, which is what makes "no false checkmarks" a
 * property of the code rather than a habit of whoever last edited a slide.
 *
 * THE SKIP RULE, which is the subtle one. A skipped step whose thing is
 * nonetheless true reports `satisfied`, not `skipped`. Skipping is a statement
 * about attention, not about configuration: someone who skipped the project
 * step and already had a folder open is not missing anything, and telling them
 * they are would send them to fix what is not broken. The reverse — showing
 * `skipped` for something genuinely unset — is exactly right, and it is what
 * the summary and the Setup Guide count.
 *
 * WHY EVERY CHECK CARRIES `evidenceLine`. `headline` and `detail` are prose; a
 * reader has to trust them. `evidenceLine` is the measured fact — the version
 * string that was probed, the byte counts that were compared, the path that was
 * decided on. It is what turns "Claude Code is connected" from a claim into
 * something the user can check against their own machine. A check with nothing
 * measured leaves it `null` rather than paraphrasing its own prose back.
 *
 * EVERY WORD IS A CATALOG KEY (R3-8/R3-15, lane B4). These rows render on the
 * walk's Models slide and in Settings › Setup Guide, and they were English
 * literals — with "harness" and "Codex app-server" in them — inside an
 * otherwise translated walk. Product names, versions, sizes and paths stay
 * exact values passed into the sentences; everything else is a
 * `settings.setup.*` resource. A failed read's raw reason is a machine fact, so
 * it goes to `evidenceLine` (the row's technical line) and the prose stays plain.
 */

import {
  formatCodevalancheOnboardingBytes,
  type CodevalancheOnboardingEvidence,
  type CodevalancheOnboardingHarnessEvidence,
  type CodevalancheOnboardingReadState,
} from "./codevalancheOnboardingEvidence.ts"
import type { CodevalancheOnboardingProgress } from "./codevalancheOnboardingProgress.ts"
import { isCodevalancheDesktopLocalAiLaunchOfferable } from "../local-models/codevalancheDesktopLocalAiLaunchQualification.ts"
import { translateCodevalancheSettings as settingsT } from "../../localization/codevalancheSettingsLocalization.ts"
import { presentCodevalancheDesktopLocalAiError } from "../../ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import type { CodevalancheSettingsTranslationKey } from "../../localization/codevalancheSettingsLocaleKeys.ts"
import {
  CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS,
  resolveCodevalancheOnboardingSlideForCheck,
  type CodevalancheOnboardingStepId,
} from "./codevalancheOnboardingSteps.ts"

export const CODEVALANCHE_ONBOARDING_CHECK_STATES = [
  /** A read is in flight or has not started. Never a tick, never a failure. */
  "checking",
  /** Observed, positive, now. The only success state. */
  "satisfied",
  /** Observed, and something is missing or waiting on the user. */
  "attention",
  /** The capability does not exist on this build or machine. Not a failure. */
  "unavailable",
  /** The user moved past it and it is genuinely not configured. */
  "skipped",
  /** The read itself failed. The user is owed the reason and a retry. */
  "error",
] as const

export type CodevalancheOnboardingCheckState = (typeof CODEVALANCHE_ONBOARDING_CHECK_STATES)[number]

export type CodevalancheOnboardingCheck = {
  readonly stepId: CodevalancheOnboardingStepId
  readonly state: CodevalancheOnboardingCheckState
  /** Short enough for a row. States the conclusion. */
  readonly headline: string
  /** The sentence under it. States what was observed and what to do about it. */
  readonly detail: string
  /** The measured fact behind the conclusion, or null when nothing was measured. */
  readonly evidenceLine: string | null
  readonly observedAt: string | null
  readonly retryable: boolean
  /** Whether Diagnostics would have more to say about this failure. */
  readonly diagnosticsRelevant: boolean
}

export type CodevalancheOnboardingChecksInput = {
  readonly evidence: CodevalancheOnboardingEvidence
  readonly progress: CodevalancheOnboardingProgress
  /**
   * The phone companion preview flag (lib/desktop/codevalancheFeatureFlags.ts).
   * `false` drops the phone check entirely — not "unavailable", absent — so
   * the Setup Guide and the checklist say nothing about a phone. Omitted keeps it.
   */
  readonly phoneCompanionEnabled?: boolean
}

export function buildCodevalancheOnboardingChecks(
  input: CodevalancheOnboardingChecksInput,
): readonly CodevalancheOnboardingCheck[] {
  return CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS
    .filter((stepId) => input.phoneCompanionEnabled !== false || stepId !== "companion")
    .map((stepId) => resolveCodevalancheOnboardingCheck(stepId, input.evidence, input.progress))
}

export function resolveCodevalancheOnboardingCheck(
  stepId: CodevalancheOnboardingStepId,
  evidence: CodevalancheOnboardingEvidence,
  progress: CodevalancheOnboardingProgress,
): CodevalancheOnboardingCheck {
  const resolved = resolveCheckBody(stepId, evidence)
  // The skip rule, applied in ONE place so no individual check can forget it:
  // a live positive outranks a stored skip; a stored skip outranks "you still
  // need to do this"; and a skip never masks an error or an unavailability,
  // because both of those are facts about the machine rather than the user.
  //
  // The mapping through the SLIDE is the subtle part. Skipping is something a
  // user does to a slide, not to a check, and a check that no slide carries was
  // never offered - so it can never be skipped, only not-yet-done. That is why
  // the deferred check (the phone) falls straight through this branch.
  const carryingSlide = resolveCodevalancheOnboardingSlideForCheck(stepId)
  if (
    carryingSlide !== null
    && progress.skippedStepIds.includes(carryingSlide)
    && (resolved.state === "attention" || resolved.state === "checking")
  ) {
    const step = stepId
    return {
      stepId: step,
      state: "skipped",
      headline: settingsT("settings.setup.check.skipped"),
      detail: settingsT("settings.setup.check.skippedDetail", { detail: resolved.detail }),
      evidenceLine: resolved.evidenceLine,
      observedAt: resolved.observedAt,
      retryable: false,
      diagnosticsRelevant: false,
    }
  }
  return { stepId, ...resolved }
}

export type CodevalancheOnboardingChecksSummary = {
  readonly total: number
  readonly satisfied: number
  readonly attention: number
  readonly skipped: number
  readonly unavailable: number
  readonly errored: number
  readonly checking: number
  /**
   * True when nothing is still waiting on the user or on a read. An
   * `unavailable` step counts as settled — there is nothing further to do about
   * a capability this build does not have — while `checking` never does.
   */
  readonly complete: boolean
}

export function summarizeCodevalancheOnboardingChecks(
  checks: readonly CodevalancheOnboardingCheck[],
): CodevalancheOnboardingChecksSummary {
  const count = (state: CodevalancheOnboardingCheckState) =>
    checks.filter((check) => check.state === state).length
  const attention = count("attention")
  const checking = count("checking")
  const errored = count("error")
  const skipped = count("skipped")
  return {
    total: checks.length,
    satisfied: count("satisfied"),
    attention,
    skipped,
    unavailable: count("unavailable"),
    errored,
    checking,
    complete: attention === 0 && checking === 0 && errored === 0 && skipped === 0,
  }
}

// ---------------------------------------------------------------------------
// Per-step resolution
// ---------------------------------------------------------------------------

type ResolvedCheck = Omit<CodevalancheOnboardingCheck, "stepId">

function resolveCheckBody(
  stepId: CodevalancheOnboardingStepId,
  evidence: CodevalancheOnboardingEvidence,
): ResolvedCheck {
  switch (stepId) {
    case "privacy": return resolvePrivacyCheck(evidence)
    case "providers": return resolveProvidersCheck(evidence)
    case "local_ai": return resolveLocalAiCheck(evidence)
    case "project": return resolveProjectCheck(evidence)
    case "first_task": return resolveFirstTaskCheck(evidence)
    case "companion": return resolveCompanionCheck(evidence)
    // Welcome and summary configure nothing, so they have nothing to observe.
    // They are excluded from CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS; this arm
    // exists so a direct call is total rather than undefined.
    default:
      return {
        state: "satisfied",
        headline: settingsT("settings.setup.check.nothingToConfigure"),
        detail: settingsT("settings.setup.check.nothingToConfigureDetail"),
        evidenceLine: null,
        observedAt: null,
        retryable: false,
        diagnosticsRelevant: false,
      }
  }
}

function resolvePrivacyCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const pending = pendingCheck(evidence.privacy.state, evidence.privacy.error, {
    headline: "settings.setup.check.privacy.checking",
    failureHeadline: "settings.setup.check.privacy.readFailed",
    diagnosticsRelevant: false,
  })
  if (pending) return pending
  if (evidence.privacy.stale) {
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.providers.notCheckedRecently"),
      detail: settingsT("settings.setup.check.providers.staleDetail"),
      evidenceLine: evidence.privacy.acknowledged ? settingsT("settings.setup.check.privacy.read") : null,
      observedAt: evidence.privacy.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }
  if (!evidence.privacy.acknowledged) {
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.privacy.notRead"),
      detail: settingsT("settings.setup.check.privacy.notReadDetail"),
      evidenceLine: null,
      observedAt: evidence.privacy.observedAt,
      retryable: false,
      diagnosticsRelevant: false,
    }
  }
  return {
    state: "satisfied",
    // Q56: a plain sentence, not the status-report "Read and acknowledged".
    headline: settingsT("settings.setup.check.privacy.read"),
    detail: settingsT("settings.setup.check.privacy.readDetail"),
    evidenceLine: null,
    observedAt: evidence.privacy.observedAt,
    retryable: false,
    diagnosticsRelevant: false,
  }
}

function resolveProvidersCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const pending = pendingCheck(evidence.providers.state, evidence.providers.error, {
    headline: "settings.setup.check.providers.checking",
    failureHeadline: "settings.setup.check.providers.readFailed",
    diagnosticsRelevant: true,
  })
  if (pending) return pending

  const signedIn = evidence.providers.harnesses.filter((harness) => harness.signedIn)

  // A cached inventory row is a memory of a signed-in session, not a signed-in
  // session. It is the single most tempting place in this feature to tick a box
  // that is not true, so it explicitly does not.
  if (evidence.providers.stale) {
    return {
      state: "attention",
      // Q56: "Last seen connected, not re-checked" read as a log line.
      // Q71 (lot D · D2): "Signed in when last checked" stood over "Claude
      // Code 2.1.280: not signed in". The title names the tools it is true of.
      headline: signedIn.length > 0
        ? settingsT("settings.setup.check.providers.signedInWhenLastCheckedTools", { tools: describeHarnessList(signedIn) })
        : settingsT("settings.setup.check.providers.notCheckedRecently"),
      detail: signedIn.length > 0
        ? settingsT("settings.setup.check.providers.staleSignedInDetail", { tools: describeHarnessList(signedIn) })
        : settingsT("settings.setup.check.providers.staleDetail"),
      evidenceLine: describeHarnessEvidence(evidence.providers.harnesses),
      observedAt: evidence.providers.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  if (signedIn.length === 0) {
    const installed = evidence.providers.harnesses.filter((harness) => harness.installed)
    // R3-8: "No harness connected" / "…nor the Codex app-server…" named the
    // plumbing. These name the programs a person installs and signs in to.
    return {
      state: "attention",
      headline: installed.length > 0
        ? settingsT("settings.setup.check.providers.installedNotSignedIn")
        : settingsT("settings.setup.check.providers.noneConnected"),
      detail: installed.length > 0
        ? settingsT("settings.setup.check.providers.installedNotSignedInDetail", { tools: describeHarnessList(installed) })
        : settingsT("settings.setup.check.providers.noneConnectedDetail"),
      evidenceLine: describeHarnessEvidence(evidence.providers.harnesses),
      observedAt: evidence.providers.observedAt,
      retryable: true,
      diagnosticsRelevant: installed.length === 0,
    }
  }

  return {
    state: "satisfied",
    headline: settingsT("settings.setup.check.providers.signedIn", { tools: describeHarnessList(signedIn) }),
    detail: settingsT("settings.setup.check.providers.signedInDetail"),
    evidenceLine: describeHarnessEvidence(evidence.providers.harnesses),
    observedAt: evidence.providers.observedAt,
    retryable: true,
    diagnosticsRelevant: false,
  }
}

const LOCAL_AI_DOWNLOAD_HEADLINE_KEYS = {
  queued: { plain: "settings.setup.check.localAi.downloadQueued", percent: "settings.setup.check.localAi.downloadQueued" },
  running: { plain: "settings.setup.check.localAi.downloadRunning", percent: "settings.setup.check.localAi.downloadRunningPercent" },
  paused: { plain: "settings.setup.check.localAi.downloadPaused", percent: "settings.setup.check.localAi.downloadPausedPercent" },
} as const satisfies Record<"queued" | "running" | "paused", { plain: CodevalancheSettingsTranslationKey; percent: CodevalancheSettingsTranslationKey }>

function resolveLocalAiCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const localAi = evidence.localAi
  const pending = pendingCheck(localAi.state, localAi.state === "failed" ? presentCodevalancheDesktopLocalAiError(localAi.error) : localAi.error, {
    headline: "settings.setup.check.localAi.checking",
    failureHeadline: "settings.setup.check.localAi.readFailed",
    diagnosticsRelevant: true,
  })
  if (pending) return pending

  if (localAi.installedModelCount > 0) {
    return {
      state: "satisfied",
      headline: settingsT("settings.setup.check.localAi.installed", { count: localAi.installedModelCount }),
      detail: localAi.engineAvailable
        ? settingsT("settings.setup.check.localAi.installedRunningDetail")
        : settingsT("settings.setup.check.localAi.installedIdleDetail"),
      evidenceLine: describeLocalAiEvidence(localAi),
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  if (localAi.downloadStatus) {
    if (localAi.downloadStatus === "failed") {
      return {
        state: "error",
        headline: settingsT("settings.setup.check.localAi.downloadFailed"),
        detail: settingsT("settings.setup.check.localAi.downloadFailedDetail"),
        evidenceLine: describeLocalAiEvidence(localAi),
        observedAt: localAi.observedAt,
        retryable: true,
        diagnosticsRelevant: true,
      }
    }
    // R3-8: "Download running at 40%" printed the job's raw status word.
    const keys = LOCAL_AI_DOWNLOAD_HEADLINE_KEYS[localAi.downloadStatus]
    const percent = typeof localAi.downloadPercent === "number" ? Math.round(localAi.downloadPercent) : null
    return {
      state: "attention",
      headline: percent === null ? settingsT(keys.plain) : settingsT(keys.percent, { percent }),
      detail: settingsT("settings.setup.check.localAi.downloadActiveDetail"),
      evidenceLine: describeLocalAiEvidence(localAi),
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  // Lot C · C2: the starter is offered only where engine-control would start it.
  if (!isCodevalancheDesktopLocalAiLaunchOfferable(localAi.starterLaunch)) {
    const unverified = localAi.starterLaunch === "unverified"
    return {
      state: "attention",
      headline: settingsT(unverified
        ? "settings.setup.check.localAi.launchUnchecked"
        : "settings.setup.check.localAi.cannotStartHere"),
      detail: settingsT(unverified
        ? "settings.setup.check.localAi.launchUncheckedDetail"
        : "settings.setup.check.localAi.cannotStartHereDetail"),
      evidenceLine: null,
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  if (localAi.hardwareVerdict === "insufficient") {
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.localAi.cannotRun"),
      detail: settingsT("settings.setup.check.localAi.cannotRunDetail", {
        reason: localAi.hardwareReason ?? settingsT("settings.setup.check.localAi.cannotRunReasonUnknown"),
      }),
      evidenceLine: describeLocalAiEvidence(localAi),
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  const required = localAi.starterModelSizeBytes
  const free = localAi.freeDiskBytes
  if (typeof required === "number" && free === null) {
    const size = formatCodevalancheOnboardingBytes(required)
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.localAi.freeSpaceUnmeasured"),
      detail: size
        ? settingsT("settings.setup.check.localAi.freeSpaceUnmeasuredDetail", { size })
        : settingsT("settings.setup.check.localAi.freeSpaceUnmeasuredDetailNoSize"),
      evidenceLine: describeLocalAiEvidence(localAi),
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }
  if (typeof required === "number" && typeof free === "number" && free < required) {
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.localAi.notEnoughSpace"),
      detail: settingsT("settings.setup.check.localAi.notEnoughSpaceDetail", {
        size: formatCodevalancheOnboardingBytes(required) ?? "",
        free: formatCodevalancheOnboardingBytes(free) ?? "",
      }),
      evidenceLine: describeLocalAiEvidence(localAi),
      observedAt: localAi.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  const starterSize = formatCodevalancheOnboardingBytes(localAi.starterModelSizeBytes)
  return {
    state: "attention",
    headline: settingsT("settings.setup.check.localAi.noModel"),
    detail: localAi.starterModelLabel
      ? starterSize
        ? settingsT("settings.setup.check.localAi.noModelOfferDetail", { model: localAi.starterModelLabel, size: starterSize })
        : settingsT("settings.setup.check.localAi.noModelOfferDetailNoSize", { model: localAi.starterModelLabel })
      : settingsT("settings.setup.check.localAi.noModelNoOfferDetail"),
    evidenceLine: describeLocalAiEvidence(localAi),
    observedAt: localAi.observedAt,
    retryable: true,
    diagnosticsRelevant: false,
  }
}

function resolveProjectCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const pending = pendingCheck(evidence.project.state, evidence.project.error, {
    headline: "settings.setup.check.project.checking",
    failureHeadline: "settings.setup.check.project.readFailed",
    diagnosticsRelevant: true,
  })
  if (pending) return pending

  if (!evidence.project.selectedPath) {
    const known = evidence.project.workspaceCount > 0
    return {
      state: "attention",
      headline: known
        ? settingsT("settings.setup.check.project.noneOpen")
        : settingsT("settings.setup.check.project.noneYet"),
      detail: known
        ? settingsT("settings.setup.check.project.noneOpenDetail", { count: evidence.project.workspaceCount })
        : settingsT("settings.setup.check.project.noneYetDetail"),
      evidenceLine: null,
      observedAt: evidence.project.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  return {
    state: "satisfied",
    headline: settingsT("settings.setup.check.project.open", {
      project: evidence.project.selectedName ?? settingsT("settings.setup.check.project.unnamed"),
    }),
    detail: settingsT("settings.setup.check.project.openDetail"),
    evidenceLine: evidence.project.selectedPath,
    observedAt: evidence.project.observedAt,
    retryable: true,
    diagnosticsRelevant: false,
  }
}

function resolveFirstTaskCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const firstTask = evidence.firstTask
  const pending = pendingCheck(firstTask.state, firstTask.error, {
    headline: "settings.setup.check.firstTask.checking",
    failureHeadline: "settings.setup.check.firstTask.readFailed",
    diagnosticsRelevant: true,
  })
  if (pending) return pending

  if (firstTask.reviewDecisionCount > 0) {
    return {
      state: "satisfied",
      headline: settingsT("settings.setup.check.firstTask.reviewed", { count: firstTask.reviewDecisionCount }),
      detail: settingsT("settings.setup.check.firstTask.reviewedDetail"),
      evidenceLine: firstTask.latestDecisionPath && firstTask.latestDecision
        ? settingsT(firstTask.latestDecision === "accepted"
          ? "settings.setup.check.firstTask.decisionAccepted"
          : "settings.setup.check.firstTask.decisionRejected", { path: firstTask.latestDecisionPath })
        : null,
      observedAt: firstTask.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  if (firstTask.changedFileCount > 0) {
    return {
      state: "attention",
      headline: settingsT("settings.setup.check.firstTask.waiting", { count: firstTask.changedFileCount }),
      detail: settingsT("settings.setup.check.firstTask.waitingDetail"),
      evidenceLine: settingsT("settings.setup.check.firstTask.waitingEvidence", { count: firstTask.changedFileCount }),
      observedAt: firstTask.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  // Q54 (QA night, 25 Sep 2026): a task that ran is a task that ran, whether
  // or not it left a review decision behind. With a level that approves by
  // itself there is never a decision to count, and this row said "No task run
  // yet" after dozens of runs.
  const runConversationCount = firstTask.runConversationCount
  if (runConversationCount === undefined) {
    // The conversation lists could not be read: that is not "no task run yet".
    return pendingCheck("failed", null, {
      headline: "settings.setup.check.firstTask.checking",
      failureHeadline: "settings.setup.check.firstTask.readFailed",
      diagnosticsRelevant: true,
    })!
  }
  if (runConversationCount > 0) {
    return {
      state: "satisfied",
      headline: settingsT("settings.setup.check.firstTask.ran"),
      detail: settingsT("settings.setup.check.firstTask.ranDetail"),
      evidenceLine: settingsT("settings.setup.check.firstTask.ranEvidence", { count: runConversationCount }),
      observedAt: firstTask.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  return {
    state: "attention",
    headline: settingsT("settings.setup.check.firstTask.notRun"),
    detail: settingsT("settings.setup.check.firstTask.notRunDetail"),
    evidenceLine: null,
    observedAt: firstTask.observedAt,
    retryable: true,
    diagnosticsRelevant: false,
  }
}

function resolveCompanionCheck(evidence: CodevalancheOnboardingEvidence): ResolvedCheck {
  const companion = evidence.companion
  const pending = pendingCheck(companion.state, companion.error, {
    headline: "settings.setup.check.companion.checking",
    failureHeadline: "settings.setup.check.companion.readFailed",
    diagnosticsRelevant: true,
  })
  if (pending) return pending

  // The honest arm. A build with no bridge draws no QR code, offers no button
  // and claims no capability — it says what is missing and moves on. This is
  // NOT an error: nothing failed, the feature simply is not here.
  if (!companion.supported) {
    return {
      state: "unavailable",
      headline: settingsT("settings.setup.check.companion.unavailable"),
      detail: companion.unavailableReason
        ?? settingsT("settings.setup.check.companion.unavailableDetail"),
      evidenceLine: null,
      observedAt: companion.observedAt,
      retryable: false,
      diagnosticsRelevant: false,
    }
  }

  const pairingEvidence = settingsT("settings.setup.evidence.pairing", {
    status: companion.bridgeStatus ?? settingsT("settings.setup.evidence.statusUnknown"),
  })
  // An owner who turned optional phone access off has nothing to repair. A
  // previously paired device can remain on file, but is not connected now.
  if (companion.accessEnabled === false ||
      (companion.accessEnabled !== true && companion.bridgeStatus === "disabled")) {
    return {
      state: "skipped",
      headline: settingsT("settings.connections.accessOffTitle"),
      detail: settingsT("settings.connections.accessOffBody"),
      evidenceLine: companion.bridgeStatus ? pairingEvidence : null,
      observedAt: companion.observedAt,
      retryable: false,
      diagnosticsRelevant: false,
    }
  }
  if (companion.pairedDeviceCount > 0) {
    const paired = settingsT("settings.setup.check.companion.paired", { count: companion.pairedDeviceCount })
    return {
      state: "satisfied",
      headline: paired,
      detail: settingsT("settings.setup.check.companion.pairedDetail"),
      evidenceLine: `${paired} · ${pairingEvidence}`,
      observedAt: companion.observedAt,
      retryable: true,
      diagnosticsRelevant: false,
    }
  }

  return {
    state: "attention",
    headline: settingsT("settings.setup.check.companion.notPaired"),
    detail: companion.bridgeStatus === "ready"
      ? settingsT("settings.setup.check.companion.readyDetail")
      : settingsT("settings.setup.check.companion.notReadyDetail"),
    evidenceLine: companion.bridgeStatus ? pairingEvidence : null,
    observedAt: companion.observedAt,
    retryable: true,
    diagnosticsRelevant: companion.bridgeStatus !== "ready",
  }
}

// ---------------------------------------------------------------------------
// Shared arms
// ---------------------------------------------------------------------------

/**
 * The two states every slice shares, resolved once so no individual check can
 * accidentally treat a failed read as a negative answer. "We could not ask" and
 * "we asked and the answer is no" look identical in a boolean and are opposite
 * in what the user should do about them.
 */
function pendingCheck(
  state: CodevalancheOnboardingReadState,
  error: string | null,
  copy: {
    readonly headline: CodevalancheSettingsTranslationKey
    readonly failureHeadline: CodevalancheSettingsTranslationKey
    readonly diagnosticsRelevant: boolean
  },
): ResolvedCheck | null {
  if (state === "unread" || state === "reading") {
    return {
      state: "checking",
      headline: settingsT(copy.headline),
      detail: settingsT("settings.setup.check.checkingDetail"),
      evidenceLine: null,
      observedAt: null,
      retryable: false,
      diagnosticsRelevant: false,
    }
  }
  if (state === "failed") {
    // R3-9 (lane B4): the read's own reason is a code or a transport message
    // ("inventory_unavailable", "Failed to fetch"). It is kept — support needs
    // it — but on the row's technical line, not at the front of the sentence.
    return {
      state: "error",
      headline: settingsT(copy.failureHeadline),
      detail: settingsT("settings.setup.check.readFailedDetail"),
      evidenceLine: error?.trim() || null,
      observedAt: null,
      retryable: true,
      diagnosticsRelevant: copy.diagnosticsRelevant,
    }
  }
  return null
}

/** Product names are exact values; the separator is the one the app uses between facts. */
function describeHarnessList(harnesses: readonly CodevalancheOnboardingHarnessEvidence[]): string {
  return harnesses.map((harness) => harness.label).join(" · ")
}

/** One line per harness, exactly as Codevalanche read it. */
function describeHarnessEvidence(
  harnesses: readonly CodevalancheOnboardingHarnessEvidence[],
): string | null {
  if (harnesses.length === 0) return null
  return harnesses
    .map((harness) => {
      const tool = harness.version ? `${harness.label} ${harness.version}` : harness.label
      if (!harness.installed) return settingsT("settings.setup.evidence.toolNotInstalled", { tool: harness.label })
      return settingsT(harness.signedIn
        ? "settings.setup.evidence.toolSignedIn"
        : "settings.setup.evidence.toolNotSignedIn", { tool })
    })
    .join(" · ")
}

const LOCAL_AI_HARDWARE_EVIDENCE_KEYS = {
  runnable: "settings.setup.evidence.hardwareRunnable",
  unverified: "settings.setup.evidence.hardwareUnverified",
  insufficient: "settings.setup.evidence.hardwareInsufficient",
} as const satisfies Record<"runnable" | "unverified" | "insufficient", CodevalancheSettingsTranslationKey>

function describeLocalAiEvidence(
  localAi: CodevalancheOnboardingEvidence["localAi"],
): string | null {
  const parts: string[] = []
  if (localAi.installedModelNames?.length) {
    parts.push(localAi.installedModelNames.join(", "))
  } else if (localAi.installedModelCount === 0 && localAi.starterModelLabel) {
    const size = formatCodevalancheOnboardingBytes(localAi.starterModelSizeBytes)
    parts.push(size ? `${localAi.starterModelLabel} ${size}` : localAi.starterModelLabel)
  }
  const free = formatCodevalancheOnboardingBytes(localAi.freeDiskBytes)
  parts.push(free
    ? settingsT("settings.setup.evidence.freeSpace", { size: free })
    : settingsT("settings.setup.evidence.freeSpaceUnmeasured"))
  if (localAi.hardwareVerdict) parts.push(settingsT(LOCAL_AI_HARDWARE_EVIDENCE_KEYS[localAi.hardwareVerdict]))
  return parts.length > 0 ? parts.join(" · ") : null
}
