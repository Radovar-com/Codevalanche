import type { CodevalancheDesktopReleaseManifest } from "./codevalancheDesktopUpdateStatus.ts"
import { validateCodevalancheDesktopWindowsSigningIdentity } from "../codevalancheDesktopWindowsSigningIdentity.ts"
import { codevalancheDesktopUpdatePlatform } from "../platform/updates.ts"

export type CodevalancheDesktopReleaseRequirementStatus = "verified" | "partial" | "planned" | "blocked"

export type CodevalancheDesktopReleaseRequirement = {
  id: string
  title: string
  status: CodevalancheDesktopReleaseRequirementStatus
  evidence: string[]
  nextAction: string | null
}

export type CodevalancheDesktopReleaseReadiness = {
  channel: string
  target: "windows" | "macos"
  readyForManualRelease: boolean
  readyForAutoUpdate: boolean
  status: CodevalancheDesktopReleaseRequirementStatus
  requirements: CodevalancheDesktopReleaseRequirement[]
  nextActions: string[]
}

export type CodevalancheDesktopReleaseReadinessInput = {
  target?: "windows" | "macos"
  channel?: string
  packageScripts?: Record<string, string | undefined>
  releaseManifest?: CodevalancheDesktopReleaseManifest | null
  installerExists?: boolean
  installedSmokePassed?: boolean
  signingIdentity?: string | null
  releaseFeedUrl?: string | null
  autoUpdaterConfigured?: boolean
  updateInstallFlowVerified?: boolean
  macNotarizationConfigured?: boolean
  macSmokePassed?: boolean
}

export function buildCodevalancheDesktopReleaseReadiness(
  input: CodevalancheDesktopReleaseReadinessInput = {},
): CodevalancheDesktopReleaseReadiness {
  const target = input.target || "windows"
  const releasePlatform = codevalancheDesktopUpdatePlatform(target)
  const requirements = target === "windows"
    ? buildWindowsReleaseRequirements(input)
    : buildMacReleaseRequirements(input)
  const status = summarizeReleaseRequirementStatus(requirements)

  return {
    channel: input.channel || input.releaseManifest?.channel || "dev",
    target,
    readyForManualRelease: requirements.every((requirement) => {
      if (releasePlatform.manualReleaseOptionalRequirementIds.includes(requirement.id)) return true
      return requirement.status === "verified"
    }),
    readyForAutoUpdate: releasePlatform.automaticInstallAvailable
      && requirements.every((requirement) => requirement.status === "verified"),
    status,
    requirements,
    nextActions: requirements
      .filter((requirement) => requirement.status !== "verified" && requirement.nextAction)
      .map((requirement) => requirement.nextAction!)
      .slice(0, 5),
  }
}

export function buildCodevalancheDesktopReleaseReadinessFromPackage(input: {
  packageJson: {
    scripts?: Record<string, string | undefined>
  }
  channel?: string
  releaseManifest?: CodevalancheDesktopReleaseManifest | null
  target?: "windows" | "macos"
  installerExists?: boolean
  installedSmokePassed?: boolean
  signingIdentity?: string | null
  releaseFeedUrl?: string | null
  autoUpdaterConfigured?: boolean
  updateInstallFlowVerified?: boolean
  macNotarizationConfigured?: boolean
  macSmokePassed?: boolean
}): CodevalancheDesktopReleaseReadiness {
  return buildCodevalancheDesktopReleaseReadiness({
    target: input.target,
    channel: input.channel,
    packageScripts: input.packageJson.scripts || {},
    releaseManifest: input.releaseManifest,
    installerExists: input.installerExists,
    installedSmokePassed: input.installedSmokePassed,
    signingIdentity: input.signingIdentity,
    releaseFeedUrl: input.releaseFeedUrl,
    autoUpdaterConfigured: input.autoUpdaterConfigured,
    updateInstallFlowVerified: input.updateInstallFlowVerified,
    macNotarizationConfigured: input.macNotarizationConfigured,
    macSmokePassed: input.macSmokePassed,
  })
}

export function summarizeCodevalancheDesktopReleaseReadiness(
  readiness: CodevalancheDesktopReleaseReadiness,
): string[] {
  return [
    `Target: ${readiness.target}`,
    `Channel: ${readiness.channel}`,
    `Manual release: ${readiness.readyForManualRelease ? "ready" : "not ready"}`,
    `Auto-update: ${readiness.readyForAutoUpdate ? "ready" : "not ready"}`,
    `Status: ${readiness.status}`,
    ...readiness.nextActions.map((action) => `Next: ${action}`),
  ]
}

