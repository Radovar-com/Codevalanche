import { getEnvironment } from '../../config/environment.ts'
// The sidecar's ONLY way to learn that an update exists.
//
// Correction A: the sidecar cannot manufacture a candidate. It reads a hosted
// feed whose URL comes from the desktop shell's sealed environment
// (desktop/src-tauri/src/sidecar.rs and release_seal.rs; under Electron,
// resolveCodevalancheDesktopUpdateFeedAuthority in the deleted software-update.cjs)
// and is passed in as CODEVALANCHE_DESKTOP_UPDATE_FEED_URL. No feed URL means update
// delivery is not configured — there is deliberately no local fallback.
//
// In particular the running build's own release manifest
// (CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH) is NOT read here and must never be:
// it describes the version already installed, so using it as a discovery source
// can only ever yield "no update" or a bogus one.

import { createCodevalancheOutboundFetch, discardCodevalancheOutboundResponse } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { ApplicationError } from "../../errors/applicationError.ts"
import { toCodevalancheDesktopUpdateError } from "../codevalancheDesktopUpdateErrors.ts"
import { compareCodevalancheDesktopVersions, parseCodevalancheDesktopUpdateFeed } from "./codevalancheDesktopUpdateStatus.ts"
import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "./codevalancheDesktopUpdateFeedSignature.ts"
import {
  observeCodevalancheDesktopRemoteKillSwitchFeed,
  type CodevalancheDesktopRemoteKillSwitchStore,
  type CodevalancheDesktopVerifiedFeed,
} from "../codevalancheDesktopRemoteKillSwitch.ts"
import {
  isCodevalancheDesktopUpdateRolloutEligible,
  isCodevalancheDesktopUpdateRolloutRemotelyDisabled,
  parseCodevalancheDesktopUpdateRollout,
} from "./codevalancheDesktopUpdateRollout.ts"

type VerifiedFeedRelease = {
  readonly version: string
  readonly channel: "dev" | "alpha" | "beta" | "latest" | "stable"
  readonly commit: string
  readonly artifactUrl: string
  readonly fileName: string
  readonly expectedTotalBytes?: number | null
  readonly sha512?: string | null
  readonly fromVersion?: string
  readonly rolloutStage?: "canary" | "staged" | "general"
  /** Null only for a dev-channel candidate followed by an unsigned dev client. */
  readonly signerPins: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
  /** Present (true) only when the running version is below the signed feed's minimumVersion. */
  readonly updateRequired?: true
  /**
   * Wave 6 item 4: present only when a verified feed switched install-on-close
   * off remotely (`remoteFeatures.installOnClose: "disabled"`); the
   * renderer then goes back to installing when idle after its countdown.
   */
  readonly restartPolicy?: "when-idle"
  /** Original signed document; only used by the explicitly enabled prototype. */
  readonly installerFilesFeed?: unknown
}

/**
 * Wave 6 item 4: a downloaded update installs when the person closes the app.
 * A verified feed whose `remoteFeatures.installOnClose` is "disabled"
 * puts every client back on the previous rule (install when idle, after the
 * visible countdown).
 */
export const CODEVALANCHE_DESKTOP_UPDATE_INSTALL_ON_CLOSE_KILL_SWITCH_FEATURE = "installOnClose"

function remoteFeatureDisabled(remoteFeatures: unknown, feature: string): boolean {
  return !!remoteFeatures && typeof remoteFeatures === "object" && !Array.isArray(remoteFeatures)
    && (remoteFeatures as Record<string, unknown>)[feature] === "disabled"
}

/** The feed is JSON, not an artifact; refuse anything that is not plausibly a feed. */
const MAX_FEED_BYTES = 256 * 1024

/**
 * The badge's feed read blocks a sidebar render, so it stays short — but it now
 * has to cover a redirect hop as well as the feed fetch. The acceptance run
 * measured the published dev feed at 153.8-530.0 ms for the final hop alone; the
 * previous 1,500 ms budget left no room for the 302 in front of it.
 */
const UPDATE_STATUS_FEED_TIMEOUT_MS = 6_000

