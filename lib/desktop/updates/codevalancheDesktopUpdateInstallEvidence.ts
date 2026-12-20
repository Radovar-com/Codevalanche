import type { CodevalancheDesktopReleaseManifest } from "./codevalancheDesktopUpdateStatus.ts"

export type CodevalancheDesktopUpdateInstallEvidence = {
  format: "codevalanche-desktop-update-install-smoke.v1"
  ok: true
  appName: string
  fromVersion: string
  toVersion: string
  fromCommit: string
  toCommit: string
  channel: string
  generatedAt: string
  releaseFeedUrl: string
  installer: {
    fileName: string
    path: string
    sizeBytes?: number
    sha512?: string
  }
  launch: {
    baseUrl: string
    startPath: string
    checks: string[]
  }
}

export type CodevalancheDesktopUpdateInstallEvidenceInput = {
  manifest: CodevalancheDesktopReleaseManifest
  fromVersion: string
  fromCommit: string
  releaseFeedUrl?: string | null
  launchBaseUrl: string
  launchStartPath?: string
  checks?: string[]
  generatedAt?: string
}

const REQUIRED_UPDATE_INSTALL_CHECKS = [
  "update_detected",
  "download_started",
  "install_completed",
  "post_update_launch",
  "studio_auth",
] as const

export function buildCodevalancheDesktopUpdateInstallEvidence(
  input: CodevalancheDesktopUpdateInstallEvidenceInput,
): CodevalancheDesktopUpdateInstallEvidence {
  const releaseFeedUrl = normalizeOptionalText(input.releaseFeedUrl || input.manifest.releasesUrl)
  const checks = input.checks || [...REQUIRED_UPDATE_INSTALL_CHECKS]
  const errors: string[] = []

  if (!input.fromVersion || input.fromVersion === input.manifest.version) errors.push("invalid_fromVersion")
  if (!input.fromCommit || input.fromCommit === input.manifest.commit) errors.push("invalid_fromCommit")
  if (!releaseFeedUrl || !isHostedHttpsUrl(releaseFeedUrl)) errors.push("release_feed_url_must_be_hosted_https")
  if (!input.launchBaseUrl) errors.push("missing_launch_baseUrl")
  if (!input.manifest.installer.fileName) errors.push("missing_installer_fileName")
  if (!input.manifest.installer.path) errors.push("missing_installer_path")

  const checkSet = new Set(checks)
  for (const requiredCheck of REQUIRED_UPDATE_INSTALL_CHECKS) {
    if (!checkSet.has(requiredCheck)) errors.push(`missing_${requiredCheck}`)
  }

  if (errors.length > 0) {
    throw new Error(`invalid_update_install_evidence: ${Array.from(new Set(errors)).join(",")}`)
  }
  if (!releaseFeedUrl) {
    throw new Error("invalid_update_install_evidence: release_feed_url_must_be_hosted_https")
  }

  return {
    format: "codevalanche-desktop-update-install-smoke.v1",
    ok: true,
    appName: input.manifest.appName,
    fromVersion: input.fromVersion,
    toVersion: input.manifest.version,
    fromCommit: input.fromCommit,
    toCommit: input.manifest.commit,
    channel: input.manifest.channel,
    generatedAt: input.generatedAt || new Date().toISOString(),
    releaseFeedUrl,
    installer: {
      fileName: input.manifest.installer.fileName,
      path: input.manifest.installer.path,
      sizeBytes: input.manifest.installer.sizeBytes,
      sha512: input.manifest.installer.sha512,
    },
    launch: {
      baseUrl: input.launchBaseUrl,
      startPath: input.launchStartPath || "/studio",
      checks,
    },
  }
}