function buildWindowsReleaseRequirements(
  input: CodevalancheDesktopReleaseReadinessInput,
): CodevalancheDesktopReleaseRequirement[] {
  const scripts = input.packageScripts || {}
  const manifest = input.releaseManifest || null
  const hasInstallerScript = Boolean(scripts[codevalancheDesktopUpdatePlatform("windows").buildScript!])
  const hasInstalledSmokeScript = Boolean(scripts["desktop:tauri:rehearsal:windows"])
  const hasManifestScript = Boolean(scripts["desktop:tauri:update-manifest"])
  const hasReleaseFeedScript = Boolean(scripts["desktop:tauri:update-feed"])
  const installerExists = input.installerExists === true
  const installedSmokePassed = input.installedSmokePassed === true
  const manifestOk = Boolean(manifest?.installer?.fileName && manifest.installer.sizeBytes > 0)
  const latestYmlOk = Boolean(manifest?.latestYml?.fileName && manifest.latestYml.sizeBytes > 0)
  const blockMapOk = Boolean(manifest?.blockMap?.fileName && manifest.blockMap.sizeBytes > 0)
  const shaOk = Boolean(manifest?.installer?.sha512)
  const signingIdentity = normalizeOptionalText(input.signingIdentity)
  const signingIdentityValidation = validateCodevalancheDesktopWindowsSigningIdentity(signingIdentity)
  const signingIdentityOk = signingIdentityValidation.ok
  const feedUrl = normalizeOptionalText(input.releaseFeedUrl || manifest?.releasesUrl)
  const feedHosted = isHostedUpdateUrl(feedUrl)
  const autoUpdateReady =
    input.autoUpdaterConfigured === true
    && input.updateInstallFlowVerified === true
    && manifest?.autoUpdateReady === true
    && feedHosted
    && hasReleaseFeedScript
    && signingIdentityOk

  return [
    {
      id: "windows_installer_artifact",
      title: "Windows installer artifact exists and has a build script",
      status: hasInstallerScript && installerExists && manifestOk ? "verified" : "partial",
      evidence: [
        hasInstallerScript ? "package.json desktop:tauri:build:windows" : "missing build script",
        installerExists ? "installer artifact exists" : "installer artifact missing",
        manifestOk ? "release manifest installer entry" : "release manifest installer entry missing",
      ],
      nextAction: hasInstallerScript && installerExists && manifestOk
        ? null
        : "Build the Windows installer and write a release manifest before publishing.",
    },
    {
      id: "installed_smoke",
      title: "Installed-app smoke proves launch path",
      status: hasInstalledSmokeScript && installedSmokePassed ? "verified" : "partial",
      evidence: [
        hasInstalledSmokeScript ? "package.json desktop:tauri:rehearsal:windows" : "missing Tauri rehearsal script",
        installedSmokePassed ? "installed smoke passed" : "installed smoke not verified",
      ],
      nextAction: hasInstalledSmokeScript && installedSmokePassed
        ? null
        : "Run the installed-app smoke gate after building the installer.",
    },
    {
      id: "release_manifest",
      title: "Release manifest includes update metadata",
      status: hasManifestScript && manifestOk && latestYmlOk && blockMapOk && shaOk ? "verified" : "partial",
      evidence: [
        hasManifestScript ? "package.json desktop:tauri:update-manifest" : "missing manifest script",
        manifestOk ? "installer metadata present" : "installer metadata missing",
        latestYmlOk ? "latest.yml metadata present" : "latest.yml metadata missing",
        blockMapOk ? "blockmap metadata present" : "blockmap metadata missing",
        shaOk ? "sha512 metadata present" : "sha512 metadata missing",
      ],
      nextAction: hasManifestScript && manifestOk && latestYmlOk && blockMapOk && shaOk
        ? null
        : "Publish installer, latest.yml, blockmap, and sha512 metadata together.",
    },
    {
      id: "code_signing",
      title: "Code signing identity configured",
      status: signingIdentityOk ? "verified" : "planned",
      evidence: [signingIdentityOk ? signingIdentityValidation.evidence : signingIdentityValidation.error],
      nextAction: signingIdentityOk
        ? null
        : "Configure a valid Windows code signing subject or certificate thumbprint and remove the dev-only unsigned workaround.",
    },
    {
      id: "release_feed",
      title: "Hosted release feed is configured",
      status: feedHosted && hasReleaseFeedScript ? "verified" : "planned",
      evidence: [
        feedHosted ? "hosted update feed URL" : "local/manual release URL only",
        hasReleaseFeedScript ? "package.json desktop:tauri:update-feed" : "missing hosted release feed script",
      ],
      nextAction: feedHosted && hasReleaseFeedScript
        ? null
        : "Host the release manifest/feed at an HTTPS update URL and generate it with the release-feed script.",
    },
    {
      id: "auto_update_install",
      title: "Auto-update install flow verified",
      status: autoUpdateReady ? "verified" : "planned",
      evidence: [
        input.autoUpdaterConfigured === true ? "auto updater configured" : "auto updater not configured",
        input.updateInstallFlowVerified === true ? "update install flow verified" : "update install flow not verified",
        manifest?.autoUpdateReady === true ? "manifest autoUpdateReady true" : "manifest autoUpdateReady false",
      ],
      nextAction: autoUpdateReady
        ? null
        : "Enable the updater only after signing, hosted feed, and update-install smoke are green.",
    },
  ]
}

