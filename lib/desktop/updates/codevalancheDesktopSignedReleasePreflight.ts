import {
  buildCodevalancheDesktopReleaseReadiness,
  type CodevalancheDesktopReleaseReadiness,
} from "./codevalancheDesktopReleaseReadiness.ts"
import type { CodevalancheDesktopReleaseManifest } from "./codevalancheDesktopUpdateStatus.ts"
import { validateCodevalancheDesktopWindowsSigningIdentity } from "../codevalancheDesktopWindowsSigningIdentity.ts"

export type CodevalancheDesktopSignedReleaseTarget = "windows" | "macos"

export type CodevalancheDesktopSignedReleasePreflightStatus = "verified" | "blocked"

export type CodevalancheDesktopSignedReleasePreflightCheck = {
  id: string
  title: string
  status: CodevalancheDesktopSignedReleasePreflightStatus
  evidence: string[]
  action: string | null
}

export type CodevalancheDesktopSignedReleasePreflight = {
  target: CodevalancheDesktopSignedReleaseTarget
  channel: string
  readyForSignedRelease: boolean
  readyForAutoUpdate: boolean
  status: CodevalancheDesktopSignedReleasePreflightStatus
  checks: CodevalancheDesktopSignedReleasePreflightCheck[]
  releaseReadiness: CodevalancheDesktopReleaseReadiness
  nextActions: string[]
}

export type CodevalancheDesktopSignedReleasePreflightInput = {
  target?: CodevalancheDesktopSignedReleaseTarget
  channel?: string
  packageScripts?: Record<string, string | undefined>
  releaseManifest?: CodevalancheDesktopReleaseManifest | null
  installerExists?: boolean
  installedSmokePassed?: boolean
  updateInstallFlowVerified?: boolean
  signingIdentity?: string | null
  releaseFeedUrl?: string | null
  autoUpdaterConfigured?: boolean
  tauriConfigText?: string | null
  macNotarizationConfigured?: boolean
  macSmokePassed?: boolean
}

