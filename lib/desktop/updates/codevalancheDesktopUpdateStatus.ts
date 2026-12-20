export type CodevalancheDesktopUpdateStatus = {
  appName: string
  currentVersion: string
  buildLabel?: string
  latestVersion: string
  currentCommit: string
  latestCommit: string
  updateSource: string
  releasesUrl: string
  downloadUrl?: string
  available: boolean
  autoUpdateEnabled: boolean
  status: "up_to_date" | "update_available" | "manual_check_only"
}

export type CodevalancheDesktopUpdateStatusInput = {
  appName?: string
  currentVersion?: string
  buildLabel?: string
  latestVersion?: string
  currentCommit?: string
  latestCommit?: string
  updateSource?: string
  releasesUrl?: string
  downloadUrl?: string
  forceAvailable?: boolean
  autoUpdateEnabled?: boolean
}

export type CodevalancheDesktopUpdateRuntimeInput = {
  env: Record<string, string | undefined>
  readTextFile?: (filePath: string) => string | null | undefined
  fetchJson?: (url: string) => Promise<unknown> | unknown
}

export type CodevalancheDesktopReleaseManifest = {
  appName: string
  version: string
  commit: string
  channel: string
  generatedAt: string
  updateSource: string
  releasesUrl: string
  autoUpdateReady: boolean
  installer: {
    fileName: string
    path: string
    sizeBytes: number
    sha512?: string
  }
  blockMap?: {
    fileName: string
    path: string
    sizeBytes: number
  }
  latestYml?: {
    fileName: string
    path: string
    sizeBytes: number
  }
}

export type CodevalancheDesktopUpdateFeed = {
  appName?: string
  version: string
  commit?: string
  channel?: string
  generatedAt?: string
  releasedAt?: string
  updateSource?: string
  releasesUrl?: string
  autoUpdateReady?: boolean
  rolloutStage?: "canary" | "staged" | "general"
  signerSubjectSha256?: string
  signerThumbprintSha256?: string
  files?: Array<{
    fileName?: string
    url?: string
    path?: string
    sizeBytes?: number
    sha512?: string
  }>
  installer?: {
    fileName?: string
    url?: string
    path?: string
    sizeBytes?: number
    sha512?: string
  }
}

export type CodevalancheDesktopParsedUpdateFeed = {
  appName: string
  version: string
  commit: string
  channel: string
  generatedAt: string
  updateSource: string
  releasesUrl: string
  autoUpdateReady: boolean
  rolloutStage: "canary" | "staged" | "general"
  signerSubjectSha256: string
  signerThumbprintSha256: string
  downloadUrl: string
  fileName: string
  sizeBytes: number
  sha512?: string
}

export function compareCodevalancheDesktopVersions(currentVersion: string, latestVersion: string): number {
  const currentRelease = parseDesktopSemver(currentVersion)
  const latestRelease = parseDesktopSemver(latestVersion)
  if (currentRelease && latestRelease) {
    for (let index = 0; index < 3; index++) {
      const difference = compareDesktopNumericIdentifier(currentRelease.core[index], latestRelease.core[index])
      if (difference) return difference
    }
    const current = currentRelease.prerelease, latest = latestRelease.prerelease
    if (current === null || latest === null) return current === latest ? 0 : current === null ? -1 : 1
    for (let index = 0; index < Math.max(current.length, latest.length); index++) {
      const left = current[index], right = latest[index]
      if (left === undefined || right === undefined) return left === undefined ? 1 : -1
      if (left === right) continue
      const leftNumeric = /^[0-9]+$/u.test(left), rightNumeric = /^[0-9]+$/u.test(right)
      if (leftNumeric && rightNumeric) return compareDesktopNumericIdentifier(left, right)
      if (leftNumeric !== rightNumeric) return leftNumeric ? 1 : -1
      return right > left ? 1 : -1
    }
    return 0
  }
  const currentParts = normalizeCodevalancheDesktopVersion(currentVersion)
  const latestParts = normalizeCodevalancheDesktopVersion(latestVersion)
  const length = Math.max(currentParts.length, latestParts.length)

  for (let index = 0; index < length; index++) {
    const current = currentParts[index] || 0
    const latest = latestParts[index] || 0
    if (latest > current) return 1
    if (latest < current) return -1
  }

  return 0
}

function compareDesktopNumericIdentifier(current: string, latest: string): number {
  const left = BigInt(current), right = BigInt(latest)
  return right > left ? 1 : right < left ? -1 : 0
}

