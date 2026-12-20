/**
 * codevalancheDesktopCliUpdateAvailability.ts
 *
 * "Is the installed CLI older than the latest version published by an
 * authoritative observation channel?"
 *
 * THE RULE THIS INHERITS. `codevalancheDesktopCliVersionPolicy.ts` refuses to assert
 * a minimum version without a real authority, because telling a user to upgrade
 * a perfectly working CLI is the most damaging direction to be wrong in. The
 * same rule governs here, with one difference: this module does not ask whether
 * a version is *supported*, it asks whether a *newer one exists on a declared
 * release channel*. The harness SPI owns that evidence and separately declares
 * the update strategy. This module never
 * turns observation into process authority.
 *
 * Consequences, all deliberate:
 *   - A CLI with no authoritative observation channel produces `unknown`.
 *   - An unreadable installed version produces `unknown`. "I could not read
 *     your version" is not evidence that you are behind.
 *   - An unreachable channel produces `unknown`. Being offline is not news
 *     about your CLI.
 *   - An installed version NEWER than the channel's latest is `up_to_date`. A
 *     user on a prerelease must not be nagged to move backwards.
 *
 * PURE module: no I/O, no `node:` imports. The network half lives in
 * the harness registry so this file stays testable and
 * importable from the renderer.
 */

import {
  buildCodevalancheDesktopCliUnavailableUpdateRoute,
  CODEVALANCHE_DESKTOP_CLI_IDS,
  verifyCodevalancheDesktopCliUpdateRouteDerivation,
  type CodevalancheDesktopCliId,
  type CodevalancheDesktopCliUpdateRoute,
} from "./codevalancheDesktopCliQualification.ts"

export const CODEVALANCHE_DESKTOP_CLI_UPDATE_UNKNOWN_REASONS = [
  /** No authoritative observation channel is declared for this CLI. */
  "no_release_channel",
  /** The CLI is not installed; this module answers about updates, not installs. */
  "not_installed",
  /** Nothing version-shaped could be read from the installed executable. */
  "installed_version_unreadable",
  /** The channel could not be reached, or answered with nothing usable. */
  "channel_unavailable",
  /** Two versions were present but not comparable to each other. */
  "versions_not_comparable",
] as const

export type CodevalancheDesktopCliUpdateUnknownReason =
  typeof CODEVALANCHE_DESKTOP_CLI_UPDATE_UNKNOWN_REASONS[number]

export const CODEVALANCHE_DESKTOP_CLI_UPDATE_UNKNOWN_MESSAGES: Readonly<
  Record<CodevalancheDesktopCliUpdateUnknownReason, string>
> = {
  no_release_channel: "Codevalanche does not install updates for this CLI, so it cannot tell you whether one exists.",
  not_installed: "This CLI is not installed on this machine.",
  installed_version_unreadable: "Codevalanche could not read a version from the installed executable.",
  channel_unavailable: "Codevalanche could not reach the release channel to ask for the latest version.",
  versions_not_comparable: "The installed and published versions cannot be compared.",
}

export type CodevalancheDesktopCliUpdateAvailability =
  | {
    readonly kind: "update_available"
    readonly installedVersion: string
    readonly latestVersion: string
    /** Names the authority that published the observed latest version. */
    readonly channel: string
  }
  | {
    readonly kind: "up_to_date"
    readonly installedVersion: string
    readonly latestVersion: string
    readonly channel: string
  }
  | {
    readonly kind: "unknown"
    readonly reason: CodevalancheDesktopCliUpdateUnknownReason
    readonly detail: string
  }

/**
 * Orders two version strings.
 *
 * Returns a negative number when `left` is older, positive when newer, 0 when
 * equal, and NULL when the two cannot be ordered — which is a real outcome, not
 * a failure to try. A date-stamped build and a semver string are both valid
 * version strings and neither is "older" than the other.
 *
 * Prerelease handling follows semver's shape rather than its full grammar: a
 * version carrying a `-suffix` sorts BELOW the same numeric release, so 2.1.0
 * beats 2.1.0-beta.3, and two prereleases of the same release compare by their
 * suffix text. That is enough to answer "should this user be told to update",
 * and refusing to answer is always available when it is not.
 */