export type CodevalancheDesktopUpdateFeedRefusal =
  | "update_delivery_not_configured"
  | "update_feed_unreachable"
  | "update_feed_not_published"
  | "update_feed_too_large"
  | "update_feed_invalid"
  | "update_feed_not_ready"
  | "update_current_version_unknown"
  | "update_artifact_url_invalid"
  | "update_rollout_not_eligible"
  | "update_channel_mismatch"
  | "update_signer_identity_mismatch"
  | "update_signer_identity_required"
  | "update_publisher_pins_required"
  | "update_publisher_pins_invalid"
  | "update_feed_trust_not_configured"
  | "update_feed_unsigned"
  | "update_feed_signature_invalid"
  | "update_halted_by_publisher"

export class CodevalancheDesktopUpdateFeedError extends ApplicationError {
  declare readonly code: CodevalancheDesktopUpdateFeedRefusal

  constructor(code: CodevalancheDesktopUpdateFeedRefusal, detail?: string) {
    const normalized = toCodevalancheDesktopUpdateError(code)
    super({ code, area: "updates", messageKey: normalized.messageKey, retryable: normalized.retryable,
      diagnosticMessage: detail ? `${code}: ${detail}` : code })
    this.name = "CodevalancheDesktopUpdateFeedError"
  }
}

export type CodevalancheDesktopUpdateFeedFetch = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: RequestRedirect; signal?: AbortSignal },
) => Promise<Response>

type CodevalancheDesktopReleaseChannel = "dev" | "alpha" | "beta" | "latest" | "stable"

const RELEASE_CHANNELS = new Set<CodevalancheDesktopReleaseChannel>(["dev", "alpha", "beta", "latest", "stable"])
// Owner, 19 Oct 2026 ("Aprob actualizările"): until a Windows code-signing
// certificate exists, the public stable build has no publisher pins either.
// Its trust is the Ed25519-signed feed (offline owner key) plus the installer
// SHA-512, the same contract the dev channel already ships with. Such a client
// follows only its own channel and never takes the pinned self-install path.
export const CODEVALANCHE_DESKTOP_UNPINNED_UPDATE_CHANNELS: ReadonlySet<CodevalancheDesktopReleaseChannel> = new Set(["dev", "stable"])
// Installed legacy builds can encounter abbreviated Git object IDs while
// upgrading. Preserve that read compatibility without accepting non-Git labels.
const COMMIT_PATTERN = /^[a-f0-9]{7,64}$/u
const FILE_PATTERN = /^[0-9A-Za-z][0-9A-Za-z. _()+-]{0,127}$/u
const SHA512_PATTERN = /^[A-Za-z0-9+/]{86}==$/u
const PUBLISHER_PIN_PATTERN = /^[a-f0-9]{64}$/u
const MINIMUM_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,96})?$/u

const defaultFeedFetch = createCodevalancheOutboundFetch("artifact_download") as CodevalancheDesktopUpdateFeedFetch

/**
 * Reads the authorized feed URL out of the environment. Returns null when the
 * main process did not authorize update delivery, which is the shipped state
 * while the release policy remains manual_private_release.
 */
export function resolveCodevalancheDesktopUpdateFeedUrl(
  env: Record<string, string | undefined> = getEnvironment(),
): string | null {
  const raw = String(env.CODEVALANCHE_DESKTOP_UPDATE_FEED_URL || "").trim()
  // Re-check the scheme on this side too: the sidecar must not depend on the
  // main process having validated it, and https is what artifact_download allows.
  return /^https:\/\//iu.test(raw) ? raw : null
}

