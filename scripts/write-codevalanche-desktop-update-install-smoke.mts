import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopUpdateInstallEvidence,
  doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest,
} from "../lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts"
import { parseCodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const distDir = process.env.CODEVALANCHE_DESKTOP_DIST_DIR || path.join(repoRoot, "dist-tauri")
const manifestPath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(distDir, "creator-desktop-update-manifest.json")
const outputPath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_EVIDENCE_PATH
  || path.join(distDir, "codevalanche-desktop-update-install-smoke.json")
const fromVersion = requiredEnv("CODEVALANCHE_DESKTOP_UPDATE_INSTALL_FROM_VERSION")
const fromCommit = requiredEnv("CODEVALANCHE_DESKTOP_UPDATE_INSTALL_FROM_COMMIT")
const releaseFeedUrl = process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_URL
const launchBaseUrl = process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_LAUNCH_BASE_URL || "http://127.0.0.1:3297"
const launchStartPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_START_PATH || "/studio"
const checks = (process.env.CODEVALANCHE_DESKTOP_UPDATE_INSTALL_CHECKS || "")
  .split(",")
  .map((check) => check.trim())
  .filter(Boolean)

if (!existsSync(manifestPath)) {
  throw new Error(`[update-install-smoke] manifest missing: ${manifestPath}`)
}

const parsedManifest = parseCodevalancheDesktopReleaseManifest(JSON.parse(readFileSync(manifestPath, "utf8")))
if (!parsedManifest.ok) {
  throw new Error(`[update-install-smoke] invalid manifest: ${parsedManifest.error}`)
}

const evidence = buildCodevalancheDesktopUpdateInstallEvidence({
  manifest: parsedManifest.manifest,
  fromVersion,
  fromCommit,
  releaseFeedUrl,
  launchBaseUrl,
  launchStartPath,
  checks: checks.length > 0 ? checks : undefined,
})
const matches = doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
  evidence,
  manifest: parsedManifest.manifest,
  releaseFeedUrl,
})

if (!matches) {
  throw new Error("[update-install-smoke] evidence does not match manifest")
}

mkdirSync(path.dirname(outputPath), { recursive: true })
writeFileSync(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8")
console.log(`[update-install-smoke] Wrote ${outputPath}`)

function requiredEnv(name: string): string {
  const value = String(process.env[name] || "").trim()
  if (!value) throw new Error(`[update-install-smoke] missing ${name}`)
  return value
}
