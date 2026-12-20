import type { CodevalancheDesktopReleaseManifest } from "./updates/codevalancheDesktopUpdateStatus.ts"

export type CodevalancheDesktopInstalledSmokeEvidence = {
  format: "codevalanche-desktop-installed-smoke.v1"
  ok: true
  appName: string
  version: string
  commit: string
  channel: string
  generatedAt: string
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

export function parseCodevalancheDesktopInstalledSmokeEvidence(input: unknown) {
  if (!input || typeof input !== "object") {
    return { ok: false as const, error: "evidence_not_object" }
  }
  const evidence = input as Partial<CodevalancheDesktopInstalledSmokeEvidence>
  const installer = evidence.installer
  const launch = evidence.launch
  const errors: string[] = []

  if (evidence.format !== "codevalanche-desktop-installed-smoke.v1") errors.push("invalid_format")
  if (evidence.ok !== true) errors.push("invalid_ok")
  if (!evidence.appName) errors.push("missing_appName")
  if (!evidence.version) errors.push("missing_version")
  if (!evidence.commit) errors.push("missing_commit")
  if (!evidence.channel) errors.push("missing_channel")
  if (!evidence.generatedAt) errors.push("missing_generatedAt")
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
      format: "codevalanche-desktop-installed-smoke.v1" as const,
      ok: true as const,
      appName: String(evidence.appName),
      version: String(evidence.version),
      commit: String(evidence.commit),
      channel: String(evidence.channel),
      generatedAt: String(evidence.generatedAt),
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

export function doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest(input: {
  evidence: CodevalancheDesktopInstalledSmokeEvidence | null | undefined
  manifest: CodevalancheDesktopReleaseManifest | null | undefined
}): boolean {
  const evidence = input.evidence
  const manifest = input.manifest
  if (!evidence || !manifest) return false

  const requiredChecks = ["installed_launch", "health", "studio_auth", "diagnostics"]
  const evidenceChecks = new Set(evidence.launch.checks)

  return evidence.ok === true
    && evidence.appName === manifest.appName
    && evidence.version === manifest.version
    && evidence.commit === manifest.commit
    && evidence.channel === manifest.channel
    && evidence.installer.fileName === manifest.installer.fileName
    && normalizePath(evidence.installer.path) === normalizePath(manifest.installer.path)
    && (!manifest.installer.sha512 || evidence.installer.sha512 === manifest.installer.sha512)
    && requiredChecks.every((check) => evidenceChecks.has(check))
}

function normalizePath(value: string): string {
  return String(value || "").replace(/\\/g, "/").toLowerCase()
}
