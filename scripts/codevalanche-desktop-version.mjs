import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * The Codevalanche Desktop version (owner 20 Oct 2026: simple numbering from
 * 1.0.0). One source of truth, package.json "version", always three plain
 * numbers with no suffix: the Windows installer (VIProductVersion, its
 * SemverCompare of DisplayVersion) and the updater both need that. Each EXE
 * gets its own number, committed before the build:
 *   npm run desktop:version:next              1.0.0 -> 1.0.1
 *   npm run desktop:version:next -- --minor   1.0.4 -> 1.1.0
 *   npm run desktop:version:next -- --set 2.0.0
 * The commit sha rides on the build label, never in the version.
 *
 * Owner 13 Nov 2026: test builds between two public releases carry a fourth
 * number (1.1.69.1, 1.1.69.2 …) and only a stabilised public release moves
 * the third, so the website never jumps. The fourth number is kept as SemVer
 * build metadata (`1.1.69+1`): Tauri turns it into VIProductVersion 1.1.69.1,
 * and every updater comparison reads 1.1.69+1 equal to 1.1.69, so a test build
 * is never offered as an update. People see it written `1.1.69.1`.
 *   npm run desktop:version:next -- --build   1.1.69 -> 1.1.69+1 -> 1.1.69+2
 */

// Windows keeps each part of a file/product version in 16 bits, so a part
// above 65535 cannot reach VIProductVersion intact.
const MAX_PART = 65535
const PLAIN_VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(?:\+([1-9]\d{0,4}))?$/u

/**
 * [major, minor, patch] of a plain version, or null. A test build's fourth
 * number (`x.y.z+N`) is read by `parseCodevalancheDesktopBuildNumber`.
 */
export function parseCodevalancheDesktopVersion(value) {
  const match = PLAIN_VERSION.exec(String(value ?? ""))
  if (!match) return null
  const parts = match.slice(1, 5).map((part) => Number(part ?? 0))
  return parts.every((part) => part <= MAX_PART) ? parts.slice(0, 3) : null
}

/** The test build's fourth number (0 for a public release), or null when `value` is not a version. */
export function parseCodevalancheDesktopBuildNumber(value) {
  if (!parseCodevalancheDesktopVersion(value)) return null
  return Number(PLAIN_VERSION.exec(String(value))[4] ?? 0)
}

/** `1.1.69+1` -> `1.1.69.1`, the way people read it; a public `1.1.69` stays as it is. */
export function displayCodevalancheDesktopVersion(value) {
  const build = parseCodevalancheDesktopBuildNumber(value)
  if (build === null) return String(value ?? "")
  const core = parseCodevalancheDesktopVersion(value).join(".")
  return build ? `${core}.${build}` : core
}

/** `1.1.69.1` (as people write it) -> `1.1.69+1`; anything else is returned as given. */
export function canonicalCodevalancheDesktopVersion(value) {
  const text = String(value ?? "").trim().replace(/^v/iu, "")
  const four = /^(\d+\.\d+\.\d+)\.(\d+)$/u.exec(text)
  return four ? `${four[1]}+${four[2]}` : text
}

/**
 * The packaged build's artifact version: `<version>-<label>`. A test build's
 * fourth number is SemVer build metadata and stays last, so 1.1.69+1 built as
 * stable-<sha> is 1.1.69-stable-<sha>+1: the updater reads it equal to 1.1.69
 * (codevalancheDesktopUpdateStatus.ts) and the shell checks it the same way
 * (commands/authorities/mod.rs `read_packaged_build_identity`).
 */
export function composeCodevalancheDesktopArtifactVersion(version, buildLabel) {
  const text = String(version ?? "")
  if (!buildLabel) return text
  const plus = text.indexOf("+")
  return plus < 0 ? `${text}-${buildLabel}` : `${text.slice(0, plus)}-${buildLabel}${text.slice(plus)}`
}

/**
 * What a test build changes in the installer: zlib packs in about two minutes
 * where LZMA needs eight, for a file a quarter larger. The installed files are
 * the same. A public version changes nothing and stays on LZMA.
 */
export function codevalancheDesktopTestBuildInstaller(version) {
  return parseCodevalancheDesktopBuildNumber(assertCodevalancheDesktopVersion(version)) ? { compression: "zlib" } : {}
}