export function parseCodevalancheDesktopUpdateInstallEvidence(input: unknown) {
  if (!input || typeof input !== "object") {
    return { ok: false as const, error: "evidence_not_object" }
  }
  const evidence = input as Partial<CodevalancheDesktopUpdateInstallEvidence>
  const installer = evidence.installer
  const launch = evidence.launch
  const errors: string[] = []

  if (evidence.format !== "codevalanche-desktop-update-install-smoke.v1") errors.push("invalid_format")
  if (evidence.ok !== true) errors.push("invalid_ok")
  if (!evidence.appName) errors.push("missing_appName")
  if (!evidence.fromVersion) errors.push("missing_fromVersion")
  if (!evidence.toVersion) errors.push("missing_toVersion")
  if (!evidence.fromCommit) errors.push("missing_fromCommit")
  if (!evidence.toCommit) errors.push("missing_toCommit")
  if (!evidence.channel) errors.push("missing_channel")
  if (!evidence.generatedAt) errors.push("missing_generatedAt")
  if (!evidence.releaseFeedUrl) errors.push("missing_releaseFeedUrl")
  if (!installer || typeof installer !== "object") {
    errors.push("missing_installer")
  } else {
    if (!installer.fileName) errors.push("missing_installer_fileName")
    if (!installer.path) errors.push("missing_installer_path")
  }
  if (!launch || typeof launch !== "object") {
    errors.push("missing_launch")
  } else {
    if (!launch.baseUrl) errors.push("missing_launch_baseUrl")
    if (!launch.startPath) errors.push("missing_launch_startPath")
    if (!Array.isArray(launch.checks) || launch.checks.length === 0) errors.push("missing_launch_checks")
  }

  if (errors.length > 0) {
    return { ok: false as const, error: errors.join(",") }
  }

  return {
    ok: true as const,
    evidence: {
      format: "codevalanche-desktop-update-install-smoke.v1" as const,
      ok: true as const,
      appName: String(evidence.appName),
      fromVersion: String(evidence.fromVersion),
      toVersion: String(evidence.toVersion),
      fromCommit: String(evidence.fromCommit),
      toCommit: String(evidence.toCommit),
      channel: String(evidence.channel),
      generatedAt: String(evidence.generatedAt),
      releaseFeedUrl: String(evidence.releaseFeedUrl),
      installer: {
        fileName: String(installer!.fileName),
        path: String(installer!.path),
        sizeBytes: typeof installer!.sizeBytes === "number" ? installer!.sizeBytes : undefined,
        sha512: installer!.sha512 ? String(installer!.sha512) : undefined,
      },
      launch: {
        baseUrl: String(launch!.baseUrl),
        startPath: String(launch!.startPath),
        checks: (launch!.checks as unknown[]).map((check) => String(check)).filter(Boolean),
      },
    },
  }
}

export function doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest(input: {
  evidence: CodevalancheDesktopUpdateInstallEvidence | null | undefined
  manifest: CodevalancheDesktopReleaseManifest | null | undefined
  releaseFeedUrl?: string | null
}): boolean {
  const evidence = input.evidence
  const manifest = input.manifest
  if (!evidence || !manifest) return false

  const evidenceChecks = new Set(evidence.launch.checks)
  const expectedFeedUrl = normalizeOptionalText(input.releaseFeedUrl || manifest.releasesUrl)

  return evidence.ok === true
    && evidence.appName === manifest.appName
    && evidence.toVersion === manifest.version
    && evidence.toCommit === manifest.commit
    && evidence.channel === manifest.channel
    && evidence.installer.fileName === manifest.installer.fileName
    && normalizePath(evidence.installer.path) === normalizePath(manifest.installer.path)
    && (!manifest.installer.sha512 || evidence.installer.sha512 === manifest.installer.sha512)
    && (!expectedFeedUrl || evidence.releaseFeedUrl === expectedFeedUrl)
    && evidence.fromVersion !== evidence.toVersion
    && evidence.fromCommit !== evidence.toCommit
    && REQUIRED_UPDATE_INSTALL_CHECKS.every((check) => evidenceChecks.has(check))
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const trimmed = String(value || "").trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizePath(value: string): string {
  return String(value || "").replace(/\\/g, "/").toLowerCase()
}

function isHostedHttpsUrl(value: string): boolean {
  return /^https:\/\//i.test(value) && !/^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test(value)
}
