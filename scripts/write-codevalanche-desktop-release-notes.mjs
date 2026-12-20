// Extracts the current version's section from CHANGELOG.md and writes it to the
// git-ignored file that electron-builder embeds into latest.yml
// (releaseInfo.releaseNotesFile). This is what makes the in-app Update hover card
// show standardized "New Features / Bug Fixes" notes for the incoming version.
//
// CHANGELOG prose is cosmetic and may be empty, but the policy marker is release
// authority. Failing to generate or write that marker must stop the release build.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import semver from "semver"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const GENERATED_RELATIVE_PATH = "desktop/src-tauri/build-info/release-notes.generated.md"
const RELEASE_HISTORY_GENERATED_RELATIVE_PATH = "lib/desktop/release-history.generated.json"
const RELEASE_HISTORY_ARTIFACT_SCHEMA = "codevalanche-desktop-release-history-v1"

function normalizeReleaseNotesVersion(value) {
  return String(value || "").trim().replace(/^v/i, "")
}

// Pull a semver out of a `## …` heading, tolerating "v0.1.32", "[0.1.32]",
// "0.1.32 — 2026-07-08", "0.1.32 (2026-07-08)", etc.
function extractVersionFromHeading(heading) {
  const match = String(heading || "").match(/\[?v?(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?/)
  if (!match) return ""
  // A test build is written as people read it (## v1.1.69.1) and built as 1.1.69+1.
  const four = /^(\d+\.\d+\.\d+)\.(\d+)$/u.exec(match[1])
  return four ? `${four[1]}+${four[2]}` : match[1]
}

// A section written before its number is chosen (each EXE gets its number from
// `npm run desktop:version:next` just before the build; the build fills it).
// Nothing reads this heading as a version until the build fills it.
export const CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING = "## v{{VERSION}} — {{YYYY-MM-DD}}"

/**
 * When CHANGELOG.md has no section for `version` but carries the placeholder
 * heading, return the changelog with that heading filled with `version` and
 * `releaseDate` (the notes then ship as this build's own); otherwise return it
 * unchanged. `filled` says which happened.
 */
export function fillCodevalancheDesktopChangelogPlaceholder(changelog, version, releaseDate) {
  const source = String(changelog || "")
  const target = normalizeReleaseNotesVersion(version)
  const lines = source.split("\n")
  const index = lines.findIndex((line) => line.replace(/\r$/, "").trim() === CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING)
  if (!target || index < 0 || extractCodevalancheDesktopReleaseNotesSection(source, target)) {
    return { changelog: source, filled: false }
  }
  const carriage = lines[index].endsWith("\r") ? "\r" : ""
  lines[index] = `## v${target} — ${releaseDate}${carriage}`
  return { changelog: lines.join("\n"), filled: true }
}

/**
 * Return the body of the CHANGELOG section whose `## …` heading matches `version`
 * (everything between that heading and the next `## …` heading, trimmed). The
 * heading line itself is excluded — the card builds "vX Release Notes" from the
 * update feed. Returns "" when no matching section exists.
 */
export function extractCodevalancheDesktopReleaseNotesSection(changelog, version) {
  const target = normalizeReleaseNotesVersion(version)
  if (!target) return ""
  const lines = String(changelog || "").replace(/\r\n?/g, "\n").split("\n")
  let capturing = false
  const body = []
  for (const line of lines) {
    const heading = line.match(/^##\s+(.*)$/)
    if (heading) {
      if (capturing) break // reached the next version section
      if (normalizeReleaseNotesVersion(extractVersionFromHeading(heading[1])) === target) {
        capturing = true
      }
      continue // never include the heading line itself
    }
    if (capturing) body.push(line)
  }
  return body.join("\n").trim()
}

export function buildCodevalancheDesktopUpdatePolicyMarker(version, env = process.env) {
  const targetVersion = normalizeReleaseNotesVersion(version)
  const mode = String(env.CODEVALANCHE_DESKTOP_UPDATE_MODE || "optional").trim().toLowerCase()
  const minimumSupportedVersion = normalizeReleaseNotesVersion(
    env.CODEVALANCHE_DESKTOP_MINIMUM_SUPPORTED_VERSION || targetVersion,
  )
  if (!semver.valid(targetVersion)) {
    throw new Error("invalid_codevalanche_update_target_version")
  }
  if (!['optional', 'mandatory'].includes(mode)) {
    throw new Error("invalid_codevalanche_update_mode")
  }
  if (!semver.valid(minimumSupportedVersion)) {
    throw new Error("invalid_codevalanche_minimum_supported_version")
  }
  if (semver.gt(minimumSupportedVersion, targetVersion)) {
    throw new Error("codevalanche_update_policy_minimum_exceeds_target")
  }
  const policy = {
    mode,
    targetVersion,
    minimumSupportedVersion,
  }
  return `<!-- codevalanche-update-policy-v1:${Buffer.from(JSON.stringify(policy), "utf8").toString("base64url")} -->`
}

export function writeCodevalancheDesktopReleaseNotesArtifact(input) {
  const write = input.writeFileSyncImpl || writeFileSync
  const generated = [input.notes, input.updatePolicyMarker].filter(Boolean).join("\n\n")
  write(input.outputPath, `${generated}\n`, "utf8")
  return generated
}

export function buildCodevalancheDesktopReleaseHistoryArtifact(changelog) {
  return JSON.stringify({
    schemaVersion: RELEASE_HISTORY_ARTIFACT_SCHEMA,
    changelog: String(changelog || ""),
  })
}

function resolveVersion(argv, env) {
  const flagIndex = argv.indexOf("--version")
  const fromFlag = flagIndex >= 0 ? argv[flagIndex + 1] : ""
  if (fromFlag) return fromFlag
  if (env.CODEVALANCHE_DESKTOP_CURRENT_VERSION) return env.CODEVALANCHE_DESKTOP_CURRENT_VERSION
  if (env.npm_package_version) return env.npm_package_version
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
    return pkg.version || ""
  } catch {
    return ""
  }
}

function main() {
  const version = normalizeReleaseNotesVersion(resolveVersion(process.argv.slice(2), process.env))
  const outputPath = path.join(repoRoot, GENERATED_RELATIVE_PATH)
  mkdirSync(path.dirname(outputPath), { recursive: true })
  const releaseHistoryOutputPath = path.join(repoRoot, RELEASE_HISTORY_GENERATED_RELATIVE_PATH)
  let notes = ""
  let changelog = ""
  try {
    const placeholder = fillCodevalancheDesktopChangelogPlaceholder(
      readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8"),
      version,
      new Date().toISOString().slice(0, 10),
    )
    changelog = placeholder.changelog
    if (placeholder.filled) {
      console.warn(
        `[release-notes] filled the ${CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING} section with v${version};`
        + " replace that heading in CHANGELOG.md with the same version once this build is published",
      )
    }
    notes =extractCodevalancheDesktopReleaseNotesSection(changelog, version)
    if (!notes) {
      console.warn(`[release-notes] no CHANGELOG.md section for v${version}; writing empty notes`)
    }
  } catch (error) {
    // No CHANGELOG / unreadable file must not break the build — ship empty notes.
    console.warn(`[release-notes] could not read CHANGELOG.md: ${error && error.message}; writing empty notes`)
  }
  const updatePolicyMarker = buildCodevalancheDesktopUpdatePolicyMarker(version, process.env)
  try {
    const generated = writeCodevalancheDesktopReleaseNotesArtifact({
      outputPath,
      notes,
      updatePolicyMarker,
    })
    const releaseHistoryArtifact = buildCodevalancheDesktopReleaseHistoryArtifact(changelog)
    writeFileSync(releaseHistoryOutputPath, `${releaseHistoryArtifact}\n`, "utf8")
    console.log(`[release-notes] wrote ${GENERATED_RELATIVE_PATH} for v${version} (${generated.length} chars)`)
    console.log(`[release-notes] wrote ${RELEASE_HISTORY_GENERATED_RELATIVE_PATH} (${releaseHistoryArtifact.length} chars)`)
  } catch (error) {
    console.error(`[release-notes] could not write release artifacts: ${error && error.message}`)
    throw error
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main()
}