export function buildCodevalancheDesktopSignedReleasePreflight(
  input: CodevalancheDesktopSignedReleasePreflightInput = {},
): CodevalancheDesktopSignedReleasePreflight {
  const target = input.target || "windows"
  const releaseReadiness = buildCodevalancheDesktopReleaseReadiness({
    target,
    channel: input.channel,
    packageScripts: input.packageScripts,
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
  const checks = [
    buildSignedReleaseChannelCheck(input, releaseReadiness),
    ...(target === "windows"
      ? buildWindowsSignedReleaseChecks(input, releaseReadiness)
      : buildMacSignedReleaseChecks(input, releaseReadiness)),
  ]
  const readyForSignedRelease = checks.every((check) => check.status === "verified")
  const status = readyForSignedRelease ? "verified" : "blocked"

  return {
    target,
    channel: input.channel || releaseReadiness.channel,
    readyForSignedRelease,
    readyForAutoUpdate: readyForSignedRelease && releaseReadiness.readyForAutoUpdate,
    status,
    checks,
    releaseReadiness,
    nextActions: checks
      .filter((check) => check.status !== "verified" && check.action)
      .map((check) => check.action!)
      .slice(0, 6),
  }
}

export function summarizeCodevalancheDesktopSignedReleasePreflight(
  preflight: CodevalancheDesktopSignedReleasePreflight,
): string[] {
  return [
    `Target: ${preflight.target}`,
    `Channel: ${preflight.channel}`,
    `Signed release: ${preflight.readyForSignedRelease ? "ready" : "not ready"}`,
    `Auto-update: ${preflight.readyForAutoUpdate ? "ready" : "not ready"}`,
    `Status: ${preflight.status}`,
    ...preflight.nextActions.map((action) => `Next: ${action}`),
  ]
}

export function hasCodevalancheDesktopWindowsTauriReleaseConfig(configText: string | null | undefined): boolean {
  const config = parseTauriConfig(configText)
  const targets = Array.isArray(config?.bundle?.targets) ? config.bundle.targets : []
  const icons = Array.isArray(config?.bundle?.icon) ? config.bundle.icon : []
  return config?.bundle?.active === true
    && targets.includes("nsis")
    && icons.some((icon: unknown) => typeof icon === "string" && icon.toLowerCase().endsWith(".ico"))
    && Boolean(config?.bundle?.windows?.nsis)
}

export function hasCodevalancheDesktopMacTauriReleaseConfig(configText: string | null | undefined): boolean {
  const config = parseTauriConfig(configText)
  const targets = Array.isArray(config?.bundle?.targets) ? config.bundle.targets : []
  return config?.bundle?.active === true && targets.includes("dmg") && targets.includes("app")
}

function buildSignedReleaseChannelCheck(
  input: CodevalancheDesktopSignedReleasePreflightInput,
  releaseReadiness: CodevalancheDesktopReleaseReadiness,
): CodevalancheDesktopSignedReleasePreflightCheck {
  const channel = normalizeReleaseChannel(input.channel || releaseReadiness.channel)
  const verified = channel !== "dev"
  return {
    id: "signed_release_channel_not_dev",
    title: "Signed release channel is not dev",
    status: verified ? "verified" : "blocked",
    evidence: [verified ? `channel=${channel}` : "channel=dev is not a signed release channel"],
    action: verified
      ? null
      : "Set CODEVALANCHE_DESKTOP_RELEASE_CHANNEL to latest or stable before signed release.",
  }
}

function buildWindowsSignedReleaseChecks(
  input: CodevalancheDesktopSignedReleasePreflightInput,
  releaseReadiness: CodevalancheDesktopReleaseReadiness,
): CodevalancheDesktopSignedReleasePreflightCheck[] {
  const tauriConfig = String(input.tauriConfigText || "")
  const releaseConfig = hasCodevalancheDesktopWindowsTauriReleaseConfig(tauriConfig)
  const signingIdentity = normalizeOptionalText(input.signingIdentity)
  const signingIdentityValidation = validateCodevalancheDesktopWindowsSigningIdentity(signingIdentity)
  const releaseFeedUrl = normalizeOptionalText(input.releaseFeedUrl || input.releaseManifest?.releasesUrl)
  const hostedFeed = isHostedHttpsReleaseFeed(releaseFeedUrl)

  return [
    {
      id: "manual_release_gate",
      title: "Manual Windows release gate passed",
      status: releaseReadiness.readyForManualRelease ? "verified" : "blocked",
      evidence: [
        releaseReadiness.readyForManualRelease ? "manual release readiness ready" : "manual release readiness not ready",
        ...releaseReadiness.nextActions.slice(0, 2),
      ],
      action: releaseReadiness.readyForManualRelease
        ? null
        : "Build the installer, write the manifest, and pass installed-app smoke before signed release.",
    },
    {
      id: "windows_signing_identity",
      title: "Windows code signing identity is configured",
      status: signingIdentityValidation.ok ? "verified" : "blocked",
      evidence: [signingIdentityValidation.ok ? signingIdentityValidation.evidence : signingIdentityValidation.error],
      action: signingIdentityValidation.ok
        ? null
        : "Configure CODEVALANCHE_DESKTOP_SIGNING_IDENTITY as a Windows certificate subject (CN=...) or certificate thumbprint.",
    },
    {
      id: "windows_tauri_release_config",
      title: "Windows Tauri config enables the NSIS release target",
      status: releaseConfig ? "verified" : "blocked",
      evidence: [
        releaseConfig
          ? "Tauri config has an active NSIS target, Windows NSIS options, and ICO identity"
          : "Tauri config is missing its active Windows NSIS release shape",
      ],
      action: releaseConfig
        ? null
        : "Restore the active Tauri NSIS target and icon before building a release candidate.",
    },
    {
      id: "hosted_https_release_feed",
      title: "Hosted HTTPS release feed is configured",
      status: hostedFeed ? "verified" : "blocked",
      evidence: [hostedFeed ? "hosted HTTPS release feed configured" : "release feed is missing or not HTTPS"],
      action: hostedFeed ? null : "Set CODEVALANCHE_DESKTOP_RELEASE_FEED_URL to a hosted HTTPS update feed.",
    },
    {
      id: "auto_update_gate",
      title: "Auto-update install flow is verified",
      status: releaseReadiness.readyForAutoUpdate ? "verified" : "blocked",
      evidence: [
        input.autoUpdaterConfigured === true ? "auto updater configured" : "auto updater not configured",
        input.updateInstallFlowVerified === true ? "update install smoke passed" : "update install smoke not verified",
        input.releaseManifest?.autoUpdateReady === true ? "manifest autoUpdateReady true" : "manifest autoUpdateReady false",
      ],
      action: releaseReadiness.readyForAutoUpdate
        ? null
        : "Pass signed update-install smoke before enabling automatic updates.",
    },
  ]
}

function buildMacSignedReleaseChecks(
  input: CodevalancheDesktopSignedReleasePreflightInput,
  releaseReadiness: CodevalancheDesktopReleaseReadiness,
): CodevalancheDesktopSignedReleasePreflightCheck[] {
  const packageScripts = input.packageScripts || {}
  const hasSignedMacBuild = Boolean(packageScripts["desktop:tauri:build:macos:signed"])
  const hasSignedMacVerify = Boolean(packageScripts["desktop:tauri:verify:macos:signed"])
  const hasSignedMacConfig = hasCodevalancheDesktopMacTauriReleaseConfig(input.tauriConfigText)
  const notarized = input.macNotarizationConfigured === true
  const smokePassed = input.macSmokePassed === true

  return [
    {
      id: "mac_signed_build_script",
      title: "Mac signed Tauri build and verification scripts exist",
      status: hasSignedMacBuild && hasSignedMacVerify ? "verified" : "blocked",
      evidence: [
        hasSignedMacBuild ? "desktop:tauri:build:macos:signed" : "missing desktop:tauri:build:macos:signed",
        hasSignedMacVerify ? "desktop:tauri:verify:macos:signed" : "missing desktop:tauri:verify:macos:signed",
      ],
      action: hasSignedMacBuild && hasSignedMacVerify
        ? null
        : "Add signed Mac build and verification scripts before claiming Mac release readiness.",
    },
    {
      id: "mac_signed_builder_config",
      title: "Mac production builder config enables hardened signed release settings",
      status: hasSignedMacConfig ? "verified" : "blocked",
      evidence: [
        hasSignedMacConfig
          ? "Tauri config has app and dmg targets"
          : "Tauri config is missing app and dmg targets",
      ],
      action: hasSignedMacConfig
        ? null
        : "Configure Tauri app and dmg targets before notarization.",
    },
    {
      id: "apple_notarization",
      title: "Apple signing and notarization are configured",
      status: notarized ? "verified" : "blocked",
      evidence: [notarized ? "notarization configured" : "notarization missing"],
      action: notarized ? null : "Configure Apple Developer signing and notarization for macOS.",
    },
    {
      id: "mac_installed_smoke",
      title: "Mac installed-app smoke passed",
      status: smokePassed ? "verified" : "blocked",
      evidence: [smokePassed ? "Mac installed smoke passed" : "Mac installed smoke missing"],
      action: smokePassed ? null : "Run installed-app smoke against the signed/notarized Mac package.",
    },
    {
      id: "mac_release_readiness",
      title: "Mac release readiness is verified",
      status: releaseReadiness.readyForAutoUpdate ? "verified" : "blocked",
      evidence: [
        releaseReadiness.readyForAutoUpdate ? "mac release readiness verified" : "mac release readiness not verified",
      ],
      action: releaseReadiness.readyForAutoUpdate ? null : "Keep Mac final release blocked until all Mac release gates are verified.",
    },
  ]
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const trimmed = String(value || "").trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeReleaseChannel(value: string | null | undefined): string {
  return String(value || "").trim().toLowerCase() || "dev"
}

function isHostedHttpsReleaseFeed(value: string | null): boolean {
  if (!value) return false
  if (!/^https:\/\//i.test(value)) return false
  return !/^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test(value)
}

type ParsedTauriReleaseConfig = {
  bundle?: {
    active?: boolean
    targets?: unknown[]
    icon?: unknown[]
    windows?: { nsis?: unknown }
  }
}

function parseTauriConfig(configText: string | null | undefined): ParsedTauriReleaseConfig | null {
  try {
    const parsed = JSON.parse(String(configText || ""))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as ParsedTauriReleaseConfig
      : null
  } catch {
    return null
  }
}