export function compareCodevalancheDesktopCliVersions(
  left: string,
  right: string,
): number | null {
  const parsedLeft = parseComparableVersion(left)
  const parsedRight = parseComparableVersion(right)
  if (!parsedLeft || !parsedRight) return null
  if (parsedLeft.release.length !== parsedRight.release.length) {
    // Different shapes (1.2 vs 1.2.3) are still comparable: the missing
    // segments are zero, which is how every package manager reads them.
    const length = Math.max(parsedLeft.release.length, parsedRight.release.length)
    while (parsedLeft.release.length < length) parsedLeft.release.push(0)
    while (parsedRight.release.length < length) parsedRight.release.push(0)
  }
  for (let index = 0; index < parsedLeft.release.length; index += 1) {
    const difference = (parsedLeft.release[index] ?? 0) - (parsedRight.release[index] ?? 0)
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  if (parsedLeft.prerelease === parsedRight.prerelease) return 0
  // A release outranks any prerelease of the same numbers.
  if (parsedLeft.prerelease === null) return 1
  if (parsedRight.prerelease === null) return -1
  return parsedLeft.prerelease < parsedRight.prerelease ? -1 : 1
}

function parseComparableVersion(
  value: string,
): { release: number[]; prerelease: string | null } | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim().replace(/^v/iu, "")
  if (!trimmed || trimmed.length > 128) return null
  // Build metadata (`+sha`) never affects precedence.
  const withoutBuild = trimmed.split("+")[0] ?? ""
  const separatorIndex = withoutBuild.indexOf("-")
  const releaseText = separatorIndex === -1 ? withoutBuild : withoutBuild.slice(0, separatorIndex)
  const prerelease = separatorIndex === -1 ? null : withoutBuild.slice(separatorIndex + 1)
  const segments = releaseText.split(".")
  if (segments.length === 0 || segments.length > 4) return null
  const release: number[] = []
  for (const segment of segments) {
    if (!/^\d{1,10}$/u.test(segment)) return null
    release.push(Number(segment))
  }
  if (prerelease !== null && prerelease.length === 0) return null
  return { release, prerelease }
}

/**
 * The verdict. Every "no" is a named reason rather than a silent false, so the
 * UI can stay quiet for the right cause and Settings can explain it.
 */
export function resolveCodevalancheDesktopCliUpdateAvailability(input: {
  readonly cliId: CodevalancheDesktopCliId
  readonly installed: boolean
  readonly installedVersion: string | null
  /** Null when Codevalanche has no authoritative observation channel for this CLI. */
  readonly channel: string | null
  /** Null when the channel could not be reached or answered unusably. */
  readonly latestVersion: string | null
}): CodevalancheDesktopCliUpdateAvailability {
  if (!input.channel) return unknown("no_release_channel")
  if (!input.installed) return unknown("not_installed")
  const installedVersion = input.installedVersion?.trim() || ""
  if (!installedVersion) return unknown("installed_version_unreadable")
  const latestVersion = input.latestVersion?.trim() || ""
  if (!latestVersion) return unknown("channel_unavailable")

  const order = compareCodevalancheDesktopCliVersions(installedVersion, latestVersion)
  if (order === null) return unknown("versions_not_comparable")
  if (order < 0) {
    return { kind: "update_available", installedVersion, latestVersion, channel: input.channel }
  }
  return { kind: "up_to_date", installedVersion, latestVersion, channel: input.channel }
}

function unknown(
  reason: CodevalancheDesktopCliUpdateUnknownReason,
): CodevalancheDesktopCliUpdateAvailability {
  return { kind: "unknown", reason, detail: CODEVALANCHE_DESKTOP_CLI_UPDATE_UNKNOWN_MESSAGES[reason] }
}

/* -------------------------------------------------------------------------
 * The wire contract.
 *
 * Declared in this pure module so the renderer can type the response without
 * importing anything that spawns a process or opens a socket.
 * ---------------------------------------------------------------------- */

export const CODEVALANCHE_DESKTOP_CLI_UPDATES_SCHEMA = "codevalanche.desktop.cli-updates@2"
export type CodevalancheDesktopCliRecommendation = {
 readonly source:"bundled"|"manifest"|"native"
 readonly status:"missing"|"accepted"|"expired"|"unavailable"
 readonly revision:number|null;readonly generatedAt:string|null;readonly expiresAt:string|null
 readonly canActivate:boolean;readonly minAppVersion:string|null;readonly errorCode:string|null
}
export function readCodevalancheDesktopCliRecommendation(value:unknown):CodevalancheDesktopCliRecommendation|null {
 if(!isRecord(value)||!["bundled","manifest","native"].includes(String(value.source))||!["missing","accepted","expired","unavailable"].includes(String(value.status))||typeof value.canActivate!=="boolean")return null
 if(value.revision!==null&&(!Number.isSafeInteger(value.revision)||(value.revision as number)<1))return null
 for(const key of ["generatedAt","expiresAt","minAppVersion","errorCode"])if(value[key]!==null&&typeof value[key]!=="string")return null
 // `previousVersion` fed the CLI revert (removed 11 Oct 2026); a cached row that still has it reads without it.
 const {previousVersion:_retired,...recommendation}=value
 return recommendation as unknown as CodevalancheDesktopCliRecommendation
}