function buildMacReleaseRequirements(
  input: CodevalancheDesktopReleaseReadinessInput,
): CodevalancheDesktopReleaseRequirement[] {
  const scripts = input.packageScripts || {}
  const hasMacScript = Boolean(scripts[codevalancheDesktopUpdatePlatform("macos").buildScript!])
  const hasGenericTauriScript = Boolean(scripts["desktop:tauri:build"])
  const hasLegacyMacScript = Boolean(scripts["desktop:build:mac"])
  const notarized = input.macNotarizationConfigured === true
  const smokePassed = input.macSmokePassed === true

  return [
    {
      id: "mac_build_script",
      title: "Mac build script exists",
      status: hasMacScript ? "verified" : hasGenericTauriScript || hasLegacyMacScript ? "partial" : "planned",
      evidence: [
        hasMacScript ? "package.json desktop:tauri:build:macos" : "Tauri macOS package script not implemented",
        hasGenericTauriScript ? "package.json desktop:tauri:build" : "generic Tauri build script absent",
        hasLegacyMacScript ? "package.json desktop:build:mac" : "legacy Mac script absent",
      ],
      nextAction: hasMacScript ? null : "Add a Mac-specific Tauri package script after the installed Keychain/WKWebView proof.",
    },
    {
      id: "mac_notarization",
      title: "Mac signing and notarization configured",
      status: notarized ? "verified" : "planned",
      evidence: [notarized ? "notarization configured" : "notarization not configured"],
      nextAction: notarized ? null : "Configure Apple Developer signing and notarization.",
    },
    {
      id: "mac_smoke",
      title: "Mac installed-app smoke verified",
      status: smokePassed ? "verified" : "planned",
      evidence: [smokePassed ? "Mac smoke passed" : "Mac smoke not run"],
      nextAction: smokePassed ? null : "Run installed-app smoke on a real Mac package.",
    },
    {
      id: "auto_update_install",
      title: "Mac automatic update installation verified",
      status: "planned",
      evidence: ["Mac automatic installer is not implemented; packaging proof is independent"],
      nextAction: "Implement and verify the Mac automatic install flow before enabling automatic updates.",
    },
  ]
}

function summarizeReleaseRequirementStatus(
  requirements: readonly CodevalancheDesktopReleaseRequirement[],
): CodevalancheDesktopReleaseRequirementStatus {
  if (requirements.some((requirement) => requirement.status === "blocked")) return "blocked"
  if (requirements.some((requirement) => requirement.status === "partial")) return "partial"
  if (requirements.some((requirement) => requirement.status === "planned")) {
    return requirements.some((requirement) => requirement.status === "verified") ? "partial" : "planned"
  }
  return "verified"
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const trimmed = String(value || "").trim()
  return trimmed.length > 0 ? trimmed : null
}

function isHostedUpdateUrl(value: string | null): boolean {
  if (!value) return false
  return /^https:\/\//i.test(value)
}
