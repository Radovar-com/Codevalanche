import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { resolveCodevalancheDesktopBuildChannel } from "./codevalanche-desktop-tauri-release-binding.mjs"


const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const distDir = process.env.CODEVALANCHE_DESKTOP_DIST_DIR || path.join(repoRoot, "dist-tauri")
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
const appName = process.env.CODEVALANCHE_DESKTOP_APP_NAME || "Codevalanche"
const version = normalizeVersion(process.env.CODEVALANCHE_DESKTOP_CURRENT_VERSION || packageJson.version || "0.1.0")
const channel = resolveCodevalancheDesktopBuildChannel(process.env)
const buildInfo = readBuildInfo()
const commit = process.env.CODEVALANCHE_DESKTOP_COMMIT || buildInfo?.commit || readGitCommit() || "unknown"
if (!/^[0-9a-f]{40}$/u.test(commit)) {
  throw new Error("[update-manifest] update_manifest_commit_invalid")
}
if (buildInfo?.commit && buildInfo.commit !== commit) {
  throw new Error("[update-manifest] update_manifest_build_info_commit_mismatch")
}
const buildLabel = normalizeBuildLabel(process.env.CODEVALANCHE_DESKTOP_BUILD_LABEL || buildInfo?.buildLabel || "")
const installerName = process.env.CODEVALANCHE_DESKTOP_INSTALLER_NAME || resolveInstallerName()
const installerPath = path.join(distDir, installerName)
const blockMapPath = `${installerPath}.blockmap`
const latestYmlPath = path.join(distDir, "latest.yml")
const manifestPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH || path.join(distDir, "creator-desktop-update-manifest.json")

if (!existsSync(installerPath)) {
  throw new Error(`[update-manifest] installer missing: ${installerPath}`)
}

const latestYml = existsSync(latestYmlPath) ? readFileSync(latestYmlPath, "utf8") : ""
const manifest = {
  arch: windowsTarget().arch,
  appName,
  version,
  buildLabel: buildLabel || null,
  artifactVersion: buildLabel ? `${version}-${buildLabel}` : version,
  commit,
  channel,
  generatedAt: new Date().toISOString(),
  updateSource: process.env.CODEVALANCHE_DESKTOP_UPDATE_SOURCE || "tauri-native-release",
  releasesUrl: process.env.CODEVALANCHE_DESKTOP_RELEASES_URL || pathToFileUrl(installerPath),
  autoUpdateReady: process.env.CODEVALANCHE_DESKTOP_AUTO_UPDATE_ENABLED === "1",
  installer: {
    fileName: path.basename(installerPath),
    path: installerPath,
    sizeBytes: statSync(installerPath).size,
    sha512: parseLatestYmlValue(latestYml, "sha512"),
  },
  blockMap: existsSync(blockMapPath) ? fileEntry(blockMapPath) : undefined,
  latestYml: existsSync(latestYmlPath) ? fileEntry(latestYmlPath) : undefined,
}

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
console.log(`[update-manifest] Wrote ${manifestPath}`)

function fileEntry(filePath) {
  return {
    fileName: path.basename(filePath),
    path: filePath,
    sizeBytes: statSync(filePath).size,
  }
}

function normalizeVersion(version) {
  return String(version || "0.0.0").trim().replace(/^v/i, "") || "0.0.0"
}

function normalizeBuildLabel(value) {
  const normalized = String(value || "")
    .trim()
    .replace(/^v/i, "")
    .replace(/[^0-9A-Za-z._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return normalized
}

function resolveInstallerName() {
  if (buildLabel) return `${appName} Setup ${version}-${buildLabel}.exe`
  const prefixes = [`Codevalanche-Desktop-Setup-${version}`, `${appName} Setup ${version}`]
  const candidates = existsSync(distDir)
    ? readdirSync(distDir)
      .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)) && name.endsWith(".exe"))
      .map((name) => ({ name, mtimeMs: statSync(path.join(distDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    : []
  return candidates[0]?.name || `Codevalanche-Desktop-Setup-${version}.exe`
}

function readBuildInfo() {
  const buildInfoPath = process.env.CODEVALANCHE_DESKTOP_BUILD_INFO_PATH
    || path.join(repoRoot, "desktop", "src-tauri", "build-info", "creator-desktop-build-info.json")
  if (!existsSync(buildInfoPath)) return null
  try {
    return JSON.parse(readFileSync(buildInfoPath, "utf8"))
  } catch {
    return null
  }
}

function parseLatestYmlValue(content, key) {
  const match = content.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  return match ? match[1].trim() : undefined
}

function pathToFileUrl(filePath) {
  return encodeURI(`file:///${path.resolve(filePath).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1:")}`)
}

function readGitCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  if (result.status !== 0) return null
  return result.stdout.trim() || null
}