export function resolveCodevalancheDesktopUpdateFeedRuntimeConfig(
  env: Record<string, string | undefined> = getEnvironment(),
): {
  readonly feedUrl: string
  readonly authorization?: string
  readonly cohort: "canary" | "staged" | "general"
  readonly expectedChannel?: CodevalancheDesktopReleaseChannel
  /**
   * Null only on the `dev` channel of a build that embeds no signer identity
   * (an unsigned developer build). Such a client can still discover, download
   * and SHA-512-verify a newer dev build and hand it to the user as an
   * installer to run; it can never take the staged self-install path, which
   * stays pinned-signature-only in the shell.
   */
  readonly signerPins: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
} | null {
  const feedUrl = resolveCodevalancheDesktopUpdateFeedUrl(env)
  if (!feedUrl) return null
  const authorization = String(env.CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION || "").trim()
  const cohort = String(env.CODEVALANCHE_DESKTOP_UPDATE_COHORT || "").trim().toLowerCase()
  const explicitChannelValue = String(
    env.CODEVALANCHE_DESKTOP_UPDATE_CHANNEL || env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL || "",
  ).trim()
  const explicitChannel = normalizeReleaseChannel(explicitChannelValue)
  if (explicitChannelValue && !explicitChannel) return null
  const expectedChannel = explicitChannel ?? releaseChannelFromFeedUrl(feedUrl)
  const subjectSha256 = env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256
  const thumbprintSha256 = env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256
  const pinsPresent = typeof subjectSha256 === "string" || typeof thumbprintSha256 === "string"
  let signerPins: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
  if (pinsPresent) {
    // Both or neither: one pin alone is a half-check wearing the shape of one.
    if (
      typeof subjectSha256 !== "string"
      || typeof thumbprintSha256 !== "string"
      || !PUBLISHER_PIN_PATTERN.test(subjectSha256)
      || !PUBLISHER_PIN_PATTERN.test(thumbprintSha256)
    ) return null
    signerPins = { subjectSha256, thumbprintSha256 }
  } else {
    // No signer identity is acceptable only for an unpinned dev or stable
    // build following its own feed. Every other channel without pins stays
    // update-disabled.
    if (!expectedChannel || !CODEVALANCHE_DESKTOP_UNPINNED_UPDATE_CHANNELS.has(expectedChannel)) return null
    signerPins = null
  }
  if (authorization) {
    // PRIVATE feed: the authorization header only travels with the full
    // private contract — valid Bearer shape, an explicit cohort, and both
    // signer pins. A partial private configuration stays null (delivery not
    // configured) rather than degrading into an unpinned authenticated feed.
    if (
      !/^Bearer [^\r\n]+$/u.test(authorization)
      || !["canary", "staged", "general"].includes(cohort)
    ) return null
    return {
      feedUrl,
      authorization,
      cohort: cohort as "canary" | "staged" | "general",
      ...(expectedChannel ? { expectedChannel } : {}),
      signerPins,
    }
  }
  // PUBLIC feed: no credential exists, but the publisher identity is still the
  // exact pair embedded and projected by the shell (or, on dev only, none).
  return {
    feedUrl,
    cohort: (["canary", "staged", "general"].includes(cohort) ? cohort : "general") as
      | "canary"
      | "staged"
      | "general",
    ...(expectedChannel ? { expectedChannel } : {}),
    signerPins,
  }
}

/**
 * Decides whether a parsed feed describes an update worth offering.
 * Pure, so the version policy is pinned without any network.
 *
 * Refuses equal AND lower versions: a feed that names an older release is a
 * downgrade, not an update, and accepting it would let a rolled-back or
 * mis-pointed feed walk installs backwards.
 */