export type CodevalancheDesktopCliUpdateRow = {
  readonly cliId: CodevalancheDesktopCliId
  readonly label: string
  readonly availability: CodevalancheDesktopCliUpdateAvailability
  /** Exact build-qualified npm version this host can install; distinct from observed latest. */
  readonly qualifiedTarget?: string | null
  /** True only when the selected npm executable is older than that exact target. */
  readonly installableNewer?: boolean
  readonly recommendation?:CodevalancheDesktopCliRecommendation|null
  /** Provider-specific authority bound to the exact runtime-selected executable. */
  readonly updateRoute: CodevalancheDesktopCliUpdateRoute
  /**
   * Backward-compatible projection of `updateRoute`; never a second ownership
   * decision. The renderer consumes `updateRoute.kind` directly.
   */
  readonly updateRunnable: boolean
}

export type CodevalancheDesktopCliUpdateReport = {
  readonly schema: typeof CODEVALANCHE_DESKTOP_CLI_UPDATES_SCHEMA
  readonly platform: string
  readonly checkedAt: string
  readonly clis: readonly CodevalancheDesktopCliUpdateRow[]
}

export function readCodevalancheDesktopCliUpdateReport(
  value: unknown,
): CodevalancheDesktopCliUpdateReport | null {
  if (!isRecord(value)
    || (value.schema !== "codevalanche.desktop.cli-updates@1"
      && value.schema !== CODEVALANCHE_DESKTOP_CLI_UPDATES_SCHEMA)
    || typeof value.platform !== "string"
    || typeof value.checkedAt !== "string"
    || !Array.isArray(value.clis)) return null
  const legacy = value.schema === "codevalanche.desktop.cli-updates@1"
  const clis: CodevalancheDesktopCliUpdateRow[] = []
  for (const row of value.clis) {
    if (!isRecord(row)
      || !(CODEVALANCHE_DESKTOP_CLI_IDS as readonly unknown[]).includes(row.cliId)
      || typeof row.label !== "string"
      || !isCodevalancheDesktopCliUpdateAvailability(row.availability)) return null
    const installedVersion = row.availability.kind === "unknown" ? null : row.availability.installedVersion
    const updateRoute = legacy
      ? buildCodevalancheDesktopCliUnavailableUpdateRoute({
        cliId: row.cliId as CodevalancheDesktopCliId,
        executablePath: null,
        detectedVersion: installedVersion,
        reason: "legacy_unverified",
        detail: "Legacy update availability did not carry canonical executable ownership evidence.",
      })
      : verifyCodevalancheDesktopCliUpdateRouteDerivation(row.updateRoute)
        ? row.updateRoute
        : null
    if (!updateRoute) return null
    clis.push({
      cliId: row.cliId as CodevalancheDesktopCliId,
      label: row.label,
      availability: row.availability,
      qualifiedTarget: typeof row.qualifiedTarget === "string" ? row.qualifiedTarget : null,
      installableNewer: row.installableNewer === true && typeof row.qualifiedTarget === "string",
      ...(row.recommendation!==undefined?{recommendation:readCodevalancheDesktopCliRecommendation(row.recommendation)}:{}),
      updateRoute,
      updateRunnable: legacy ? false : updateRoute.kind !== "unavailable",
    })
  }
  return {
    schema: CODEVALANCHE_DESKTOP_CLI_UPDATES_SCHEMA,
    platform: value.platform,
    checkedAt: value.checkedAt,
    clis,
  }
}

function isCodevalancheDesktopCliUpdateAvailability(
  value: unknown,
): value is CodevalancheDesktopCliUpdateAvailability {
  if (!isRecord(value) || typeof value.kind !== "string") return false
  if (value.kind === "unknown") {
    return typeof value.reason === "string" && typeof value.detail === "string"
  }
  return (value.kind === "update_available" || value.kind === "up_to_date")
    && typeof value.installedVersion === "string"
    && typeof value.latestVersion === "string"
    && typeof value.channel === "string"
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}