function parseDesktopSemver(version: string): { core: string[]; prerelease: string[] | null } | null {
  let label = normalizeVersionLabel(version)
  // Historical dev stamps keep their existing date/time ordering below.
  if (/^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]{8}-[0-9]{6}-[0-9a-f]+$/iu.test(label)) return null
  // These are packaged artifact identities, rather than SemVer prereleases.
  label = label.replace(/^([0-9]+\.[0-9]+\.[0-9]+)-(?:stable|test|dev)-[0-9a-f]{7,40}(?=\+|$)/iu, "$1")
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(label)
  if (!match) return null
  const prerelease = match[4]?.split(".") ?? null
  if (prerelease?.some(part => /^[0-9]+$/u.test(part) && part.length > 1 && part.startsWith("0"))) return null
  return { core: match.slice(1, 4), prerelease }
}

/**
 * The release number of a running build (owner 20 Oct 2026: simple numbering
 * from 1.0.0, always three plain numbers). A packaged build reports its
 * artifact version, `<x.y.z>-<channel>-<sha>`, so the update feed can tell
 * builds apart; what people read (About, What's New) and what a signed app
 * floor (`minAppVersion`) is compared with is the plain `x.y.z`. The build
 * label is not a semver prerelease: read as one, 1.0.0-stable-<sha> would rank
 * BELOW 1.0.0 and a 1.0.0 floor would refuse the 1.0.0 app.
 */