export function selectCodevalancheDesktopUpdateCandidate(input: {
  readonly feed: {
    version: string
    commit: string
    channel: string
    downloadUrl: string
    fileName: string
    sizeBytes: number
    sha512?: string
    autoUpdateReady: boolean
    rolloutStage?: "canary" | "staged" | "general"
    signerSubjectSha256?: string
    signerThumbprintSha256?: string
    /** Signed remote kill switch: while set, the release is not delivered to anyone. */
    updatesHalted?: boolean
    /** Signed floor: a client below it must update and skips cohort gating. */
    minimumVersion?: string
    /** Signed gradual rollout; absent = 100 % for everyone, immediately. */
    rollout?: unknown
    /** Signed remote switches (UPF 1.3 and wave 6). */
    remoteFeatures?: unknown
    installerFilesFeed?: unknown
  }
  readonly currentVersion: string
  readonly cohort?: "canary" | "staged" | "general"
  readonly expectedChannel?: CodevalancheDesktopReleaseChannel
  readonly signerPins?: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
  /** This installation's stable random id (never sent anywhere); places it in a rollout. */
  readonly installationId?: string | null
  readonly now?: () => number
}): VerifiedFeedRelease | null {
  const { feed, currentVersion } = input
  if (!input.signerPins && !(input.signerPins === null && input.expectedChannel !== undefined && CODEVALANCHE_DESKTOP_UNPINNED_UPDATE_CHANNELS.has(input.expectedChannel))) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_publisher_pins_required",
      "The installed shell did not provide publisher authority.",
    )
  }
  if (
    input.signerPins
    && (!PUBLISHER_PIN_PATTERN.test(input.signerPins.subjectSha256)
      || !PUBLISHER_PIN_PATTERN.test(input.signerPins.thumbprintSha256))
  ) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_publisher_pins_invalid",
      "Publisher pins must already be canonical lowercase SHA-256 values.",
    )
  }
  // Fail closed on an unknown running version. Guarding only "if we happen to
  // know it" would skip the downgrade check entirely whenever
  // CODEVALANCHE_DESKTOP_CURRENT_VERSION is unset — which is exactly how a downgrade
  // would slip through the guard that exists to stop it.
  if (!currentVersion) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_current_version_unknown",
      "The running version is unknown, so no release can be compared against it.",
    )
  }
  if (feed.updatesHalted !== undefined && typeof feed.updatesHalted !== "boolean") {
    throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", "updatesHalted must be a boolean.")
  }
  if (feed.updatesHalted === true) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_halted_by_publisher",
      "The publisher halted delivery of this release.",
    )
  }
  if (
    feed.minimumVersion !== undefined
    && (typeof feed.minimumVersion !== "string" || !MINIMUM_VERSION_PATTERN.test(feed.minimumVersion))
  ) {
    throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", "minimumVersion is malformed.")
  }
  const rollout = parseCodevalancheDesktopUpdateRollout(feed.rollout)
  if (rollout === null) {
    throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", "rollout is malformed.")
  }
  if (compareCodevalancheDesktopVersions(currentVersion, feed.version) <= 0) {
    return null
  }
  // A client below the signed floor is not left on a version the publisher has
  // declared unsupported just because its cohort is not reached yet.
  const updateRequired = typeof feed.minimumVersion === "string"
    && compareCodevalancheDesktopVersions(currentVersion, feed.minimumVersion) > 0
  if (
    !RELEASE_CHANNELS.has(feed.channel as CodevalancheDesktopReleaseChannel)
    || !COMMIT_PATTERN.test(feed.commit)
    || !FILE_PATTERN.test(feed.fileName)
    || !Number.isSafeInteger(feed.sizeBytes)
    || feed.sizeBytes <= 0
    || typeof feed.sha512 !== "string"
    || !SHA512_PATTERN.test(feed.sha512)
  ) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_feed_invalid",
      "The release identity, artifact size, or SHA-512 contract is malformed.",
    )
  }
  if (input.expectedChannel && feed.channel !== input.expectedChannel) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_channel_mismatch",
      `The ${feed.channel} feed cannot satisfy the authorized ${input.expectedChannel} channel.`,
    )
  }
  if (feed.autoUpdateReady !== true) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_feed_not_ready",
      "The feed does not mark this release as ready for delivery.",
    )
  }
  if (!/^https:\/\//iu.test(feed.downloadUrl)) {
    throw new CodevalancheDesktopUpdateFeedError("update_artifact_url_invalid", "Installer URL must be HTTPS.")
  }
  const rolloutStage = feed.rolloutStage || "general"
  const cohort = input.cohort || "general"
  const eligibleStages = {
    canary: new Set(["canary", "staged", "general"]),
    staged: new Set(["staged", "general"]),
    general: new Set(["general"]),
  } as const
  if (!updateRequired && !eligibleStages[cohort].has(rolloutStage)) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_rollout_not_eligible",
      `The ${rolloutStage} release is not available to the ${cohort} cohort.`,
    )
  }
  if (input.signerPins) {
    if (
      feed.signerSubjectSha256 !== input.signerPins.subjectSha256
      || feed.signerThumbprintSha256 !== input.signerPins.thumbprintSha256
    ) {
      throw new CodevalancheDesktopUpdateFeedError(
        "update_signer_identity_mismatch",
        "The feed signer identity does not match the installed release authority.",
      )
    }
  } else if (feed.channel !== input.expectedChannel || !CODEVALANCHE_DESKTOP_UNPINNED_UPDATE_CHANNELS.has(feed.channel)) {
    // A client without a signer identity may only follow its own dev or stable feed.
    throw new CodevalancheDesktopUpdateFeedError(
      "update_signer_identity_required",
      "An unpinned client can only follow its own dev or stable release channel.",
    )
  }
  // Wave 6 item 2: decided last, after everything that says whether the feed
  // can be believed at all. Not yet this installation's turn reads as "no
  // update" — a normal state, never a failure on screen. A required update
  // (below minimumVersion) is never held back by it.
  if (
    rollout
    && !updateRequired
    && !isCodevalancheDesktopUpdateRolloutRemotelyDisabled({ remoteFeatures: feed.remoteFeatures })
    && !isCodevalancheDesktopUpdateRolloutEligible({
      rollout,
      installationId: input.installationId,
      version: feed.version,
      nowMs: (input.now ?? Date.now)(),
    })
  ) {
    return null
  }
  const restartWhenIdle = remoteFeatureDisabled(feed.remoteFeatures, CODEVALANCHE_DESKTOP_UPDATE_INSTALL_ON_CLOSE_KILL_SWITCH_FEATURE)
  return {
    version: feed.version,
    channel: feed.channel as CodevalancheDesktopReleaseChannel,
    commit: feed.commit,
    fromVersion: currentVersion,
    rolloutStage,
    signerPins: input.signerPins ? { ...input.signerPins } : null,
    artifactUrl: feed.downloadUrl,
    fileName: feed.fileName,
    expectedTotalBytes: feed.sizeBytes > 0 ? feed.sizeBytes : null,
    // Absent means the release published no checksum. Carried through as null so
    // the engine can refuse to promote it rather than anything inventing one.
    sha512: feed.sha512 ?? null,
    ...(updateRequired ? { updateRequired: true } : {}),
    ...(restartWhenIdle ? { restartPolicy: "when-idle" as const } : {}),
    ...(feed.installerFilesFeed ? { installerFilesFeed: feed.installerFilesFeed } : {}),
  }
}

