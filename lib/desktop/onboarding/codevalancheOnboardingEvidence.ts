import { formatCodevalancheBytes as formatSharedBytes } from "../../localization/codevalancheDisplayFormat.ts"
/**
 * The exact facts an onboarding check is allowed to read — and the deliberate
 * absence of everything else.
 *
 * WHY A BUNDLE AND NOT "JUST FETCH IN THE COMPONENT". Two reasons, and the
 * second is the real one.
 *
 *   1. A check that fetches cannot be tested without a network, so it ends up
 *      untested, so it ends up wrong in exactly the cases that matter (the
 *      provider is down, the disk cannot be measured, the bridge is missing).
 *   2. Every field here carries its own READ STATE. That is the mechanism that
 *      makes "no false checkmarks" structural rather than a promise: a check
 *      cannot say `satisfied` from a slice whose state is `unread`, because
 *      there is nothing in an unread slice to be satisfied about. The failure
 *      mode this design removes is the one where a fetch rejects, a
 *      component's `catch` writes `{}`, and `{}` renders as "all clear".
 *
 * Each slice mirrors ONE canonical source and adds nothing:
 *
 *   - `providers`   ← `/api/codevalanche-desktop/providers/inventory`
 *   - `localAi`     ← `/api/codevalanche-desktop/local-ai` (+ the free-space probe)
 *   - `project`     ← the Studio's own workspace list
 *   - `firstTask`   ← `/api/codevalanche/workspaces/:id/ai-review-decisions`
 *   - `companion`   ← `window.codevalancheDesktop.mobileBridge`
 *   - `privacy`     ← the persisted acknowledgement, the one slice with no
 *                     external truth to read, because there is no measurement
 *                     of "this person read a disclosure" other than their say-so
 *
 * The adapters that map those payloads into these shapes live in
 * `codevalancheOnboardingSources.ts`. This file only declares what the shapes ARE,
 * so it stays free of `fetch`, `window` and every other thing a test cannot
 * hold still.
 */

/**
 * How much this slice knows.
 *
 * `unread` and `reading` are separate on purpose: "we have not asked yet" and
 * "we asked and are waiting" produce the same check state today, but they are
 * different bugs when a slice is stuck, and collapsing them would hide which.
 */
export type CodevalancheOnboardingReadState = "unread" | "reading" | "read" | "failed"

export type CodevalancheOnboardingHarnessId = "claude-code" | "codex"

/**
 * The connection vocabulary, narrowed from the provider inventory's own union
 * to the five arms an onboarding row can act on. Narrowing rather than
 * re-deriving: the mapping happens once, in the source adapter, against the
 * canonical union, so a new arm upstream surfaces here as `unknown` (which
 * never grants) instead of silently becoming `ready`.
 */
export type CodevalancheOnboardingHarnessConnection =
  | "ready"
  | "needs_auth"
  | "not_installed"
  | "unavailable"
  | "unknown"

export type CodevalancheOnboardingHarnessEvidence = {
  readonly harnessId: CodevalancheOnboardingHarnessId
  readonly label: string
  readonly installed: boolean
  /** The version Codevalanche actually probed, quoted back so a claim is checkable. */
  readonly version: string | null
  readonly signedIn: boolean
  /** A producer-verified binding reference, which may be an opaque ID; not display copy. */
  readonly accountRef: string | null
  readonly connection: CodevalancheOnboardingHarnessConnection
  /** The canonical message from the inventory row, passed through verbatim. */
  readonly message: string
}

export type CodevalancheOnboardingProvidersEvidence = {
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  /**
   * The inventory answered from cache rather than a live probe. A cached
   * "ready" is a memory of a session, not a session, so the check refuses to
   * tick on it and offers a re-check instead.
   */
  readonly stale: boolean
  readonly error: string | null
  readonly harnesses: readonly CodevalancheOnboardingHarnessEvidence[]
  /**
   * The other CLIs the inventory knows (Gemini CLI, Kimi, ZCode), read from the
   * same rows Settings › AI Providers lists. Kept apart from `harnesses` so the
   * Claude Code / Codex check keeps its exact vocabulary; the models slide adds
   * a row for each one that is on this computer (R3 F11). Absent means "not
   * read", which the models slide treats as "nothing extra detected".
   */
  readonly detectedClis?: readonly CodevalancheOnboardingDetectedCliEvidence[]
}

/** The CLIs the walk offers only when they are already on this computer. */
export type CodevalancheOnboardingDetectedCliId = "gemini" | "kimi" | "zcode"

export type CodevalancheOnboardingDetectedCliEvidence = {
  readonly cliId: CodevalancheOnboardingDetectedCliId
  /** The inventory row the CLI answers under (`gemini`, `moonshot`, `zai-plan`). */
  readonly providerId: string
  /** The CLI's own name, quoted. */
  readonly label: string
  readonly version: string | null
  /** Found on disk: the qualification state is anything but `missing`. */
  readonly installed: boolean
  /**
   * The same rule the start screen uses to decide a first message can run:
   * the CLI qualifies as `ready` AND its provider's composed readiness is
   * `ready`. Installed-and-signed-in is not enough on its own.
   */
  readonly ready: boolean
}

