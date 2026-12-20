import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import {
  buildCodevalancheDesktopReleaseEvidenceBundle,
  type CodevalancheDesktopReleaseEvidenceBundle,
} from "./codevalancheDesktopReleaseEvidenceBundle.ts"
import {
  doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest,
  parseCodevalancheDesktopInstalledSmokeEvidence,
} from "../codevalancheDesktopInstalledSmokeEvidence.ts"
import {
  buildCodevalancheDesktopProductStrategyReadiness,
} from "../codevalancheDesktopProductStrategyReadiness.ts"
import {
  buildCodevalancheDesktopReleaseReadinessFromPackage,
} from "./codevalancheDesktopReleaseReadiness.ts"
import {
  buildCodevalancheDesktopSignedReleasePreflight,
} from "./codevalancheDesktopSignedReleasePreflight.ts"
import {
  doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest,
  parseCodevalancheDesktopUpdateInstallEvidence,
} from "./codevalancheDesktopUpdateInstallEvidence.ts"
import { parseCodevalancheDesktopReleaseManifest } from "./codevalancheDesktopUpdateStatus.ts"

export type CodevalancheDesktopReleaseEvidenceWorkspaceTarget = "windows" | "macos"

export type CodevalancheDesktopReleaseEvidenceWorkspaceInput = {
  rootDir: string
  env?: Record<string, string | undefined>
  target?: CodevalancheDesktopReleaseEvidenceWorkspaceTarget
  generatedAt?: string
}

export type CodevalancheDesktopReleaseEvidenceWorkspacePaths = {
  distDir: string
  manifestPath: string
  installedSmokePath: string
  updateInstallPath: string
  outputPath: string
  builderConfigPath: string
}

export type CodevalancheDesktopReleaseEvidenceWorkspaceSnapshot = {
  bundle: CodevalancheDesktopReleaseEvidenceBundle
  paths: CodevalancheDesktopReleaseEvidenceWorkspacePaths
  installedSmokeMatches: boolean
  updateInstallMatches: boolean
}

export function buildCodevalancheDesktopReleaseEvidenceFromWorkspace(
  input: CodevalancheDesktopReleaseEvidenceWorkspaceInput,
): CodevalancheDesktopReleaseEvidenceWorkspaceSnapshot {
  const rootDir = path.resolve(input.rootDir)
  const env = input.env || {}
  const target = input.target || "windows"
  const paths = resolveCodevalancheDesktopReleaseEvidencePaths({ rootDir, env })
  const packageJson = readJsonFile(path.join(rootDir, "package.json")) as {
    scripts?: Record<string, string | undefined>
  }
  const releaseManifest = parseOptionalReleaseManifest(paths.manifestPath)
  const installedSmoke = parseOptionalInstalledSmoke(paths.installedSmokePath)
  const updateInstall = parseOptionalUpdateInstall(paths.updateInstallPath)
  const installedSmokeMatches = installedSmoke
    ? doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
        evidence: installedSmoke,
        manifest: releaseManifest,
      })
    : false
  const updateInstallMatches = updateInstall
    ? doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
        evidence: updateInstall,
        manifest: releaseManifest,
        releaseFeedUrl: env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
      })
    : false
  const installerPath = releaseManifest?.installer.path || ""
  const releaseReadiness = buildCodevalancheDesktopReleaseReadinessFromPackage({
    packageJson,
    target,
    channel: env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL,
    releaseManifest,
    installerExists: Boolean(installerPath && existsSync(installerPath)),
    installedSmokePassed: env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED === "1" || installedSmokeMatches,
    signingIdentity: env.CODEVALANCHE_DESKTOP_SIGNING_IDENTITY,
    releaseFeedUrl: env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
    autoUpdaterConfigured: env.CODEVALANCHE_DESKTOP_AUTO_UPDATER_CONFIGURED === "1",
    updateInstallFlowVerified: env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED === "1" || updateInstallMatches,
    macNotarizationConfigured: env.CODEVALANCHE_DESKTOP_MAC_NOTARIZATION_CONFIGURED === "1",
    macSmokePassed: env.CODEVALANCHE_DESKTOP_MAC_SMOKE_PASSED === "1",
  })
  const signedPreflight = buildCodevalancheDesktopSignedReleasePreflight({
    target,
    packageScripts: packageJson.scripts || {},
    channel: env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL,
    releaseManifest,
    installerExists: Boolean(installerPath && existsSync(installerPath)),
    installedSmokePassed: env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED === "1" || installedSmokeMatches,
    signingIdentity: env.CODEVALANCHE_DESKTOP_SIGNING_IDENTITY,
    releaseFeedUrl: env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
    autoUpdaterConfigured: env.CODEVALANCHE_DESKTOP_AUTO_UPDATER_CONFIGURED === "1",
    updateInstallFlowVerified: env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED === "1" || updateInstallMatches,
    tauriConfigText: existsSync(paths.builderConfigPath) ? readFileSync(paths.builderConfigPath, "utf8") : "",
    macNotarizationConfigured: env.CODEVALANCHE_DESKTOP_MAC_NOTARIZATION_CONFIGURED === "1",
    macSmokePassed: env.CODEVALANCHE_DESKTOP_MAC_SMOKE_PASSED === "1",
  })
  const productStrategy = buildCodevalancheDesktopProductStrategyReadiness({
    windowsReleaseReadiness: target === "windows" ? releaseReadiness : null,
    macReleaseReadiness: target === "macos" ? releaseReadiness : null,
    windowsSignedReleasePreflight: target === "windows" ? signedPreflight : null,
    macSignedReleasePreflight: target === "macos" ? signedPreflight : null,
    includeMacDistribution: target === "macos",
  })

  return {
    bundle: buildCodevalancheDesktopReleaseEvidenceBundle({
      generatedAt: input.generatedAt || new Date().toISOString(),
      target,
      productStrategy,
      releaseReadiness,
      signedPreflight,
      releaseManifest,
      installedSmokeEvidence: installedSmoke,
      installedSmokeMatches,
      updateInstallEvidence: updateInstall,
      updateInstallMatches,
    }),
    paths,
    installedSmokeMatches,
    updateInstallMatches,
  }
}