/**
 * Reads the authorized feed document — the ONE feed read in the product, shared
 * by the downloader (which selects a candidate from it) and by the update STATUS
 * badge.
 *
 * F-8 (WORKER2-ACCEPTANCE-E2E-20260903.md, Case 6): the status route ran its own
 * fetch through the `remote_api` door, whose redirect policy defaults to
 * `error`. The shipped dev feed URL is a GitHub `releases/latest/download/…`
 * link, which ALWAYS answers 302, so the badge's read threw `redirect_forbidden`
 * on every dev build, the route swallowed it, and the badge could never report
 * an available update. The downloader was unaffected only because it already
 * read the same URL through `artifact_download`. Two doors on one feed is what
 * let a whole class of failure exist on exactly one of them; there is now one.
 *
 * `artifact_download` is https-only, bounds the hop count at five, independently
 * authorizes and re-pins DNS on every hop, and drops credential headers the
 * moment the origin changes. The byte budget below is enforced here rather than
 * by the class, whose budget is sized for installers.
 */
export async function fetchCodevalancheDesktopUpdateFeedDocument(input: {
  readonly feedUrl: string
  readonly authorization?: string
  readonly signal?: AbortSignal
  readonly feedFetch?: CodevalancheDesktopUpdateFeedFetch
  /** Tests only; production uses the keys compiled into the app. */
  readonly trustedFeedKeys?: readonly string[]
  /**
   * UPF 1.3: the remote kill switch reads this same document and moves only on
   * what the feed's own signature verifier accepts (no second verifier).
   */
  readonly verifyRemoteFeatures?: (document: unknown) => CodevalancheDesktopVerifiedFeed
  readonly remoteKillSwitch?: CodevalancheDesktopRemoteKillSwitchStore
}): Promise<unknown> {
  const document = await fetchCodevalancheDesktopUpdateFeedJson(input)
  observeCodevalancheDesktopRemoteKillSwitchFeed({
    document,
    verify: input.verifyRemoteFeatures ?? ((value) => verifyCodevalancheDesktopUpdateFeedSignature(
      value,
      input.trustedFeedKeys ?? CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
    )),
    ...(input.remoteKillSwitch ? { store: input.remoteKillSwitch } : {}),
  })
  return document
}