export function assertCodevalancheDesktopVersion(value, source = "version") {
  if (!parseCodevalancheDesktopVersion(value)) {
    throw new Error(`[desktop-version] ${source} must be three plain numbers (x.y.z, each at most ${MAX_PART}), or a test build x.y.z.N, got: ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Numeric order of two versions: -1, 0 or 1 for left below, equal to or above
 * right. Only the leading x.y.z counts, so an older stamped version
 * (0.2.10026-dev-<sha>) still compares by its numbers; never by string order.
 */
export function compareCodevalancheDesktopReleaseNumbers(left, right) {
  const read = (value) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+(\d+))?/u.exec(String(value ?? "").trim())
    if (!match) throw new Error(`[desktop-version] not a version: ${JSON.stringify(value)}`)
    return match.slice(1, 5).map((part) => BigInt(part ?? 0))
  }
  const a = read(left)
  const b = read(right)
  // The fourth place is a test build's number: 1.1.69 < 1.1.69+1 < 1.1.69+2 < 1.1.70.
  for (let index = 0; index < 4; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1
  }
  return 0
}

/**
 * The next version: patch + 1 by default (a public release; any test number
 * is dropped), `minor` -> x.(y+1).0, `build` -> the next test build x.y.z+(N+1),
 * `set` -> exactly that (`1.1.69.1` is accepted for `1.1.69+1`).
 */
export function nextCodevalancheDesktopVersion(current, request = { kind: "patch" }) {
  const parts = parseCodevalancheDesktopVersion(current)
  if (!parts) assertCodevalancheDesktopVersion(current, "current version")
  const [major, minor, patch] = parts
  let next
  if (request.kind === "set") next = assertCodevalancheDesktopVersion(canonicalCodevalancheDesktopVersion(request.version), "--set")
  else if (request.kind === "build") next = `${major}.${minor}.${patch}+${parseCodevalancheDesktopBuildNumber(current) + 1}`
  else if (request.kind === "minor") next = `${major}.${minor + 1}.0`
  else if (request.kind === "patch") next = `${major}.${minor}.${patch + 1}`
  else throw new Error(`[desktop-version] unknown bump: ${request.kind}`)
  assertCodevalancheDesktopVersion(next, "next version")
  if (compareCodevalancheDesktopReleaseNumbers(next, current) <= 0) {
    throw new Error(`[desktop-version] ${next} is not greater than the current ${current}`)
  }
  return next
}

// Every file that declares the app version. Each reader returns the declared
// version (or null when the declaration is missing) and each writer replaces
// only that one declaration.
const CARGO_PACKAGE_VERSION = /^(\[package\][^[]*?^version\s*=\s*")([^"]*)(")/mu
const shellLockEntry = /^(\[\[package\]\]\r?\nname = "codevalanche-desktop-shell"\r?\nversion = ")([^"]*)(")/mu
const jsonVersion = /^(\{\s*(?:"[^"]*":\s*"[^"]*",\s*)*?"version":\s*")([^"]*)(")/u

export const CODEVALANCHE_DESKTOP_VERSION_MIRRORS = Object.freeze([
  { file: "package.json", pattern: jsonVersion },
  { file: "desktop/src-tauri/tauri.conf.json", pattern: jsonVersion },
  { file: "desktop/src-tauri/Cargo.toml", pattern: CARGO_PACKAGE_VERSION },
  { file: "desktop/src-tauri/Cargo.lock", pattern: shellLockEntry },
])

/** { file, version } for every mirror, read from `repoRoot`. */
export function readCodevalancheDesktopVersionMirrors(repoRoot, readText = (file) => readFileSync(file, "utf8")) {
  return CODEVALANCHE_DESKTOP_VERSION_MIRRORS.map(({ file, pattern }) => {
    const match = pattern.exec(readText(path.join(repoRoot, file)))
    return { file, version: match ? match[2] : null }
  })
}

/** The one version every mirror declares; throws naming each one that disagrees. */
export function readCodevalancheDesktopVersion(repoRoot, readText) {
  const mirrors = readCodevalancheDesktopVersionMirrors(repoRoot, readText)
  const declared = mirrors[0].version
  assertCodevalancheDesktopVersion(declared, mirrors[0].file)
  const disagreeing = mirrors.filter((mirror) => mirror.version !== declared)
  if (disagreeing.length > 0) {
    throw new Error(`[desktop-version] version mirrors disagree with package.json ${declared}: ${disagreeing.map((m) => `${m.file}=${m.version}`).join(", ")}`)
  }
  return declared
}

/** Rewrites the version line of every mirror, nothing else. */
export function writeCodevalancheDesktopVersion(repoRoot, version, io = {
  readText: (file) => readFileSync(file, "utf8"),
  writeText: (file, text) => writeFileSync(file, text, "utf8"),
}) {
  assertCodevalancheDesktopVersion(version)
  const updated = CODEVALANCHE_DESKTOP_VERSION_MIRRORS.map(({ file, pattern }) => {
    const absolute = path.join(repoRoot, file)
    const text = io.readText(absolute)
    if (!pattern.test(text)) throw new Error(`[desktop-version] no version declaration found in ${file}`)
    return { absolute, text: text.replace(pattern, (_whole, before, _old, after) => `${before}${version}${after}`) }
  })
  // Every file is read and matched before the first write, so a missing
  // declaration leaves all of them untouched.
  for (const { absolute, text } of updated) io.writeText(absolute, text)
  return CODEVALANCHE_DESKTOP_VERSION_MIRRORS.map(({ file }) => file)
}

/**
 * A numbered build must carry a number above the one its own last successful
 * build receipt recorded. Rebuilding the same commit under the same number is
 * the one exception (a re-run of the same source). A rehearsal is not a
 * numbered EXE on either side. Returns null when the build may proceed, or the
 * refusal text.
 */
export function refuseCodevalancheDesktopVersionNotAdvanced({ previousReceipt, version, commit, rehearsal }) {
  if (rehearsal || !previousReceipt || typeof previousReceipt !== "object") return null
  if (previousReceipt.rehearsal === true || typeof previousReceipt.version !== "string") return null
  let order
  try {
    order = compareCodevalancheDesktopReleaseNumbers(version, previousReceipt.version)
  } catch {
    return null
  }
  if (order > 0) return null
  if (order === 0 && commit && previousReceipt.commit === commit) return null
  return `version_not_advanced: ${version} is not greater than ${previousReceipt.version}, the version of the last successful build`
    + `${previousReceipt.commit ? ` (${String(previousReceipt.commit).slice(0, 12)})` : ""}.`
    + " Give this EXE its own number with `npm run desktop:version:next` and commit it before building."
}
