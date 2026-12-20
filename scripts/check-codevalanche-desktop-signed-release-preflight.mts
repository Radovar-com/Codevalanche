import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopSignedReleasePreflight,
  summarizeCodevalancheDesktopSignedReleasePreflight,
} from "../lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts"
import {
  doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest,
  parseCodevalancheDesktopInstalledSmokeEvidence,
} from "../lib/desktop/codevalancheDesktopInstalledSmokeEvidence.ts"
import {
  doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest,
  parseCodevalancheDesktopUpdateInstallEvidence,
} from "../lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts"
import { parseCodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const args = new Set(process.argv.slice(2))
const target = args.has("--macos") ? "macos" : "windows"
const packageJsonPath = path.join(repoRoot, "package.json")
const tauriConfigPath = process.env.CODEVALANCHE_DESKTOP_TAURI_CONFIG_PATH
  ? path.resolve(repoRoot, process.env.CODEVALANCHE_DESKTOP_TAURI_CONFIG_PATH)
  : path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json")
const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"))
const manifestPath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(repoRoot, "dist-tauri", "creator-desktop-update-manifest.json")
const parsedManifest = existsSync(manifestPath)
  ? parseCodevalancheDesktopReleaseManifest(readJsonFileSafe(manifestPath))
  : null
const releaseManifest = parsedManifest?.ok ? parsedManifest.manifest : null
const installerPath = releaseManifest?.installer.path || ""
const installedSmokeEvidencePath =
  process.env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_EVIDENCE_PATH
  || path.join(repoRoot, "dist-tauri", "codevalanche-desktop-installed-smoke.json")
const parsedInstalledSmokeEvidence = existsSync(installedSmokeEvidencePath)
  ? parseCodevalancheDesktopInstalledSmokeEvidence(readJsonFileSafe(installedSmokeEvidencePath))
  : null
const installedSmokeEvidenceMatches = parsedInstalledSmokeEvidence?.ok
  ? doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
      evidence: parsedInstalledSmokeEvidence.evidence,
      manifest: releaseManifest,
    })
  : false
const updateInstallEvidencePath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_EVIDENCE_PATH
  || path.join(repoRoot, "dist-tauri", "codevalanche-desktop-update-install-smoke.json")
const parsedUpdateInstallEvidence = existsSync(updateInstallEvidencePath)
  ? parseCodevalancheDesktopUpdateInstallEvidence(readJsonFileSafe(updateInstallEvidencePath))
  : null
const updateInstallEvidenceMatches = parsedUpdateInstallEvidence?.ok
  ? doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: parsedUpdateInstallEvidence.evidence,
      manifest: releaseManifest,
      releaseFeedUrl: process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
    })
  : false

const preflight = buildCodevalancheDesktopSignedReleasePreflight({
  target,
  packageScripts: packageJson.scripts || {},
  releaseManifest,
  installerExists: Boolean(installerPath && existsSync(installerPath)),
  installedSmokePassed: process.env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED === "1" || installedSmokeEvidenceMatches,
  signingIdentity: process.env.CODEVALANCHE_DESKTOP_SIGNING_IDENTITY,
  releaseFeedUrl: process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
  autoUpdaterConfigured: process.env.CODEVALANCHE_DESKTOP_AUTO_UPDATER_CONFIGURED === "1",
  updateInstallFlowVerified: process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED === "1" || updateInstallEvidenceMatches,
  tauriConfigText: existsSync(tauriConfigPath)
    ? readFileSync(tauriConfigPath, "utf8")
    : "",
  macNotarizationConfigured: process.env.CODEVALANCHE_DESKTOP_MAC_NOTARIZATION_CONFIGURED === "1",
  macSmokePassed: process.env.CODEVALANCHE_DESKTOP_MAC_SMOKE_PASSED === "1",
})

for (const line of summarizeCodevalancheDesktopSignedReleasePreflight(preflight)) {
  console.log(`[signed-release-preflight] ${line}`)
}

if (!preflight.readyForSignedRelease) {
  console.error("[signed-release-preflight] Signed release is not ready.")
  process.exit(1)
}

function readJsonFileSafe(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}