async function fetchCodevalancheDesktopUpdateFeedJson(input: {
  readonly feedUrl: string
  readonly authorization?: string
  readonly signal?: AbortSignal
  readonly feedFetch?: CodevalancheDesktopUpdateFeedFetch
}): Promise<unknown> {
  const feedFetch = input.feedFetch ?? defaultFeedFetch
  let response: Response
  try {
    response = await feedFetch(input.feedUrl, {
      redirect: "follow",
      ...(input.signal ? { signal: input.signal } : {}),
      headers: input.authorization ? { Authorization: input.authorization } : undefined,
    })
  } catch (error) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_feed_unreachable",
      error instanceof Error ? error.message : "The update feed could not be reached.",
    )
  }
  if (!response.ok) {
    await discardCodevalancheOutboundResponse(response)
    // A 404 is the feed host saying "nothing is published on this channel yet":
    // the network is fine, so it must not read as a connection failure.
    if (response.status === 404) {
      throw new CodevalancheDesktopUpdateFeedError("update_feed_not_published", "Feed answered HTTP 404.")
    }
    throw new CodevalancheDesktopUpdateFeedError("update_feed_unreachable", `Feed answered HTTP ${response.status}.`)
  }

  const declaredLength = Number(response.headers.get("content-length") ?? Number.NaN)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FEED_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new CodevalancheDesktopUpdateFeedError("update_feed_too_large", "Feed exceeds the update-feed byte budget.")
  }

  const text = await readCodevalancheDesktopUpdateFeedText(response)
  try {
    // A publisher that writes the feed with a UTF-8 BOM is publishing valid JSON
    // text; `JSON.parse` disagrees, and the acceptance run lost a whole control
    // experiment to exactly that. Strip it rather than read it as "no feed".
    return JSON.parse(text.replace(/^\uFEFF/u, ""))
  } catch (error) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_feed_invalid",
      error instanceof Error ? error.message : "Feed is not valid JSON.",
    )
  }
}

/**
 * The `fetchJson` the update STATUS route hands to
 * `buildCodevalancheDesktopUpdateStatusFromRuntimeInput`. Any refusal reads as
 * "no feed" — the status builder then falls back to the release manifest and
 * finally to the environment — so the badge degrades instead of failing, exactly
 * as it did before. A 302 is simply no longer one of the refusals.
 */
export function createCodevalancheDesktopUpdateStatusFeedReader(input: {
  readonly feedFetch?: CodevalancheDesktopUpdateFeedFetch
  readonly timeoutMs?: number
  /** Tests only; production uses the keys compiled into the app. */
  readonly trustedFeedKeys?: readonly string[]
  /**
   * Wave 6 item 2: with these, the badge applies the same signed rollout as
   * the downloader, so an installation whose turn has not come yet is not
   * shown a version it will not be offered.
   */
  readonly currentVersion?: string
  readonly readInstallationId?: () => string | null
  readonly now?: () => number
} = {}): (url: string) => Promise<unknown> {
  return async (url: string) => {
    try {
      const document = await fetchCodevalancheDesktopUpdateFeedDocument({
        feedUrl: url,
        signal: AbortSignal.timeout(input.timeoutMs ?? UPDATE_STATUS_FEED_TIMEOUT_MS),
        ...(input.feedFetch ? { feedFetch: input.feedFetch } : {}),
        ...(input.trustedFeedKeys ? { trustedFeedKeys: input.trustedFeedKeys } : {}),
      })
      // The badge shows the feed's version and download link, so an unsigned or
      // tampered feed is "no feed" here too, and a halted release is not shown.
      const verified = verifyCodevalancheDesktopUpdateFeedSignature(
        document,
        input.trustedFeedKeys ?? CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
      )
      if (!verified.ok || verified.body.updatesHalted === true) return null
      if (!isCodevalancheDesktopUpdateStatusFeedOffered(verified.body, input)) return null
      return verified.body
    } catch {
      return null
    }
  }
}