export function readCodevalancheDesktopReleaseVersion(version: string): string {
  const label = String(version || "").trim()
  const match = /^v?(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(label)
  return match?.[1] ?? label
}

/**
 * What About shows (owner 13 Nov 2026): a test build between two public
 * releases carries a fourth number, kept as SemVer build metadata
 * (`1.1.69-stable-<sha>+1`), and is written `1.1.69.1`. A public build reads
 * as its release number. Comparisons keep using the release number.
 */
export function readCodevalancheDesktopDisplayVersion(version: string): string {
  const label = String(version || "").trim()
  const build = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+([1-9][0-9]{0,4})$/u.exec(label)?.[1]
  const release = readCodevalancheDesktopReleaseVersion(label)
  return build ? `${release}.${build}` : release
}

export function buildCodevalancheDesktopUpdateStatus(input: CodevalancheDesktopUpdateStatusInput = {}): CodevalancheDesktopUpdateStatus {
  const currentVersion = normalizeVersionLabel(input.currentVersion || "0.1.0")
  const buildLabel = sanitizeBuildLabel(input.buildLabel)
  const latestVersion = normalizeVersionLabel(input.latestVersion || currentVersion)
  const currentCommit = input.currentCommit || "unknown"
  const latestCommit = input.latestCommit || currentCommit
  const forceAvailable = input.forceAvailable === true
  const hasComparableCommits = currentCommit !== "unknown" && latestCommit !== "unknown"
  const versionDifference = compareCodevalancheDesktopVersions(currentVersion, latestVersion)
  const available =
    forceAvailable ||
    versionDifference > 0 ||
    (versionDifference === 0 && hasComparableCommits && latestCommit !== currentCommit)
  const autoUpdateEnabled = false

  return {
    appName: input.appName || "Codevalanche",
    currentVersion,
    ...(buildLabel ? { buildLabel } : {}),
    latestVersion,
    currentCommit,
    latestCommit,
    updateSource: input.updateSource || "manual-release",
    releasesUrl: input.releasesUrl || "not-configured",
    downloadUrl: input.downloadUrl,
    available,
    autoUpdateEnabled,
    status: available ? "update_available" : autoUpdateEnabled ? "up_to_date" : "manual_check_only",
  }
}

export function buildCodevalancheDesktopUpdateStatusFromEnv(env: Record<string, string | undefined>): CodevalancheDesktopUpdateStatus {
  return buildCodevalancheDesktopUpdateStatus({
    appName: env.CODEVALANCHE_DESKTOP_APP_NAME,
    currentVersion: env.CODEVALANCHE_DESKTOP_CURRENT_VERSION || env.npm_package_version,
    buildLabel: env.CODEVALANCHE_DESKTOP_BUILD_LABEL,
    latestVersion: env.CODEVALANCHE_DESKTOP_LATEST_VERSION || env.CODEVALANCHE_DESKTOP_UPDATE_AVAILABLE_VERSION,
    currentCommit: env.CODEVALANCHE_DESKTOP_COMMIT || env.GIT_COMMIT || env.VERCEL_GIT_COMMIT_SHA,
    latestCommit: env.CODEVALANCHE_DESKTOP_LATEST_COMMIT,
    updateSource: env.CODEVALANCHE_DESKTOP_UPDATE_SOURCE,
    releasesUrl: env.CODEVALANCHE_DESKTOP_RELEASES_URL,
    forceAvailable: env.CODEVALANCHE_DESKTOP_UPDATE_AVAILABLE === "1",
    autoUpdateEnabled: env.CODEVALANCHE_DESKTOP_AUTO_UPDATE_ENABLED === "1",
  })
}

export async function buildCodevalancheDesktopUpdateStatusFromRuntimeInput(
  input: CodevalancheDesktopUpdateRuntimeInput,
): Promise<CodevalancheDesktopUpdateStatus> {
  const currentVersion = input.env.CODEVALANCHE_DESKTOP_CURRENT_VERSION || input.env.npm_package_version
  const currentBuildLabel = input.env.CODEVALANCHE_DESKTOP_BUILD_LABEL
  const currentCommit = input.env.CODEVALANCHE_DESKTOP_COMMIT || input.env.GIT_COMMIT || input.env.VERCEL_GIT_COMMIT_SHA
  const feedInput = await readCodevalancheDesktopUpdateFeedInput(input)
  const parsedFeed = feedInput ? parseCodevalancheDesktopUpdateFeed(feedInput) : null

  if (parsedFeed?.ok) {
    return sanitizeCodevalancheDesktopUpdateStatus(buildCodevalancheDesktopUpdateStatusFromFeed({
      currentVersion,
      currentBuildLabel,
      currentCommit,
      feed: parsedFeed.feed,
    }))
  }

  const manifestInput = readCodevalancheDesktopUpdateManifestInput(input)
  const parsedManifest = manifestInput ? parseCodevalancheDesktopReleaseManifest(manifestInput) : null

  if (parsedManifest?.ok) {
    return sanitizeCodevalancheDesktopUpdateStatus(buildCodevalancheDesktopUpdateStatusFromManifest({
      currentVersion,
      currentBuildLabel,
      currentCommit,
      manifest: parsedManifest.manifest,
    }))
  }

  return sanitizeCodevalancheDesktopUpdateStatus(buildCodevalancheDesktopUpdateStatusFromEnv(input.env))
}

export function parseCodevalancheDesktopReleaseManifest(input: unknown) {
  if (!input || typeof input !== "object") {
    return { ok: false as const, error: "manifest_not_object" }
  }
  const manifest = input as Partial<CodevalancheDesktopReleaseManifest>
  const installer = manifest.installer
  const errors: string[] = []

  if (!manifest.appName) errors.push("missing_appName")
  if (!manifest.version) errors.push("missing_version")
  if (!manifest.commit) errors.push("missing_commit")
  if (!manifest.channel) errors.push("missing_channel")
  if (!manifest.generatedAt) errors.push("missing_generatedAt")
  if (!manifest.updateSource) errors.push("missing_updateSource")
  if (!manifest.releasesUrl) errors.push("missing_releasesUrl")
  if (typeof manifest.autoUpdateReady !== "boolean") errors.push("missing_autoUpdateReady")
  if (!installer || typeof installer !== "object") {
    errors.push("missing_installer")
  } else {
    if (!installer.fileName) errors.push("missing_installer_fileName")
    if (!installer.path) errors.push("missing_installer_path")
    if (typeof installer.sizeBytes !== "number" || installer.sizeBytes <= 0) {
      errors.push("invalid_installer_sizeBytes")
    }
  }

  if (errors.length > 0) {
    return { ok: false as const, error: errors.join(",") }
  }

  return {
    ok: true as const,
    manifest: {
      appName: String(manifest.appName),
      version: normalizeVersionLabel(String(manifest.version)),
      commit: sanitizeCommitLabel(String(manifest.commit)),
      channel: String(manifest.channel),
      generatedAt: String(manifest.generatedAt),
      updateSource: String(manifest.updateSource),
      releasesUrl: String(manifest.releasesUrl),
      autoUpdateReady: manifest.autoUpdateReady === true,
      installer: {
        fileName: String(installer!.fileName),
        path: String(installer!.path),
        sizeBytes: Number(installer!.sizeBytes),
        sha512: installer!.sha512 ? String(installer!.sha512) : undefined,
      },
      blockMap: manifest.blockMap,
      latestYml: manifest.latestYml,
    } satisfies CodevalancheDesktopReleaseManifest,
  }
}

export function parseCodevalancheDesktopUpdateFeed(input: unknown) {
  if (!input || typeof input !== "object") {
    return { ok: false as const, error: "feed_not_object" }
  }

  const feed = input as Partial<CodevalancheDesktopUpdateFeed>
  const firstFile = Array.isArray(feed.files) ? feed.files.find((file) => file && typeof file === "object") : undefined
  const installer = feed.installer || firstFile
  const downloadUrl = sanitizeUpdateUrl(installer?.url || installer?.path || feed.releasesUrl)
  const errors: string[] = []
  const rolloutStage = feed.rolloutStage || "general"

  if (!feed.version) errors.push("missing_version")
  if (!downloadUrl) errors.push("missing_download_url")
  if (!["canary", "staged", "general"].includes(rolloutStage)) errors.push("invalid_rollout_stage")

  if (errors.length > 0) {
    return { ok: false as const, error: errors.join(",") }
  }

  const normalizedDownloadUrl = downloadUrl as string
  let fileName: string
  try {
    fileName = installer?.fileName ? String(installer.fileName) : fileNameFromUpdateUrl(normalizedDownloadUrl)
  } catch {
    return { ok: false as const, error: "invalid_installer_file_name" }
  }

  return {
    ok: true as const,
    feed: {
      appName: feed.appName ? String(feed.appName) : "Codevalanche",
      version: normalizeVersionLabel(String(feed.version)),
      commit: feed.commit ? sanitizeCommitLabel(String(feed.commit)) : "unknown",
      channel: feed.channel ? String(feed.channel) : "dev",
      generatedAt: feed.generatedAt || feed.releasedAt ? String(feed.generatedAt || feed.releasedAt) : "",
      updateSource: feed.updateSource ? String(feed.updateSource) : "update-feed",
      releasesUrl: sanitizeUpdateUrl(feed.releasesUrl || normalizedDownloadUrl) || "not-configured",
      autoUpdateReady: feed.autoUpdateReady === true,
      rolloutStage,
      signerSubjectSha256: String(feed.signerSubjectSha256 || "").trim().toLowerCase(),
      signerThumbprintSha256: String(feed.signerThumbprintSha256 || "").trim().toLowerCase(),
      downloadUrl: normalizedDownloadUrl,
      fileName,
      sizeBytes: typeof installer?.sizeBytes === "number" ? installer.sizeBytes : 0,
      sha512: installer?.sha512 ? String(installer.sha512) : undefined,
    } satisfies CodevalancheDesktopParsedUpdateFeed,
  }
}

export function buildCodevalancheDesktopUpdateStatusFromManifest(input: {
  currentVersion?: string
  currentBuildLabel?: string
  currentCommit?: string
  manifest: CodevalancheDesktopReleaseManifest
}): CodevalancheDesktopUpdateStatus {
  return buildCodevalancheDesktopUpdateStatus({
    appName: input.manifest.appName,
    currentVersion: input.currentVersion,
    buildLabel: input.currentBuildLabel,
    latestVersion: input.manifest.version,
    currentCommit: input.currentCommit,
    latestCommit: input.manifest.commit,
    updateSource: input.manifest.updateSource,
    releasesUrl: input.manifest.releasesUrl || input.manifest.installer.path,
    autoUpdateEnabled: input.manifest.autoUpdateReady,
  })
}

export function buildCodevalancheDesktopUpdateStatusFromFeed(input: {
  currentVersion?: string
  currentBuildLabel?: string
  currentCommit?: string
  feed: CodevalancheDesktopParsedUpdateFeed
}): CodevalancheDesktopUpdateStatus {
  return buildCodevalancheDesktopUpdateStatus({
    appName: input.feed.appName,
    currentVersion: input.currentVersion,
    buildLabel: input.currentBuildLabel,
    latestVersion: input.feed.version,
    currentCommit: input.currentCommit,
    latestCommit: input.feed.commit,
    updateSource: input.feed.updateSource,
    releasesUrl: input.feed.releasesUrl || input.feed.downloadUrl,
    downloadUrl: input.feed.downloadUrl,
    autoUpdateEnabled: input.feed.autoUpdateReady,
  })
}

export function sanitizeCodevalancheDesktopUpdateStatus(status: CodevalancheDesktopUpdateStatus): CodevalancheDesktopUpdateStatus {
  const buildLabel = sanitizeBuildLabel(status.buildLabel)
  return {
    appName: status.appName,
    currentVersion: status.currentVersion,
    ...(buildLabel ? { buildLabel } : {}),
    latestVersion: status.latestVersion,
    currentCommit: sanitizeCommitLabel(status.currentCommit),
    latestCommit: sanitizeCommitLabel(status.latestCommit),
    updateSource: status.updateSource,
    releasesUrl: status.releasesUrl,
    downloadUrl: status.downloadUrl,
    available: status.available,
    autoUpdateEnabled: status.autoUpdateEnabled,
    status: status.status,
  }
}

function normalizeCodevalancheDesktopVersion(version: string): number[] {
  return normalizeVersionLabel(version)
    .split(".")
    .map((part) => {
      // A dev build label is `0.2.0-dev.20260901-211107-<sha>`: every dev
      // build shares `0.2.0`, and only the date-time stamp tells them apart.
      // Fold the leading all-digit dash groups of a part into one number
      // (`20260901-211107-827a…` → 20260901211107) so a later build compares
      // greater and the dev channel can offer it. Ordinary parts are unchanged.
      //
      // AT MOST TWO GROUPS, and that bound is the fix for a real hazard: the
      // fold used to stop only at a group carrying letters, so a commit suffix
      // that happens to be ALL DIGITS -- roughly one twelve-hex sha in 150 --
      // was folded in too, and the resulting number swamped the date. A build
      // stamped 20260101 with an all-digit sha compared GREATER than one from
      // September, which on the dev channel means either a phantom update or a
      // real one that is never offered. The stamp is exactly two groups (date,
      // time); nothing after them is ordering information.
      const digitGroups: string[] = []
      for (const group of part.split("-")) {
        if (digitGroups.length >= 2 || !/^[0-9]+$/u.test(group)) break
        digitGroups.push(group)
      }
      const folded = digitGroups.join("")
      const parsed = Number.parseInt(folded || part.replace(/[^0-9].*$/, ""), 10)
      return Number.isFinite(parsed) ? parsed : 0
    })
}

function normalizeVersionLabel(version: string): string {
  return String(version || "0.0.0").trim().replace(/^v/i, "") || "0.0.0"
}

function sanitizeCommitLabel(value: string): string {
  const safe = String(value || "unknown").trim()
  if (safe === "unknown") return safe
  return safe.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 40) || "unknown"
}

