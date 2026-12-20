import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopProductStrategyReadiness,
  summarizeCodevalancheDesktopProductStrategyReadiness,
} from "../lib/desktop/codevalancheDesktopProductStrategyReadiness.ts"
import {
  buildCodevalancheDesktopReleaseReadinessFromPackage,
} from "../lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts"
import {
  doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest,
  parseCodevalancheDesktopInstalledSmokeEvidence,
} from "../lib/desktop/codevalancheDesktopInstalledSmokeEvidence.ts"
import {
  doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest,
  parseCodevalancheDesktopUpdateInstallEvidence,
} from "../lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts"
import {
  buildCodevalancheDesktopSignedReleasePreflight,
} from "../lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts"
import { parseCodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const args = new Set(process.argv.slice(2))
const requireInternal = args.has("--internal")
const requireFinal = args.has("--final")
const includeMacDistribution =
  args.has("--include-mac")
  || process.env.CODEVALANCHE_DESKTOP_INCLUDE_MAC_RELEASE === "1"
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
const tauriConfigPath = process.env.CODEVALANCHE_DESKTOP_TAURI_CONFIG_PATH
  ? path.resolve(repoRoot, process.env.CODEVALANCHE_DESKTOP_TAURI_CONFIG_PATH)
  : path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json")
const tauriConfigText = existsSync(tauriConfigPath)
  ? readFileSync(tauriConfigPath, "utf8")
  : ""
const manifestPath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(repoRoot, "dist-tauri", "creator-desktop-update-manifest.json")
const parsedManifest = existsSync(manifestPath)
  ? parseCodevalancheDesktopReleaseManifest(JSON.parse(readFileSync(manifestPath, "utf8")))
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
const windowsReleaseReadiness = buildCodevalancheDesktopReleaseReadinessFromPackage({
  packageJson,
  target: "windows",
  releaseManifest,
  installerExists: Boolean(installerPath && existsSync(installerPath)),
  installedSmokePassed: process.env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED === "1" || installedSmokeEvidenceMatches,
  signingIdentity: process.env.CODEVALANCHE_DESKTOP_SIGNING_IDENTITY,
  releaseFeedUrl: process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
  autoUpdaterConfigured: process.env.CODEVALANCHE_DESKTOP_AUTO_UPDATER_CONFIGURED === "1",
  updateInstallFlowVerified: process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED === "1" || updateInstallEvidenceMatches,
})
const macReleaseReadiness = includeMacDistribution
  ? buildCodevalancheDesktopReleaseReadinessFromPackage({
      packageJson,
      target: "macos",
      macNotarizationConfigured: process.env.CODEVALANCHE_DESKTOP_MAC_NOTARIZATION_CONFIGURED === "1",
      macSmokePassed: process.env.CODEVALANCHE_DESKTOP_MAC_SMOKE_PASSED === "1",
    })
  : null
const windowsSignedReleasePreflight = buildCodevalancheDesktopSignedReleasePreflight({
  target: "windows",
  packageScripts: packageJson.scripts || {},
  releaseManifest,
  installerExists: Boolean(installerPath && existsSync(installerPath)),
  installedSmokePassed: process.env.CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED === "1" || installedSmokeEvidenceMatches,
  signingIdentity: process.env.CODEVALANCHE_DESKTOP_SIGNING_IDENTITY,
  releaseFeedUrl: process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL,
  autoUpdaterConfigured: process.env.CODEVALANCHE_DESKTOP_AUTO_UPDATER_CONFIGURED === "1",
  updateInstallFlowVerified: process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED === "1" || updateInstallEvidenceMatches,
  tauriConfigText,
})
const macSignedReleasePreflight = includeMacDistribution
  ? buildCodevalancheDesktopSignedReleasePreflight({
      target: "macos",
      packageScripts: packageJson.scripts || {},
      macNotarizationConfigured: process.env.CODEVALANCHE_DESKTOP_MAC_NOTARIZATION_CONFIGURED === "1",
      macSmokePassed: process.env.CODEVALANCHE_DESKTOP_MAC_SMOKE_PASSED === "1",
      tauriConfigText,
    })
  : null
const readiness = buildCodevalancheDesktopProductStrategyReadiness({
  windowsReleaseReadiness,
  macReleaseReadiness,
  windowsSignedReleasePreflight,
  macSignedReleasePreflight,
  includeMacDistribution,
})

for (const line of summarizeCodevalancheDesktopProductStrategyReadiness(readiness)) {
  console.log(`[product-strategy] ${line}`)
}

for (const area of readiness.areas) {
  console.log(`[product-strategy] ${area.id}: ${area.status}`)
}

if (requireFinal && !readiness.readyForFinalProduct) {
  console.error("[product-strategy] Final product strategy is not complete.")
  process.exit(1)
}

if (requireInternal && !readiness.readyForInternalDailyUse) {
  console.error("[product-strategy] Internal daily use is not ready.")
  process.exit(1)
}

function readJsonFileSafe(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}