export function resolveCodevalancheDesktopReleaseEvidencePaths(input: {
  rootDir: string
  env?: Record<string, string | undefined>
}): CodevalancheDesktopReleaseEvidenceWorkspacePaths {
  const rootDir = path.resolve(input.rootDir)
  const env = input.env || {}
  const distDir = env.CODEVALANCHE_DESKTOP_DIST_DIR
    ? path.resolve(rootDir, env.CODEVALANCHE_DESKTOP_DIST_DIR)
    : path.join(rootDir, "dist-tauri")
  return {
    distDir,
    manifestPath: resolveEnvPath(rootDir, env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH)
      || path.join(distDir, "creator-desktop-update-manifest.json"),
    installedSmokePath: resolveEnvPath(rootDir, env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_EVIDENCE_PATH)
      || path.join(distDir, "codevalanche-desktop-installed-smoke.json"),
    updateInstallPath: resolveEnvPath(rootDir, env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_EVIDENCE_PATH)
      || path.join(distDir, "codevalanche-desktop-update-install-smoke.json"),
    outputPath: resolveEnvPath(rootDir, env.CODEVALANCHE_DESKTOP_RELEASE_EVIDENCE_PATH)
      || path.join(distDir, "codevalanche-desktop-release-evidence.json"),
    builderConfigPath: resolveEnvPath(rootDir, env.CODEVALANCHE_DESKTOP_ELECTRON_BUILDER_CONFIG_PATH)
      || path.join(rootDir, "desktop", "src-tauri", "tauri.conf.json"),
  }
}

function parseOptionalReleaseManifest(filePath: string) {
  if (!existsSync(filePath)) return null
  const parsed = parseCodevalancheDesktopReleaseManifest(readJsonFileSafe(filePath))
  return parsed.ok ? parsed.manifest : null
}

function parseOptionalInstalledSmoke(filePath: string) {
  if (!existsSync(filePath)) return null
  const parsed = parseCodevalancheDesktopInstalledSmokeEvidence(readJsonFileSafe(filePath))
  return parsed.ok ? parsed.evidence : null
}

function parseOptionalUpdateInstall(filePath: string) {
  if (!existsSync(filePath)) return null
  const parsed = parseCodevalancheDesktopUpdateInstallEvidence(readJsonFileSafe(filePath))
  return parsed.ok ? parsed.evidence : null
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8"))
}

function readJsonFileSafe(filePath: string): unknown {
  try {
    return readJsonFile(filePath)
  } catch {
    return null
  }
}

function resolveEnvPath(rootDir: string, value: string | undefined): string | null {
  const trimmed = String(value || "").trim()
  if (!trimmed) return null
  return path.resolve(rootDir, trimmed)
}