function sanitizeBuildLabel(value: string | undefined): string | undefined {
  const safe = String(value || "").trim()
  if (!safe) return undefined
  return safe.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 96) || undefined
}

async function readCodevalancheDesktopUpdateFeedInput(input: CodevalancheDesktopUpdateRuntimeInput): Promise<unknown> {
  if (input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON) {
    return parseJsonOrNull(input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON)
  }

  if (input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH && input.readTextFile) {
    return parseJsonOrNull(input.readTextFile(input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH))
  }

  if (input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_URL && input.fetchJson) {
    try {
      return await input.fetchJson(input.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_URL)
    } catch {
      return null
    }
  }

  return null
}

function readCodevalancheDesktopUpdateManifestInput(input: CodevalancheDesktopUpdateRuntimeInput): unknown {
  if (input.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_JSON) {
    return parseJsonOrNull(input.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_JSON)
  }

  if (input.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH && input.readTextFile) {
    return parseJsonOrNull(input.readTextFile(input.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH))
  }

  return null
}

function parseJsonOrNull(input: unknown): unknown {
  if (typeof input !== "string" || !input.trim()) return null
  try {
    // A feed or manifest written with a UTF-8 BOM is valid JSON text that
    // JSON.parse rejects; reading it as no-feed silently drops a configured
    // source. The 2026-09-03 acceptance run lost a control experiment to it.
    return JSON.parse(input.replace(/^\uFEFF/u, ""))
  } catch {
    return null
  }
}

function sanitizeUpdateUrl(value: unknown): string | undefined {
  const safe = String(value || "").trim()
  if (!safe) return undefined
  if (/^(https?:|file:)/i.test(safe)) return safe
  if (/^[A-Za-z]:[\\/]/.test(safe)) return safe
  return undefined
}

function fileNameFromUpdateUrl(value: string): string {
  const clean = value.split(/[?#]/, 1)[0] || value
  const normalized = clean.replace(/\\/g, "/")
  const segment = normalized.split("/").filter(Boolean).pop()
  return segment ? decodeURIComponent(segment) : "Codevalanche Setup.exe"
}