function isCodevalancheDesktopUpdateStatusFeedOffered(
  body: Record<string, unknown>,
  input: { readonly currentVersion?: string; readonly readInstallationId?: () => string | null; readonly now?: () => number },
): boolean {
  if (body.rollout === undefined || isCodevalancheDesktopUpdateRolloutRemotelyDisabled(body)) return true
  const rollout = parseCodevalancheDesktopUpdateRollout(body.rollout)
  if (!rollout) return false
  const version = typeof body.version === "string" ? body.version : ""
  const currentVersion = input.currentVersion ?? ""
  const required = currentVersion !== ""
    && typeof body.minimumVersion === "string"
    && MINIMUM_VERSION_PATTERN.test(body.minimumVersion)
    && compareCodevalancheDesktopVersions(currentVersion, body.minimumVersion) > 0
  if (required) return true
  return isCodevalancheDesktopUpdateRolloutEligible({
    rollout,
    installationId: readInstallationIdSafely(input.readInstallationId),
    version,
    nowMs: (input.now ?? Date.now)(),
  })
}

/** Fetches the authorized feed through artifact_download and selects a candidate. */
export async function fetchCodevalancheDesktopUpdateCandidate(input: {
  readonly feedUrl: string
  readonly currentVersion: string
  readonly authorization?: string
  readonly cohort?: "canary" | "staged" | "general"
  readonly expectedChannel?: CodevalancheDesktopReleaseChannel
  readonly signerPins: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
  readonly feedFetch?: CodevalancheDesktopUpdateFeedFetch
  /** Tests only; production uses the keys compiled into the app. */
  readonly trustedFeedKeys?: readonly string[]
  /**
   * M2: the persisted newest accepted feed `issuedAt`. A signed feed older than
   * it (or without issuedAt once one was recorded) is a replay and is refused.
   */
  readonly feedHighWater?: {
    read(): string | null
    advance(issuedAt: string): void
  }
  /**
   * Wave 6 item 2: this installation's stable random id. Read only when the
   * signed feed actually carries a rollout, so a feed without one (the
   * default) never even creates it.
   */
  readonly readInstallationId?: () => string | null
  readonly now?: () => number
}): Promise<VerifiedFeedRelease | null> {
  const fetched = await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: input.feedUrl,
    ...(input.authorization ? { authorization: input.authorization } : {}),
    ...(input.feedFetch ? { feedFetch: input.feedFetch } : {}),
    ...(input.trustedFeedKeys ? { trustedFeedKeys: input.trustedFeedKeys } : {}),
  })
  // Nothing in the feed is believed before its signature verifies against the
  // compiled trust: not the version, not the installer URL or digest, not the
  // kill switch or the minimum version.
  const verified = verifyCodevalancheDesktopUpdateFeedSignature(
    fetched,
    input.trustedFeedKeys ?? CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  )
  if (!verified.ok) {
    throw new CodevalancheDesktopUpdateFeedError(verified.code, "The update feed is not signed by a trusted publisher key.")
  }
  const document: Record<string, unknown> = verified.body
  const parsed = parseCodevalancheDesktopUpdateFeed(document)
  if (!parsed.ok) {
    throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", parsed.error)
  }
  const rawIdentity = document && typeof document === "object"
    ? document as { commit?: unknown; channel?: unknown }
    : null
  if (
    rawIdentity?.commit !== parsed.feed.commit
    || rawIdentity?.channel !== parsed.feed.channel
  ) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_feed_invalid",
      "Release commit and channel must already be canonical; delivery cannot admit a sanitized identity.",
    )
  }
  // A trusted signing key can publish multiple channels and installer identities.
  // A feed outside this installation's authority must not move its replay floor.
  if (input.expectedChannel && parsed.feed.channel !== input.expectedChannel) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_channel_mismatch",
      `The ${parsed.feed.channel} feed cannot satisfy the authorized ${input.expectedChannel} channel.`,
    )
  }
  if (input.signerPins && (
    parsed.feed.signerSubjectSha256 !== input.signerPins.subjectSha256
    || parsed.feed.signerThumbprintSha256 !== input.signerPins.thumbprintSha256
  )) {
    throw new CodevalancheDesktopUpdateFeedError(
      "update_signer_identity_mismatch",
      "The feed signer identity does not match the installed release authority.",
    )
  }
  if (input.feedHighWater) {
    const issuedAt = document.issuedAt
    const issuedAtMs = typeof issuedAt === "string"
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(issuedAt)
      ? Date.parse(issuedAt)
      : Number.NaN
    if (issuedAt !== undefined && Number.isNaN(issuedAtMs)) {
      throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", "issuedAt is malformed.")
    }
    let highWater: string | null
    try {
      highWater = input.feedHighWater.read()
    } catch {
      throw new CodevalancheDesktopUpdateFeedError("update_feed_invalid", "The recorded newest feed time is unreadable.")
    }
    if (highWater !== null && (issuedAt === undefined || issuedAtMs < Date.parse(highWater))) {
      throw new CodevalancheDesktopUpdateFeedError(
        "update_feed_invalid",
        "The signed feed is older than the newest feed this installation already accepted (replay).",
      )
    }
    // Advanced BEFORE the halt/rollout/version decision: a halted feed is an
    // accepted feed, and every older one must stay refused after it.
    if (typeof issuedAt === "string" && (highWater === null || issuedAtMs > Date.parse(highWater))) {
      input.feedHighWater.advance(issuedAt)
    }
  }
  return selectCodevalancheDesktopUpdateCandidate({
    feed: {
      ...parsed.feed,
      ...(document.updatesHalted !== undefined ? { updatesHalted: document.updatesHalted as boolean } : {}),
      ...(document.minimumVersion !== undefined ? { minimumVersion: document.minimumVersion as string } : {}),
      ...(document.rollout !== undefined ? { rollout: document.rollout } : {}),
      ...(document.remoteFeatures !== undefined ? { remoteFeatures: document.remoteFeatures } : {}),
      ...(document.installerFiles !== undefined ? { installerFilesFeed: fetched } : {}),
    },
    currentVersion: input.currentVersion,
    cohort: input.cohort,
    expectedChannel: input.expectedChannel,
    signerPins: input.signerPins,
    installationId: document.rollout !== undefined ? readInstallationIdSafely(input.readInstallationId) : null,
    ...(input.now ? { now: input.now } : {}),
  })
}