export type CodevalancheOnboardingLocalAiEvidence = {
  readonly spaceRead?: "ok" | "refused" | "invalid" | "unavailable"
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  readonly error: string | null
  readonly engineAvailable: boolean
  readonly installedModelCount: number
  /** What is on this computer, named. The starter below is only the recommendation. */
  readonly installedModelNames?: readonly string[]
  /** The starter the Local AI route offered on this computer: the one the walk names and downloads. */
  readonly starterModelId?: string
  readonly starterModelLabel: string | null
  readonly starterModelSizeBytes: number | null
  /**
   * The RAM the catalog names for the starter ("64 GB RAM recommended"), said
   * on the walk's row before the person chooses it (R3 F5, lot C · C2).
   * Absent when the catalog names none.
   */
  readonly starterModelMemory?: CodevalancheOnboardingStarterModelMemory | null
  /**
   * Whether engine-control would START the starter on this computer, as the
   * Local AI route decided it before any download (lot C · C2). Anything but
   * `admitted`/`not_required` withholds the offer. Absent when not reported.
   */
  readonly starterLaunch?: "admitted" | "not_admitted" | "unverified" | "not_required" | null
  /** The Rust admission receipt's verdict. `null` when none was returned. */
  readonly hardwareVerdict: "runnable" | "unverified" | "insufficient" | null
  readonly hardwareReason: string | null
  /** Free bytes on the volume holding the model store. `null` = unmeasured. */
  readonly freeDiskBytes: number | null
  readonly downloadStatus: "queued" | "running" | "paused" | "failed" | null
  readonly downloadPercent: number | null
}

/** RAM for the starter model, in bytes, and whether it is advice or a floor. */
export type CodevalancheOnboardingStarterModelMemory = {
  readonly bytes: number
  readonly kind: "recommended" | "minimum"
}

export type CodevalancheOnboardingProjectEvidence = {
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  readonly error: string | null
  readonly workspaceCount: number
  readonly selectedName: string | null
  /** The exact path Codevalanche opened. Quoted back; never abbreviated to a name. */
  readonly selectedPath: string | null
}

export type CodevalancheOnboardingFirstTaskEvidence = {
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  readonly error: string | null
  /** Decisions the user has actually made on proposed changes. */
  readonly reviewDecisionCount: number
  readonly latestDecisionPath: string | null
  readonly latestDecision: "accepted" | "rejected" | null
  /** Proposed changes currently waiting for a decision. */
  readonly changedFileCount: number
  /**
   * Conversations, across every project, that have had a task run (Q54, QA
   * night 25 Sep 2026). With a permission level that approves by itself there
   * is never a review decision to count, and the row said "No task run yet"
   * after dozens of runs. Absent when the conversation lists could not be read.
   */
  readonly runConversationCount?: number
}

export type CodevalancheOnboardingCompanionEvidence = {
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  readonly error: string | null
  /** False when this build exposes no mobile bridge at all. */
  readonly supported: boolean
  /** The owner's optional-access decision; null/absent on older bridge replies. */
  readonly accessEnabled?: boolean | null
  readonly bridgeStatus: string | null
  readonly pairedDeviceCount: number
  /** Why pairing cannot be offered. Required whenever `supported` is false. */
  readonly unavailableReason: string | null
}

type CodevalancheOnboardingPrivacyEvidence = {
  readonly state: CodevalancheOnboardingReadState
  readonly observedAt: string | null
  readonly error: string | null
  readonly acknowledged: boolean
  /** A same-session settings snapshot shown only as an earlier observation. */
  readonly stale?: boolean
}

export type CodevalancheOnboardingEvidence = {
  readonly providers: CodevalancheOnboardingProvidersEvidence
  readonly localAi: CodevalancheOnboardingLocalAiEvidence
  readonly project: CodevalancheOnboardingProjectEvidence
  readonly firstTask: CodevalancheOnboardingFirstTaskEvidence
  readonly companion: CodevalancheOnboardingCompanionEvidence
  readonly privacy: CodevalancheOnboardingPrivacyEvidence
}

/**
 * The zero value, and the reason the whole design holds: it is `unread`
 * everywhere, so a surface that renders before a single fetch resolves shows
 * nine "checking" rows and zero ticks. There is no arrangement of this value
 * that reads as success.
 */
export function createEmptyCodevalancheOnboardingEvidence(): CodevalancheOnboardingEvidence {
  return {
    providers: { state: "unread", observedAt: null, stale: false, error: null, harnesses: [] },
    localAi: {
      state: "unread",
      observedAt: null,
      error: null,
      engineAvailable: false,
      installedModelCount: 0,
      starterModelLabel: null,
      starterModelSizeBytes: null,
      hardwareVerdict: null,
      hardwareReason: null,
      freeDiskBytes: null,
      downloadStatus: null,
      downloadPercent: null,
    },
    project: {
      state: "unread",
      observedAt: null,
      error: null,
      workspaceCount: 0,
      selectedName: null,
      selectedPath: null,
    },
    firstTask: {
      state: "unread",
      observedAt: null,
      error: null,
      reviewDecisionCount: 0,
      latestDecisionPath: null,
      latestDecision: null,
      changedFileCount: 0,
    },
    companion: {
      state: "unread",
      observedAt: null,
      error: null,
      supported: false,
      bridgeStatus: null,
      pairedDeviceCount: 0,
      unavailableReason: null,
    },
    privacy: { state: "unread", observedAt: null, error: null, acknowledged: false },
  }
}

/**
 * Bytes as a person reads them, with the unit that keeps the number under four
 * digits. Deliberately not a locale-aware formatter: this string ends up inside
 * a sentence that is asserted on in tests, and a decimal separator that moves
 * with the machine's locale would make those assertions machine-dependent.
 */
export function formatCodevalancheOnboardingBytes(bytes: number | null): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}

/**
 * Installed memory (RAM) keeps binary units, as the hardware is sold and as the
 * catalog states it: "64GB RAM recommended" is 64 GiB and reads "64 GB". Only
 * file and download sizes are decimal (owner decision, 3 Oct 2026).
 */
export function formatCodevalancheOnboardingMemoryBytes(bytes: number | null): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null
  return formatSharedBytes(bytes, { wholeFromTen: true })
}