function readInstallationIdSafely(read: (() => string | null) | undefined): string | null {
  try {
    return read?.() ?? null
  } catch {
    return null
  }
}

function normalizeReleaseChannel(value: string | undefined): CodevalancheDesktopReleaseChannel | null {
  const channel = String(value || "").trim().toLowerCase() as CodevalancheDesktopReleaseChannel
  return RELEASE_CHANNELS.has(channel) ? channel : null
}

function releaseChannelFromFeedUrl(feedUrl: string): CodevalancheDesktopReleaseChannel | null {
  try {
    const fileName = new URL(feedUrl).pathname.split("/").pop()?.toLowerCase() || ""
    const match = fileName.match(/(?:^|[-_.])(dev|alpha|beta|latest|stable)\.json$/u)
    return normalizeReleaseChannel(match?.[1])
  } catch {
    return null
  }
}

async function readCodevalancheDesktopUpdateFeedText(response: Response): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > MAX_FEED_BYTES) {
      // Enforce the budget on the stream too: a feed without Content-Length must
      // not be able to stream an unbounded body into memory.
      await reader.cancel("Feed exceeded its byte budget.").catch(() => undefined)
      throw new CodevalancheDesktopUpdateFeedError("update_feed_too_large", "Feed exceeds the update-feed byte budget.")
    }
    chunks.push(next.value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")
}
