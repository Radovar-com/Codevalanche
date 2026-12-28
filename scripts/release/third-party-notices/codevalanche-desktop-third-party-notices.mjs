// THIRD-PARTY LICENCE NOTICES FOR THE WINDOWS INSTALLER (task #169)
//
// The installer ships third-party code from four places:
//   * Rust crates linked into the shell and every native host - every tracked
//     Cargo.lock, resolved with `cargo metadata --offline --locked`, plus the
//     Rust standard library itself;
//   * npm packages the Next standalone server bundles or traces - the
//     production closure of package-lock.json plus the staged standalone's own
//     node_modules (the tracer also copies dev-only packages it reaches);
//   * prebuilt runtimes copied in whole - the Codex CLI and what it bundles
//     (ripgrep, the voice libraries, the VC++ runtime), whisper.cpp and the
//     llama.cpp chat templates. No Node.js runtime ships: a payload entry
//     under resources/runtime/node/ is unclassified and refused;
//   * third-party source adapted into first-party files (policy list);
//   * models the app downloads only when the user asks for them, whose licence
//     text ships with the app (policy list).
//
// This module reads those LOCAL sources only - lockfiles, the cargo registry
// cache, installed node_modules, the staged payload, vendored texts beside this
// file. It never touches the network. The output is deterministic: the same
// inputs give the same bytes (sorted components, texts deduplicated by content
// and numbered by first use, no timestamps, no absolute paths, UTF-8, LF).
//
// A shipped component without a licence text is an ERROR. The only way past it
// is an explicit, reviewed entry in third-party-notices-policy.json that names
// the component AND its declared licence: a canonical text (the published
// package simply omits its licence file), an attribution statement, coverage by
// another component's text, or "pending" - listed in a PENDING section of the
// file and in the build log, and refused outright by a --publish build. A new
// dependency, a licence change or a new payload destination fails loudly until
// someone reviews it; nothing is skipped silently.

import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME } from "../../codevalanche-desktop-agent-process-host.mjs"
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME } from "../../codevalanche-desktop-claude-permission-bridge.mjs"
import { isCodevalancheElfFile } from "../../codevalanche-desktop-elf.mjs"
import { codevalancheVcRuntimeDestinations } from "../../codevalanche-desktop-vc-runtime.mjs"
import { rustEnvironment } from "../../rust-toolchain.mjs"

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const defaultRepoRoot = path.resolve(moduleDir, "..", "..", "..")

export const CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME = "THIRD-PARTY-NOTICES.txt"
export const CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE = "THIRD-PARTY SOFTWARE NOTICES AND INFORMATION"
export const CODEVALANCHE_THIRD_PARTY_NOTICES_POLICY_PATH = path.join(moduleDir, "third-party-notices-policy.json")
export const CODEVALANCHE_THIRD_PARTY_NOTICES_TEXT_DIR = path.join(moduleDir, "texts")

const POLICY_SCHEMA = "codevalanche.third-party-notices.policy@1"
const ECOSYSTEMS = Object.freeze(["bundled", "download", "source", "cargo", "npm"])
const SECTION_TITLES = Object.freeze({
  bundled: "BUNDLED RUNTIMES AND LIBRARIES",
  download: "MODELS DOWNLOADED ON REQUEST",
  source: "ADAPTED THIRD-PARTY SOURCE CODE",
  cargo: "RUST CRATES",
  npm: "NPM PACKAGES",
})
const RESOLUTIONS = Object.freeze(["canonical-text", "attribution", "covered-by", "pending"])
const NO_ASSERTION = "NOASSERTION"

// Every payload destination the resource map can name, by longest prefix. A
// destination outside this table refuses the build: whoever adds a payload
// entry decides here whether it carries third-party code.
const DESTINATION_CLASSES = Object.freeze([
  [CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME, "notices-file"],
  ["resources/app/.next/standalone/", "next-standalone"],
  // FN-8: the static export of every page. Its client bundles carry npm code
  // (React, Next's client runtime), so the npm lock components are listed.
  ["resources/app/studio-static/", "next-static-export"],
  ["resources/app/.next/standalone/public/", "first-party"],
  ["resources/app/lib/desktop/", "first-party"],
  ["resources/app/desktop/bridge/", "first-party"],
  ["resources/app-icons/", "first-party"],
  ["resources/build-info/", "first-party"],
  ["resources/runtime-packs/", "first-party"],
  ["resources/runtime/codex-job-launcher/", "first-party"],
  ["resources/runtime/codex-cli/", "codex-cli"],
  ["resources/runtime/whisper-server/", "whisper-cpp"],
  // ONNX Runtime for the natural voice and speech detector (the CPU library
  // from the pinned onnxruntime-node); its notice is the onnxruntime-native supplement.
  ["resources/runtime/onnxruntime/", "onnxruntime-native"],
  // The natural voice itself, inside the installer since 11 Nov 2026. Model
  // files, not code: their notices are the policy's `downloadedModels` entries
  // (the voice model and the speech detector), each with its `origin` here.
  ["resources/voice/natural/", "natural-voice"],
  ["resources/runtime/chat-templates/", "llama-cpp-chat-templates"],
  ["resources/runtime/cli-update/", "rust-host"],
  ["resources/runtime/account-credentials/", "rust-host"],
  ["resources/runtime/bridge-tls/", "rust-host"],
  ["resources/runtime/computer-use/", "rust-host"],
  ["resources/runtime/engine-control/", "rust-host"],
  ["resources/runtime/engine-host/", "rust-host"],
  ["resources/runtime/kernel-host/", "rust-host"],
  ["resources/runtime/process-supervisor/", "rust-host"],
  ["resources/runtime/safe-reset/", "rust-host"],
  ["resources/runtime/windows-power/", "rust-host"],
  ["resources/native/", "rust-host"],
  ["resources/codevalanche-playlist-mission-cli.exe", "rust-host"],
  // The agent process helper, at the install root beside the executable.
  [CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME, "rust-host"],
  // The Claude permission bridge, beside it at the install root.
  [CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME, "rust-host"],
  // The Visual C++ runtime DLLs beside whisper-server and ONNX Runtime, so a
  // clean Windows starts them (exact files, inside those components' folders).
  ...codevalancheVcRuntimeDestinations().map((destination) => [destination, "msvc-runtime"]),
])
// A Rust host directory holds the host executable, its napi addon and JSON
// manifests. Anything else (a DLL, a script) is a component nobody reviewed.
const RUST_HOST_FILE_EXTENSIONS = new Set([".exe", ".node", ".json"])

const LICENSE_FILE_NAME = /(?:^|[-_. ])(?:licen[cs]es?|copying|notices?|unlicense|copyright|third[-_ ]?party[-_ ]?notices?)(?:[-_. ]|$)/iu
const LICENSE_DIRECTORY_NAME = /^licen[cs]es?$/iu
const NON_TEXT_EXTENSIONS = new Set([
  ".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".tsx", ".jsx", ".map", ".json", ".rs", ".py", ".c", ".h",
  ".cc", ".cpp", ".hpp", ".exe", ".dll", ".node", ".lib", ".a", ".so", ".dylib", ".pdb", ".png", ".jpg",
  ".jpeg", ".gif", ".svg", ".ico", ".wasm", ".toml", ".yml", ".yaml", ".lock", ".sh", ".ps1", ".bat", ".cmd",
])

export class CodevalancheThirdPartyNoticesError extends Error {
  constructor(code, message, details = []) {
    super(`[third-party-notices] ${code}: ${message}${details.length > 0 ? `\n  ${details.join("\n  ")}` : ""}`)
    this.name = "CodevalancheThirdPartyNoticesError"
    this.code = code
    this.details = details
  }
}

function fail(code, message, details = []) {
  throw new CodevalancheThirdPartyNoticesError(code, message, details)
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function toPosix(value) {
  return String(value).replaceAll("\\", "/")
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareText(left, right) {
  return compareStrings(left.toLowerCase(), right.toLowerCase()) || compareStrings(left, right)
}

function byDirentName(left, right) {
  return compareStrings(left.name, right.name)
}

function readJson(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""))
  } catch (error) {
    fail("third_party_notices_source_unreadable", `${label} is not readable JSON: ${error.message}`)
  }
}

function readJsonIfPresent(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""))
  } catch {
    return null
  }
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

function listDirectory(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true }).sort(byDirentName)
  } catch {
    return []
  }
}

/** Licence texts compared by content: BOM, UTF-16, CRLF and trailing blanks never split one text in two. */
export function normalizeCodevalancheLicenseText(input) {
  let text
  if (Buffer.isBuffer(input)) {
    if (input.length >= 2 && input[0] === 0xff && input[1] === 0xfe) {
      text = input.subarray(2).toString("utf16le")
    } else if (input.length >= 2 && input[0] === 0xfe && input[1] === 0xff) {
      const body = Buffer.from(input.subarray(2, 2 + ((input.length - 2) & ~1)))
      text = body.swap16().toString("utf16le")
    } else {
      text = input.toString("utf8")
    }
  } else {
    text = String(input)
  }
  const lines = text
    .replace(/^\uFEFF/u, "")
    .replaceAll("\u0000", "")
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+$/u, ""))
  while (lines.length > 0 && lines[0].trim() === "") lines.shift()
  while (lines.length > 0 && lines.at(-1).trim() === "") lines.pop()
  return lines.join("\n")
}

export function isCodevalancheLicenseFileName(name) {
  const extension = path.extname(name).toLowerCase()
  if (NON_TEXT_EXTENSIONS.has(extension)) return false
  return LICENSE_FILE_NAME.test(name)
}

/** Licence/notice files at the top of a package directory, plus a top-level LICENSES/ folder. */
function findLicenseFiles(directory) {
  const found = []
  for (const entry of listDirectory(directory)) {
    const full = path.join(directory, entry.name)
    if (entry.isFile() && isCodevalancheLicenseFileName(entry.name)) {
      found.push({ label: entry.name, path: full })
    } else if (entry.isDirectory() && LICENSE_DIRECTORY_NAME.test(entry.name)) {
      for (const inner of listDirectory(full)) {
        if (!inner.isFile() || NON_TEXT_EXTENSIONS.has(path.extname(inner.name).toLowerCase())) continue
        found.push({ label: `${entry.name}/${inner.name}`, path: path.join(full, inner.name) })
      }
    }
  }
  return found
}

function personName(person) {
  if (!person) return null
  const raw = typeof person === "string" ? person : typeof person.name === "string" ? person.name : ""
  const cleaned = raw
    .replace(/\s*<[^>]*>/gu, "")
    .replace(/\s*\([^)]*\)/gu, "")
    .replace(/\S+@\S+\.\S+/gu, "")
    .trim()
  return cleaned.length > 0 ? cleaned : null
}

function repositoryUrl(repository) {
  const raw = typeof repository === "string" ? repository : typeof repository?.url === "string" ? repository.url : ""
  if (!raw) return null
  let url = raw.trim().replace(/^git\+/u, "").replace(/\.git$/u, "")
  if (/^github:/u.test(url)) url = `https://github.com/${url.slice("github:".length)}`
  else if (/^[\w.-]+\/[\w.-]+$/u.test(url)) url = `https://github.com/${url}`
  url = url.replace(/^git:\/\//u, "https://").replace(/^ssh:\/\/git@github\.com\//u, "https://github.com/")
  url = url.replace(/^git@github\.com:/u, "https://github.com/")
  return url
}

function declaredNpmLicense(manifest, lockEntry) {
  const value = manifest?.license ?? lockEntry?.license
  if (typeof value === "string" && value.trim()) return value.trim()
  if (value && typeof value === "object" && typeof value.type === "string") return value.type
  if (Array.isArray(manifest?.licenses) && manifest.licenses.length > 0) {
    const types = manifest.licenses.map((item) => (typeof item === "string" ? item : item?.type)).filter(Boolean)
    if (types.length === 1) return types[0]
    if (types.length > 1) return `(${types.join(" OR ")})`
  }
  return NO_ASSERTION
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export function loadCodevalancheThirdPartyNoticesPolicy({
  policyPath = CODEVALANCHE_THIRD_PARTY_NOTICES_POLICY_PATH,
  textDir = CODEVALANCHE_THIRD_PARTY_NOTICES_TEXT_DIR,
} = {}) {
  const policy = readJson(policyPath, "the third-party notices policy")
  const problems = []
  if (policy.schema !== POLICY_SCHEMA) problems.push(`schema must be ${POLICY_SCHEMA}`)
  const vendoredTexts = new Map()
  for (const [key, entry] of Object.entries(policy.vendoredTexts ?? {})) {
    const file = path.join(textDir, String(entry?.file ?? ""))
    if (!entry?.file || !isFile(file)) {
      problems.push(`vendored text ${key}: file ${entry?.file} is missing`)
      continue
    }
    const text = normalizeCodevalancheLicenseText(readFileSync(file))
    // Hashed AFTER normalization so a CRLF checkout does not read as tampering.
    if (sha256(text) !== entry.sha256) problems.push(`vendored text ${key}: content does not match its reviewed sha256`)
    if (!entry.provenance) problems.push(`vendored text ${key}: provenance is required`)
    vendoredTexts.set(key, { key, file: entry.file, text })
  }
  const exceptions = Array.isArray(policy.exceptions) ? policy.exceptions : []
  for (const [index, entry] of exceptions.entries()) {
    const label = `exception #${index} (${entry?.ecosystem}:${entry?.name})`
    if (!ECOSYSTEMS.includes(entry?.ecosystem)) problems.push(`${label}: unknown ecosystem`)
    if (typeof entry?.name !== "string" || entry.name.length === 0) problems.push(`${label}: name is required`)
    if (typeof entry?.license !== "string" || entry.license.length === 0) problems.push(`${label}: license is required`)
    if (!RESOLUTIONS.includes(entry?.resolution)) problems.push(`${label}: unknown resolution ${entry?.resolution}`)
    if (typeof entry?.reason !== "string" || entry.reason.length === 0) problems.push(`${label}: reason is required`)
    if (typeof entry?.reviewed !== "string" || entry.reviewed.length === 0) problems.push(`${label}: reviewed is required`)
    if (entry?.targetOs !== undefined && (entry.ecosystem !== "cargo" || !["windows", "linux", "macos"].includes(entry.targetOs))) {
      problems.push(`${label}: targetOs must be windows, linux or macos on a Cargo exception`)
    }
    validateResolution(entry, label, vendoredTexts, problems)
  }
  for (const [index, entry] of (policy.supplements ?? []).entries()) {
    const label = `supplement #${index} (${entry?.id})`
    if (!entry?.id || !entry?.name || !entry?.license || !entry?.reason || !entry?.reviewed) {
      problems.push(`${label}: id, name, license, reason and reviewed are required`)
    }
    if (!ECOSYSTEMS.includes(entry?.trigger?.ecosystem) || !entry?.trigger?.name
      || (entry.trigger.payloadFile !== undefined && typeof entry.trigger.payloadFile !== "string")) {
      problems.push(`${label}: trigger is invalid`)
    }
    if (!RESOLUTIONS.includes(entry?.resolution) || entry.resolution === "covered-by") {
      problems.push(`${label}: resolution must be canonical-text, attribution or pending`)
    }
    validateResolution(entry, label, vendoredTexts, problems)
  }
  for (const [name, entry] of Object.entries(policy.codexVoiceLibraries ?? {})) {
    if (!entry?.license || !Array.isArray(entry?.texts) || entry.texts.length === 0) {
      problems.push(`codex voice library ${name}: license and texts are required`)
    }
  }
  for (const [index, entry] of (policy.adaptedSources ?? []).entries()) {
    const label = `adapted source #${index} (${entry?.name})`
    if (!entry?.name || !entry?.version || !entry?.license || !Array.isArray(entry?.usedIn) || !entry?.reviewed) {
      problems.push(`${label}: name, version, license, usedIn and reviewed are required`)
    }
    if (!entry?.text && entry?.resolution !== "pending") problems.push(`${label}: a text path or resolution "pending" is required`)
    if (entry?.resolution === "pending" && !entry?.reason) problems.push(`${label}: a pending entry needs a reason`)
  }
  for (const [index, entry] of (policy.downloadedModels ?? []).entries()) {
    const label = `downloaded model #${index} (${entry?.name})`
    if (!entry?.name || !entry?.version || !entry?.license || !entry?.text || !entry?.reviewed) {
      problems.push(`${label}: name, version, license, text and reviewed are required`)
    }
  }
  for (const [index, entry] of (policy.excludedCargoLockfiles ?? []).entries()) {
    if (!entry?.path || !entry?.reason) problems.push(`excluded Cargo.lock #${index}: path and reason are required`)
  }
  if (problems.length > 0) fail("third_party_notices_policy_invalid", "the policy file is invalid", problems)
  return { ...policy, exceptions, vendoredTexts }
}

function validateResolution(entry, label, vendoredTexts, problems) {
  if (entry?.resolution === "canonical-text") {
    if (!Array.isArray(entry.texts) || entry.texts.length === 0) problems.push(`${label}: canonical-text needs texts`)
    for (const key of entry.texts ?? []) {
      if (!vendoredTexts.has(key)) problems.push(`${label}: vendored text ${key} is not declared`)
    }
  }
  if (entry?.resolution === "attribution" && (typeof entry.statement !== "string" || entry.statement.length === 0)) {
    problems.push(`${label}: attribution needs a statement`)
  }
  if (entry?.resolution === "covered-by" && (!ECOSYSTEMS.includes(entry?.coveredBy?.ecosystem) || !entry?.coveredBy?.name)) {
    problems.push(`${label}: covered-by needs coveredBy.ecosystem and coveredBy.name`)
  }
}

function exceptionNameMatches(pattern, name) {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name
}

function rustHostTargetOs(rustHost) {
  return /-windows-/u.test(rustHost) ? "windows"
    : /-linux-/u.test(rustHost) ? "linux"
      : /-apple-darwin$/u.test(rustHost) ? "macos" : null
}

function exceptionAppliesToTarget(entry, rustHost) {
  if (entry.targetOs === undefined) return true
  return entry.targetOs === rustHostTargetOs(rustHost)
}

// ---------------------------------------------------------------------------
// Component registry
// ---------------------------------------------------------------------------

class ComponentRegistry {
  constructor() {
    this.byKey = new Map()
  }

  add(component) {
    const key = `${component.ecosystem}\u0000${component.name}\u0000${component.version}`
    const existing = this.byKey.get(key)
    if (!existing) {
      this.byKey.set(key, {
        ecosystem: component.ecosystem,
        name: component.name,
        version: component.version,
        license: component.license || NO_ASSERTION,
        homepage: component.homepage ?? null,
        holders: [...new Set(component.holders ?? [])],
        origins: new Set(component.origins ?? []),
        notes: [...new Set(component.notes ?? [])],
        textFiles: [...(component.textFiles ?? [])],
        generatedTexts: [...(component.generatedTexts ?? [])],
        fallbackTextFiles: [...(component.fallbackTextFiles ?? [])],
        directException: component.directException ?? null,
      })
      return
    }
    if (existing.license === NO_ASSERTION) existing.license = component.license || NO_ASSERTION
    else if (component.license && component.license !== NO_ASSERTION && component.license !== existing.license) {
      fail(
        "third_party_notices_license_conflict",
        `${component.ecosystem} ${component.name}@${component.version} is declared under two licences`,
        [existing.license, component.license],
      )
    }
    existing.homepage ??= component.homepage ?? null
    for (const holder of component.holders ?? []) if (!existing.holders.includes(holder)) existing.holders.push(holder)
    for (const origin of component.origins ?? []) existing.origins.add(origin)
    for (const note of component.notes ?? []) if (!existing.notes.includes(note)) existing.notes.push(note)
    for (const file of component.textFiles ?? []) {
      if (!existing.textFiles.some((known) => known.path === file.path)) existing.textFiles.push(file)
    }
    for (const file of component.fallbackTextFiles ?? []) {
      if (!existing.fallbackTextFiles.some((known) => known.path === file.path)) existing.fallbackTextFiles.push(file)
    }
    existing.generatedTexts.push(...(component.generatedTexts ?? []))
    existing.directException ??= component.directException ?? null
  }

  has(ecosystem, name) {
    for (const component of this.byKey.values()) {
      if (component.ecosystem === ecosystem && component.name === name) return true
    }
    return false
  }

  find(ecosystem, name) {
    return [...this.byKey.values()].filter((component) => component.ecosystem === ecosystem && component.name === name)
  }

  list() {
    return [...this.byKey.values()]
  }
}

// ---------------------------------------------------------------------------
// Commands (cargo, rustc, git) - injectable for tests
// ---------------------------------------------------------------------------

function defaultRunCommand(command, args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim().split(/\r?\n/u).slice(-6).join(" | ")
        reject(new Error(`${command} ${args.join(" ")} failed: ${detail}`))
        return
      }
      resolve(stdout)
    })
  })
}

async function readRustToolchain({ repoRoot, runCommand, env }) {
  let versionOutput
  let sysrootOutput
  try {
    versionOutput = await runCommand("rustc", ["-vV"], { cwd: repoRoot, env })
    sysrootOutput = await runCommand("rustc", ["--print", "sysroot"], { cwd: repoRoot, env })
  } catch (error) {
    fail("third_party_notices_rust_toolchain_unavailable", `the Rust toolchain could not be queried: ${error.message}`)
  }
  const release = /^release:\s*(\S+)/mu.exec(versionOutput)?.[1]
  const host = /^host:\s*(\S+)/mu.exec(versionOutput)?.[1]
  if (!release || !host) fail("third_party_notices_rust_toolchain_unavailable", "rustc -vV did not report release and host")
  return { release, host, sysroot: String(sysrootOutput).trim() }
}

// ---------------------------------------------------------------------------
// Rust: every tracked Cargo.lock, normal (shipped) dependency closure only
// ---------------------------------------------------------------------------

export function codevalancheCargoShippedPackages(metadata) {
  const packages = new Map((metadata.packages ?? []).map((pkg) => [pkg.id, pkg]))
  const nodes = new Map((metadata.resolve?.nodes ?? []).map((node) => [node.id, node]))
  const seen = new Set()
  const stack = [...(metadata.workspace_members ?? [])]
  while (stack.length > 0) {
    const id = stack.pop()
    if (seen.has(id)) continue
    const pkg = packages.get(id)
    if (!pkg) fail("third_party_notices_cargo_metadata_invalid", `cargo metadata names an unknown package ${id}`)
    // A proc-macro runs inside the compiler; none of its code reaches a binary.
    if ((pkg.targets ?? []).some((target) => (target.kind ?? []).includes("proc-macro"))) continue
    seen.add(id)
    for (const dependency of nodes.get(id)?.deps ?? []) {
      const kinds = Array.isArray(dependency.dep_kinds) && dependency.dep_kinds.length > 0
        ? dependency.dep_kinds
        : [{ kind: null }]
      // Normal dependencies only: build-dependencies and dev-dependencies never ship.
      if (kinds.some((kind) => kind.kind === null)) stack.push(dependency.pkg)
    }
  }
  return [...seen].map((id) => packages.get(id))
}

async function collectCargoComponents(registry, context) {
  const { repoRoot, policy, runCommand, env, rust } = context
  let listing
  try {
    listing = await runCommand("git", ["-C", repoRoot, "ls-files", "-z", "--", "*Cargo.lock"], { cwd: repoRoot, env })
  } catch (error) {
    fail("third_party_notices_cargo_lockfiles_unlisted", `git could not list the tracked Cargo.lock files: ${error.message}`)
  }
  const excluded = new Map((policy.excludedCargoLockfiles ?? []).map((entry) => [entry.path, entry]))
  const tracked = String(listing).split("\0").map((entry) => toPosix(entry.trim())).filter((entry) => path.posix.basename(entry) === "Cargo.lock").sort(compareStrings)
  for (const lockfile of excluded.keys()) {
    if (!tracked.includes(lockfile)) context.warnings.push(`excluded Cargo.lock ${lockfile} is no longer tracked`)
  }
  const lockfiles = tracked.filter((lockfile) => !excluded.has(lockfile))
  if (lockfiles.length === 0) fail("third_party_notices_cargo_lockfiles_unlisted", "no tracked Cargo.lock was found")
  const repoPrefix = `${path.resolve(repoRoot).toLowerCase()}${path.sep}`
  const results = await Promise.all(lockfiles.map(async (lockfile) => {
    const manifestPath = path.join(repoRoot, ...path.posix.dirname(lockfile).split("/"), "Cargo.toml")
    let stdout
    try {
      stdout = await runCommand("cargo", [
        "metadata", "--format-version", "1", "--locked", "--offline", "--all-features",
        "--filter-platform", rust.host, "--manifest-path", manifestPath,
      ], { cwd: repoRoot, env })
    } catch (error) {
      fail(
        "third_party_notices_cargo_metadata_failed",
        `cargo metadata failed for ${lockfile} (offline: every crate must already be in the local registry cache)`,
        [error.message],
      )
    }
    let metadata
    try {
      metadata = JSON.parse(stdout)
    } catch (error) {
      fail("third_party_notices_cargo_metadata_invalid", `cargo metadata for ${lockfile} is not JSON: ${error.message}`)
    }
    return { lockfile, packages: codevalancheCargoShippedPackages(metadata) }
  }))
  const counts = {}
  for (const { lockfile, packages } of results) {
    counts[lockfile] = 0
    for (const pkg of packages) {
      const manifestPath = path.resolve(pkg.manifest_path)
      if (pkg.source === null || pkg.source === undefined) {
        if (!`${manifestPath.toLowerCase()}`.startsWith(repoPrefix)) {
          fail(
            "third_party_notices_path_dependency_outside_repo",
            `${pkg.name}@${pkg.version} is a path dependency outside the repository; it cannot be classified as first-party`,
            [lockfile],
          )
        }
        continue
      }
      counts[lockfile] += 1
      const directory = path.dirname(manifestPath)
      const textFiles = findLicenseFiles(directory)
      if (pkg.license_file) {
        const declared = path.resolve(directory, pkg.license_file)
        if (isFile(declared) && !textFiles.some((file) => path.resolve(file.path) === declared)) {
          textFiles.push({ label: toPosix(pkg.license_file), path: declared })
        }
      }
      registry.add({
        ecosystem: "cargo",
        name: pkg.name,
        version: pkg.version,
        license: pkg.license || (pkg.license_file ? `SEE LICENSE IN ${toPosix(pkg.license_file)}` : NO_ASSERTION),
        homepage: pkg.repository || pkg.homepage || `https://crates.io/crates/${pkg.name}/${pkg.version}`,
        holders: (pkg.authors ?? []).map(personName).filter(Boolean),
        origins: [lockfile],
        textFiles,
      })
    }
  }
  return { lockfiles, excluded: [...excluded.keys()].sort(compareStrings), counts }
}

/** The Rust standard library is statically linked into every Rust executable. */
function collectRustStandardLibrary(registry, { rust }) {
  const copyright = path.join(rust.sysroot, "share", "doc", "rust", "COPYRIGHT-library.html")
  const generatedTexts = []
  if (isFile(copyright)) {
    generatedTexts.push({
      label: "COPYRIGHT-library.html (Rust toolchain)",
      text: codevalancheHtmlToText(readFileSync(copyright, "utf8")),
    })
  }
  registry.add({
    ecosystem: "bundled",
    name: "Rust standard library",
    version: rust.release,
    license: "MIT OR Apache-2.0",
    homepage: "https://www.rust-lang.org/",
    origins: ["rust-toolchain"],
    notes: [`statically linked into every Rust executable (toolchain ${rust.host})`],
    generatedTexts,
  })
}

/** Plain text from the toolchain's HTML copyright page; <pre> blocks keep their layout. */
export function codevalancheHtmlToText(html) {
  const decode = (value) => value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (match, entity) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16))
    if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10))
    return { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©" }[lower] ?? match
  })
  const flow = (fragment) => decode(fragment
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/giu, "")
    .replace(/\s+/gu, " ")
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/giu, (match, href, label) => {
      const text = label.replace(/<[^>]+>/gu, "").trim()
      return text === href || href.startsWith("#") ? text : `${text} (${href})`
    })
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<\/?(?:p|div|ul|ol|table|tr|section|body|html)\b[^>]*>|<br\s*\/?>/giu, "\n")
    .replace(/<h[1-6]\b[^>]*>/giu, "\n\n")
    .replace(/<\/h[1-6]>/giu, "\n\n")
    .replace(/<[^>]+>/gu, ""))
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
  const parts = []
  const pre = /<pre\b[^>]*>([\s\S]*?)<\/pre>/giu
  let last = 0
  for (let match = pre.exec(html); match; match = pre.exec(html)) {
    parts.push(flow(html.slice(last, match.index)))
    parts.push(`\n${decode(match[1].replace(/<[^>]+>/gu, ""))}\n`)
    last = pre.lastIndex
  }
  parts.push(flow(html.slice(last)).replace(/<!DOCTYPE[^>]*>/giu, ""))
  return normalizeCodevalancheLicenseText(parts.join("").replace(/\n{3,}/gu, "\n\n"))
}

// ---------------------------------------------------------------------------
// npm: package-lock.json production closure, and staged node_modules trees
// ---------------------------------------------------------------------------

function readNpmLock(repoRoot) {
  const lockPath = path.join(repoRoot, "package-lock.json")
  const lock = readJson(lockPath, "package-lock.json")
  if (!lock.packages || typeof lock.packages !== "object" || Number(lock.lockfileVersion) < 2) {
    fail("third_party_notices_npm_lock_unsupported", "package-lock.json must be lockfileVersion 2 or 3")
  }
  // name@version -> installed directory, for staged copies that lost their licence file.
  const installed = new Map()
  for (const key of Object.keys(lock.packages).sort(compareStrings)) {
    if (!/(?:^|\/)node_modules\//u.test(key)) continue
    const directory = path.join(repoRoot, ...key.split("/"))
    const manifest = readJsonIfPresent(path.join(directory, "package.json"))
    if (!manifest?.name || !manifest?.version) continue
    const identity = `${manifest.name}@${manifest.version}`
    if (!installed.has(identity)) installed.set(identity, directory)
  }
  return { lock, installed }
}

function npmComponent({ directory, manifest, lockEntry, origin, notes = [], fallbackDirectories = [] }) {
  const name = manifest.name
  const version = manifest.version
  const license = declaredNpmLicense(manifest, lockEntry)
  const textFiles = findLicenseFiles(directory)
  const seeLicense = /^SEE LICEN[CS]E IN (.+)$/iu.exec(license)?.[1]
  if (seeLicense) {
    const declared = path.resolve(directory, seeLicense.trim())
    if (isFile(declared) && !textFiles.some((file) => path.resolve(file.path) === declared)) {
      textFiles.push({ label: toPosix(seeLicense.trim()), path: declared })
    }
  }
  const fallbackTextFiles = []
  for (const fallback of fallbackDirectories) {
    if (path.resolve(fallback) === path.resolve(directory)) continue
    fallbackTextFiles.push(...findLicenseFiles(fallback))
  }
  // Canvas publishes this native binary separately from the JS distribution
  // that carries their shared licence. Use only the actual installed parent's
  // text after checking the complete distribution identity; no template or
  // missing-text exception stands in for the upstream copyright notice.
  if (name === "@napi-rs/canvas-win32-x64-msvc" && license !== NO_ASSERTION) {
    const repository = repositoryUrl(manifest.repository)
    for (const sibling of [directory, ...fallbackDirectories]) {
      const parentDirectory = path.join(path.dirname(sibling), "canvas")
      const parent = readJsonIfPresent(path.join(parentDirectory, "package.json"))
      if (parent?.name !== "@napi-rs/canvas" || parent.version !== version
        || parent.optionalDependencies?.[name] !== version
        || declaredNpmLicense(parent) !== license || !repository
        || repositoryUrl(parent.repository) !== repository) continue
      const parentTexts = findLicenseFiles(parentDirectory)
      if (parentTexts.length === 0) continue
      fallbackTextFiles.push(...parentTexts)
      notes.push(`licence carried by the matching @napi-rs/canvas ${version} distribution`)
      break
    }
  }
  const holders = [personName(manifest.author), ...(Array.isArray(manifest.contributors) ? manifest.contributors.slice(0, 3).map(personName) : [])]
    .filter(Boolean)
  return {
    ecosystem: "npm",
    name,
    version,
    license,
    homepage: repositoryUrl(manifest.repository) || (typeof manifest.homepage === "string" ? manifest.homepage : null)
      || `https://www.npmjs.com/package/${name}/v/${version}`,
    holders: manifest.author ? holders.slice(0, 1) : holders,
    origins: [origin],
    notes,
    textFiles,
    fallbackTextFiles,
  }
}

function collectNpmLockComponents(registry, { repoRoot, npmLock }) {
  let count = 0
  for (const key of Object.keys(npmLock.lock.packages).sort(compareStrings)) {
    if (!/(?:^|\/)node_modules\//u.test(key)) continue // the root project and workspaces are first-party
    const entry = npmLock.lock.packages[key]
    if (entry.link) continue // a workspace link, first-party
    if (entry.dev) continue // the development tree is never shipped unless the tracer copies it
    const directory = path.join(repoRoot, ...key.split("/"))
    const manifest = readJsonIfPresent(path.join(directory, "package.json"))
    if (!manifest) {
      // Optional platform packages for other systems are legitimately absent.
      if (entry.optional || entry.devOptional || entry.peer) continue
      fail(
        "third_party_notices_npm_not_installed",
        `${key} is a production dependency in package-lock.json but is not installed; run npm ci first`,
      )
    }
    if (entry.version && manifest.version !== entry.version) {
      fail(
        "third_party_notices_npm_lock_drift",
        `${key} is installed at ${manifest.version} but package-lock.json pins ${entry.version}; run npm ci first`,
      )
    }
    const installName = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)
    registry.add(npmComponent({
      directory,
      manifest: { ...manifest, name: manifest.name || entry.name || installName },
      lockEntry: entry,
      origin: "package-lock.json",
      notes: manifest.name && manifest.name !== installName ? [`installed as ${installName}`] : [],
    }))
    count += 1
  }
  return count
}

/**
 * Every package root inside a staged node_modules tree (scoped packages,
 * nested node_modules, Turbopack's `.next/node_modules/<name>-<hash>` aliases),
 * plus the third-party code Next vendors under next/dist/compiled.
 */
function collectStagedNodeModules(registry, { root, origin, repoRoot, npmLock, repoMirror, payloadFileNames }) {
  let count = 0
  const stack = [root]
  while (stack.length > 0) {
    const directory = stack.pop()
    const entries = listDirectory(directory)
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(path.join(directory, entry.name))
      else if (entry.isFile()) payloadFileNames.add(entry.name.toLowerCase())
    }
    const parent = path.basename(path.dirname(directory))
    const grandparent = path.basename(path.dirname(path.dirname(directory)))
    const name = path.basename(directory)
    const isPackageRoot = (parent === "node_modules" && !name.startsWith(".") && !name.startsWith("@"))
      || (grandparent === "node_modules" && parent.startsWith("@"))
    if (!isPackageRoot) continue
    const relative = toPosix(path.relative(root, directory))
    const mirror = repoMirror ? path.join(repoRoot, ...relative.split("/")) : null
    let manifest = readJsonIfPresent(path.join(directory, "package.json"))
    if (!manifest?.name || !manifest?.version) {
      const mirrored = mirror ? readJsonIfPresent(path.join(mirror, "package.json")) : null
      if (!mirrored?.name || !mirrored?.version) {
        fail(
          "third_party_notices_staged_package_unidentified",
          `${origin}: ${relative} has no package.json with a name and version, so its licence cannot be found`,
        )
      }
      manifest = mirrored
    }
    const identity = `${manifest.name}@${manifest.version}`
    const fallbackDirectories = []
    if (mirror && readJsonIfPresent(path.join(mirror, "package.json"))?.version === manifest.version) {
      fallbackDirectories.push(mirror)
    }
    const installed = npmLock?.installed.get(identity)
    if (installed) fallbackDirectories.push(installed)
    registry.add(npmComponent({ directory, manifest, origin, fallbackDirectories }))
    count += 1
    if (manifest.name === "next") {
      count += collectNextCompiled(registry, { directory, nextVersion: manifest.version, origin, fallbackDirectories })
    }
  }
  return count
}

function collectNextCompiled(registry, { directory, nextVersion, origin, fallbackDirectories }) {
  const compiledRoot = path.join(directory, "dist", "compiled")
  const vendored = []
  for (const entry of listDirectory(compiledRoot)) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith("@")) {
      for (const inner of listDirectory(path.join(compiledRoot, entry.name))) {
        if (inner.isDirectory()) vendored.push(`${entry.name}/${inner.name}`)
      }
    } else {
      vendored.push(entry.name)
    }
  }
  for (const relative of vendored) {
    const vendoredDirectory = path.join(compiledRoot, ...relative.split("/"))
    let manifest = readJsonIfPresent(path.join(vendoredDirectory, "package.json"))
    if (!manifest?.name) {
      const nested = listDirectory(vendoredDirectory).find((entry) => entry.isDirectory()
        && readJsonIfPresent(path.join(vendoredDirectory, entry.name, "package.json"))?.name)
      manifest = nested ? readJsonIfPresent(path.join(vendoredDirectory, nested.name, "package.json")) : null
    }
    const fallbacks = fallbackDirectories.map((fallback) => path.join(fallback, "dist", "compiled", ...relative.split("/")))
    const component = npmComponent({
      directory: vendoredDirectory,
      manifest: {
        ...(manifest ?? {}),
        name: manifest?.name || relative,
        version: manifest?.version || `vendored in next ${nextVersion}`,
        repository: manifest?.repository,
      },
      origin: `${origin} (next/dist/compiled)`,
      notes: [`compiled into next ${nextVersion} (next/dist/compiled/${relative})`],
      fallbackDirectories: fallbacks,
    })
    if (!manifest?.repository && !manifest?.homepage) component.homepage = null
    registry.add(component)
  }
  return vendored.length
}

// ---------------------------------------------------------------------------
// Bundled runtimes
// ---------------------------------------------------------------------------

function collectCodexCli(registry, { sourceDir, policy }) {
  const manifest = readJson(path.join(sourceDir, "codevalanche-codex-cli-package.json"), "the staged Codex CLI package manifest")
  const engineVersion = String(manifest.engineVersion || "")
  const packageName = String(manifest.packageName || "")
  if (!engineVersion || !packageName) fail("third_party_notices_source_unreadable", "the Codex CLI package manifest has no engine version")
  // The executables come from the platform package (an npm alias of the main
  // package at "<version>-<platform>"); it merges with package-lock's own entry.
  registry.add({
    ecosystem: "npm",
    name: String(manifest.platformPackageName || packageName),
    version: String(manifest.platformPackageVersion || engineVersion),
    license: "Apache-2.0",
    homepage: "https://github.com/openai/codex",
    holders: ["OpenAI"],
    origins: ["resources/runtime/codex-cli"],
    notes: [`the Codex CLI executables (${manifest.targetTriple ?? "windows"}) shipped in resources/runtime/codex-cli`],
    textFiles: findLicenseFiles(sourceDir),
  })
  const ripgrep = ["rg.exe", "rg"].find((name) => isFile(path.join(sourceDir, "codex-path", name)))
  if (ripgrep) {
    registry.add({
      ecosystem: "bundled",
      name: "ripgrep",
      version: `as bundled with ${packageName} ${engineVersion}`,
      license: "Unlicense OR MIT",
      homepage: "https://github.com/BurntSushi/ripgrep",
      origins: ["resources/runtime/codex-cli"],
      notes: [`${ripgrep}, bundled by the Codex CLI (codex-path/${ripgrep})`],
      textFiles: findLicenseFiles(path.join(sourceDir, "codex-path")),
    })
  }
  const voiceDir = path.join(sourceDir, "codex-resources", "voice")
  if (!isDirectory(voiceDir)) return
  const notice = path.join(voiceDir, "NOTICE.md")
  if (!isFile(notice)) fail("third_party_notices_missing_license_text", "the Codex voice runtime ships without its NOTICE.md")
  const sourcesFile = path.join(voiceDir, "sources.json")
  const sources = readJson(sourcesFile, "the Codex voice sources.json").sources ?? []
  const reviewed = policy.codexVoiceLibraries ?? {}
  const unreviewed = []
  for (const source of [...sources].sort((left, right) => compareText(String(left.name), String(right.name)))) {
    if (source.role === "build-tool") continue
    const entry = reviewed[source.name]
    if (!entry) {
      unreviewed.push(`${source.name} ${source.version} (${source.role})`)
      continue
    }
    const textFiles = [{ label: "codex-resources/voice/NOTICE.md", path: notice }]
    for (const relative of entry.texts) {
      const file = path.join(voiceDir, ...relative.split("/"))
      if (!isFile(file)) fail("third_party_notices_missing_license_text", `Codex voice library ${source.name}: ${relative} is missing`)
      textFiles.push({ label: `codex-resources/voice/${relative}`, path: file })
    }
    registry.add({
      ecosystem: "bundled",
      name: String(source.name),
      version: String(source.version),
      license: entry.license,
      homepage: typeof source.url === "string" ? source.url : null,
      origins: ["resources/runtime/codex-cli"],
      notes: ["native library of the Codex CLI voice runtime (codex-resources/voice)"],
      textFiles,
    })
  }
  if (unreviewed.length > 0) {
    fail(
      "third_party_notices_unreviewed_bundled_library",
      "the Codex voice runtime ships libraries the policy has not reviewed (add them to codexVoiceLibraries)",
      unreviewed,
    )
  }
  const crtDll = path.join(voiceDir, "bin", "vcruntime140.dll")
  if (isFile(crtDll)) {
    const crt = readJsonIfPresent(path.join(voiceDir, "windows-crt.json")) ?? {}
    const statement = [
      "Microsoft Visual C++ runtime (vcruntime140.dll), copyright Microsoft Corporation, redistributed unmodified",
      "by the Codex CLI voice runtime under Microsoft's runtime licence terms:",
      typeof crt.license === "string" ? crt.license : "see codex-resources/voice/NOTICE.md",
      ...(typeof crt.redistribution === "string" ? [`Redistribution information: ${crt.redistribution}`] : []),
    ].join("\n")
    registry.add({
      ecosystem: "bundled",
      name: "Microsoft Visual C++ runtime (vcruntime140.dll)",
      version: String(crt.version || NO_ASSERTION),
      license: "LicenseRef-Microsoft-Visual-CPP-Runtime",
      homepage: typeof crt.license === "string" ? crt.license : null,
      origins: ["resources/runtime/codex-cli"],
      notes: ["redistributed by the Codex CLI voice runtime (codex-resources/voice/bin)"],
      textFiles: [{ label: "codex-resources/voice/NOTICE.md", path: notice }],
      generatedTexts: [{ label: "Microsoft Visual C++ runtime terms (reference)", text: statement }],
    })
  }
}

function collectWhisper(registry, { sourceDir }) {
  const manifest = readJsonIfPresent(path.join(sourceDir, "creator-whisper-server-package.json")) ?? {}
  const release = String(manifest.source?.release || NO_ASSERTION).replace(/^v/u, "")
  registry.add({
    ecosystem: "bundled",
    name: "whisper.cpp",
    version: release,
    license: "MIT",
    homepage: "https://github.com/ggml-org/whisper.cpp",
    origins: ["resources/runtime/whisper-server"],
    notes: ["whisper-server.exe, whisper.dll and the ggml CPU and Vulkan backends (includes ggml)"],
    textFiles: findLicenseFiles(sourceDir),
  })
}

const MSVC_RUNTIME_EXCEPTION = Object.freeze({
  license: "LicenseRef-Microsoft-Visual-CPP-Redistributable",
  resolution: "attribution",
  statement: "Microsoft Visual C++ runtime (vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll, msvcp140_1.dll, msvcp140_2.dll, msvcp140_atomic_wait.dll, vcomp140.dll)\nCopyright (c) Microsoft Corporation. All rights reserved.\nThese files are Distributable Code under the Microsoft Visual Studio license terms. They are shipped unmodified, beside the programs that use them, as Microsoft's app-local deployment allows, and they remain subject to those terms.\nLicense terms: https://visualstudio.microsoft.com/license-terms/\nRedistributable files: https://learn.microsoft.com/visualstudio/releases/2022/redistribution",
  reason: "Microsoft's Visual C++ runtime DLLs, deployed app-local as the Visual Studio redistributable list allows; Microsoft ships no licence file with them, the terms are named and linked",
  reviewed: "2026-11-10, VCRUNTIME140 on a clean Windows",
})

function collectMsvcRuntime(registry, { destination }) {
  registry.add({
    ecosystem: "bundled",
    name: "Microsoft Visual C++ runtime",
    version: NO_ASSERTION,
    license: MSVC_RUNTIME_EXCEPTION.license,
    homepage: "https://learn.microsoft.com/cpp/windows/redistributing-visual-cpp-files",
    origins: [path.posix.dirname(destination)],
    notes: ["VCRUNTIME140, MSVCP140 and VCOMP140 DLLs beside whisper-server and ONNX Runtime"],
    directException: MSVC_RUNTIME_EXCEPTION,
  })
}

function collectChatTemplates(registry, { sourceDir }) {
  registry.add({
    ecosystem: "bundled",
    name: "llama.cpp chat templates",
    version: NO_ASSERTION,
    license: "MIT",
    homepage: "https://github.com/ggml-org/llama.cpp",
    origins: ["resources/runtime/chat-templates"],
    notes: ["Jinja chat templates vendored byte-for-byte from llama.cpp"],
    textFiles: findLicenseFiles(sourceDir),
  })
}

// A Linux build names its host executables without a suffix. Only a real ELF
// image without an extension is accepted as that executable; a script or a
// data file without an extension is still an unclassified payload file.
export function isCodevalancheExtensionlessElfExecutable(file) {
  return path.extname(file) === "" && isCodevalancheElfFile(file)
}

// `linuxPayload`: the notices are generated for a Linux payload (the Rust
// toolchain host is a Linux triple). Only then are extensionless ELF images
// Rust host executables; a Windows payload keeps its suffixed-only rule.
function assertRustHostDirectory(sourceDir, destination, { linuxPayload = false } = {}) {
  if (isFile(sourceDir)) return
  const unexpected = []
  const stack = [sourceDir]
  while (stack.length > 0) {
    const directory = stack.pop()
    for (const entry of listDirectory(directory)) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (!RUST_HOST_FILE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
        && !(destination === "resources/runtime/process-supervisor/"
          && path.relative(sourceDir, full) === "codevalanche-process-supervisor")
        && !(linuxPayload && isCodevalancheExtensionlessElfExecutable(full))) {
        unexpected.push(`${destination}${toPosix(path.relative(sourceDir, full))}`)
      }
    }
  }
  if (unexpected.length > 0) {
    fail(
      "third_party_notices_unexpected_payload_file",
      "a Rust host directory ships files that are neither its executable, napi addon nor manifest; classify them first",
      unexpected.sort(compareStrings),
    )
  }
}

function collectAdaptedSources(registry, { repoRoot, policy, warnings }) {
  for (const entry of policy.adaptedSources ?? []) {
    const missingUses = entry.usedIn.filter((relative) => !isFile(path.join(repoRoot, ...relative.split("/"))))
    if (missingUses.length === entry.usedIn.length) {
      warnings.push(`adapted source ${entry.name}: none of its usedIn files exists any more`)
      continue
    }
    const textFiles = []
    if (entry.text) {
      const file = path.join(repoRoot, ...entry.text.split("/"))
      if (isFile(file)) textFiles.push({ label: entry.text, path: file })
    }
    registry.add({
      ecosystem: "source",
      name: entry.name,
      version: entry.version,
      license: entry.license,
      homepage: entry.homepage ?? null,
      origins: ["first-party source"],
      notes: [`adapted into ${entry.usedIn.filter((relative) => !missingUses.includes(relative)).join(", ")}`],
      textFiles,
      directException: entry.resolution === "pending" ? { ...entry, resolution: "pending" } : null,
    })
  }
}

// The licence text names a file the app ships; a missing one leaves the model
// without a text, which fails the build like any other component.
function collectDownloadedModels(registry, { repoRoot, policy }) {
  for (const entry of policy.downloadedModels ?? []) {
    const file = path.join(repoRoot, ...entry.text.split("/"))
    registry.add({
      ecosystem: "download",
      name: entry.name,
      version: entry.version,
      license: entry.license,
      homepage: entry.homepage ?? null,
      origins: [entry.origin ?? "downloaded on request"],
      notes: entry.note ? [entry.note] : [],
      textFiles: isFile(file) ? [{ label: entry.text, path: file }] : [],
    })
  }
}

// ---------------------------------------------------------------------------
// Payload classification
// ---------------------------------------------------------------------------

export function classifyCodevalancheThirdPartyNoticesDestination(destination) {
  const normalized = toPosix(destination)
  let best = null
  for (const [prefix, kind] of DESTINATION_CLASSES) {
    const matches = prefix.endsWith("/") ? normalized.startsWith(prefix) : normalized === prefix
    if (matches && (!best || prefix.length > best[0].length)) best = [prefix, kind]
  }
  return best ? best[1] : null
}

function classifyPayload(resources, resourceBase) {
  const entries = []
  const unclassified = []
  for (const [source, destination] of Object.entries(resources ?? {})) {
    if (destination === null || destination === undefined) continue
    const kind = classifyCodevalancheThirdPartyNoticesDestination(destination)
    if (!kind) {
      unclassified.push(`${source} -> ${destination}`)
      continue
    }
    entries.push({
      kind,
      destination: toPosix(destination),
      source,
      sourcePath: source.includes("*") ? null : path.resolve(resourceBase, source),
    })
  }
  if (unclassified.length > 0) {
    fail(
      "third_party_notices_unclassified_destination",
      "payload destinations without a third-party classification (add them to DESTINATION_CLASSES)",
      unclassified.sort(compareStrings),
    )
  }
  return entries.sort((left, right) => compareStrings(left.destination, right.destination) || compareStrings(left.source, right.source))
}

// ---------------------------------------------------------------------------
// Resolution: texts, then reviewed exceptions, then the verdict
// ---------------------------------------------------------------------------

function readTexts(files) {
  const texts = []
  for (const file of [...files].sort((left, right) => compareStrings(left.label, right.label) || compareStrings(left.path, right.path))) {
    const text = normalizeCodevalancheLicenseText(readFileSync(file.path))
    if (text.length > 0) texts.push({ label: file.label, text })
  }
  return texts
}

function resolveTexts(registry, policy, warnings, { auditedEcosystems, rustHost }) {
  const components = registry.list()
  const vendored = (key) => {
    const entry = policy.vendoredTexts.get(key)
    return { label: `canonical ${key} text (vendored ${entry.file})`, text: entry.text }
  }
  for (const component of components) {
    component.texts = [...readTexts(component.textFiles), ...component.generatedTexts.filter((item) => item.text.length > 0)]
    component.resolution = "files"
    if (component.texts.length === 0 && component.fallbackTextFiles.length > 0) {
      component.texts = readTexts(component.fallbackTextFiles)
      if (component.texts.length > 0) {
        component.notes.push("licence file resolved from the installed package (the build trace does not copy it)")
      }
    }
  }
  const missing = []
  const coveredBy = []
  const used = new Set()
  for (const component of components) {
    if (component.texts.length > 0) continue
    const candidates = component.directException
      ? [component.directException]
      : policy.exceptions.filter((entry) => entry.ecosystem === component.ecosystem && exceptionNameMatches(entry.name, component.name)
        && exceptionAppliesToTarget(entry, rustHost))
    const exception = candidates.find((entry) => entry.license === component.license)
    if (!exception) {
      const mismatch = candidates.map((entry) => `an exception exists for licence "${entry.license}"`).join("; ")
      missing.push(`${component.ecosystem} ${component.name}@${component.version} (${component.license})`
        + ` from ${[...component.origins].sort(compareStrings).join(", ")}${mismatch ? ` - ${mismatch}` : ""}`)
      continue
    }
    used.add(exception)
    component.exception = exception
    component.resolution = exception.resolution
    if (exception.resolution === "canonical-text") {
      component.texts = exception.texts.map(vendored)
      component.notes.push("the distributed package carries no licence file; the canonical text applies (reviewed exception)")
    } else if (exception.resolution === "attribution") {
      component.texts = [{ label: `attribution statement for ${component.name}`, text: normalizeCodevalancheLicenseText(exception.statement) }]
      component.notes.push("the distributed package carries no licence file; the attribution statement applies (reviewed exception)")
    } else if (exception.resolution === "covered-by") {
      coveredBy.push(component)
    }
  }
  for (const component of coveredBy) {
    const { ecosystem, name } = component.exception.coveredBy
    const targets = registry.find(ecosystem, name)
      .filter((target) => target.resolution === "files" && target.texts.length > 0)
      .sort((left, right) => compareStrings(left.version, right.version))
    if (targets.length === 0) {
      missing.push(`${component.ecosystem} ${component.name}@${component.version} (${component.license}) is covered by`
        + ` ${ecosystem} ${name}, which is not shipped with a licence text`)
      continue
    }
    component.texts = targets[0].texts
    component.notes.push(`covered by the licence of ${name} ${targets[0].version} (reviewed exception)`)
  }
  for (const component of components) {
    if (component.resolution === "canonical-text" && component.holders.length > 0) {
      component.notes.push(`copyright holders per package metadata: ${component.holders.join(", ")}`)
    }
  }
  if (missing.length > 0) {
    fail(
      "third_party_notices_missing_license_text",
      `${missing.length} shipped component(s) have no licence text and no reviewed exception`
        + " (third-party-notices-policy.json)",
      missing.sort(compareStrings),
    )
  }
  for (const entry of policy.exceptions) {
    if (!used.has(entry) && auditedEcosystems.includes(entry.ecosystem) && exceptionAppliesToTarget(entry, rustHost)) {
      warnings.push(`unused exception ${entry.ecosystem}:${entry.name} (${entry.license})`)
    }
  }
}

function addSupplements(registry, policy, { payloadFileNames }) {
  for (const supplement of policy.supplements ?? []) {
    const triggers = registry.find(supplement.trigger.ecosystem, supplement.trigger.name)
    if (triggers.length === 0) continue
    // In a payload build the native files must actually be there: an npm
    // package whose binaries the tracer did not copy ships none of them.
    if (payloadFileNames && supplement.trigger.payloadFile
      && !payloadFileNames.has(supplement.trigger.payloadFile.toLowerCase())) continue
    const trigger = [...triggers].sort((left, right) => compareStrings(left.version, right.version))[0]
    registry.add({
      ecosystem: "bundled",
      name: supplement.name,
      version: `with ${trigger.name} ${trigger.version}`,
      license: supplement.license,
      homepage: supplement.homepage ?? null,
      origins: [`${supplement.trigger.ecosystem}:${supplement.trigger.name}`],
      notes: supplement.note ? [supplement.note] : [],
      directException: supplement,
    })
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function sortComponents(components) {
  return [...components].sort((left, right) => (
    ECOSYSTEMS.indexOf(left.ecosystem) - ECOSYSTEMS.indexOf(right.ecosystem)
    || compareText(left.name, right.name)
    || compareStrings(left.version, right.version)
  ))
}

function renderNotices(components) {
  const sorted = sortComponents(components)
  const textNumbers = new Map()
  const textBodies = []
  for (const component of sorted) {
    component.textRefs = []
    const ordered = [...component.texts].sort((left, right) => compareStrings(left.label, right.label) || compareStrings(left.text, right.text))
    for (const item of ordered) {
      const digest = sha256(item.text)
      if (!textNumbers.has(digest)) {
        textNumbers.set(digest, textNumbers.size + 1)
        textBodies.push({ number: textNumbers.size, label: item.label, owner: component, text: item.text, users: 0 })
      }
      const number = textNumbers.get(digest)
      if (!component.textRefs.includes(number)) {
        component.textRefs.push(number)
        textBodies[number - 1].users += 1
      }
    }
  }
  const counts = Object.fromEntries(ECOSYSTEMS.map((ecosystem) => [ecosystem, sorted.filter((item) => item.ecosystem === ecosystem).length]))
  const pending = sorted.filter((component) => component.resolution === "pending")
  const lines = [
    CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE,
    "=".repeat(CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE.length),
    "",
    "Codevalanche for Windows includes the third-party software listed below.",
    "Each component is distributed under its own licence; the licence and notice texts",
    "follow the list. This file covers third-party components only.",
    "",
    `Bundled runtimes and libraries: ${counts.bundled}`,
    `Models (shipped in the installer or downloaded on request): ${counts.download}`,
    `Adapted third-party source code: ${counts.source}`,
    `Rust crates: ${counts.cargo}`,
    `npm packages: ${counts.npm}`,
    `Distinct licence and notice texts: ${textBodies.length}`,
  ]
  for (const ecosystem of ECOSYSTEMS) {
    const section = sorted.filter((component) => component.ecosystem === ecosystem)
    if (section.length === 0) continue
    lines.push("", "", SECTION_TITLES[ecosystem], "-".repeat(SECTION_TITLES[ecosystem].length), "")
    for (const component of section) {
      const refs = component.textRefs.length > 0
        ? `texts ${component.textRefs.map((number) => `[${number}]`).join(" ")}`
        : "licence text PENDING"
      lines.push(`* ${component.name} ${component.version} | ${component.license} | ${refs}`)
      if (component.homepage) lines.push(`    ${component.homepage}`)
      for (const note of component.notes) lines.push(`    ${note}`)
    }
  }
  if (pending.length > 0) {
    const title = "PENDING LICENCE TEXTS (release-blocking)"
    lines.push("", "", title, "-".repeat(title.length), "")
    for (const component of pending) {
      lines.push(`* ${component.name} ${component.version} | ${component.license}`)
      lines.push(`    ${component.exception.reason}`)
    }
  }
  const title = "LICENCE AND NOTICE TEXTS"
  lines.push("", "", title, "=".repeat(title.length))
  for (const body of textBodies) {
    const shared = body.users > 1 ? `, shared by ${body.users} components` : ""
    lines.push("", `----- [${body.number}] ${body.owner.name} ${body.owner.version}: ${body.label}${shared} -----`, "", body.text)
  }
  return { text: `${lines.join("\n")}\n`, textCount: textBodies.length, counts, pending }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Collects and renders the notices. `resources` is the bundle resource map the
 * build hands to `tauri --config` ({ source: destination | null }); without it
 * only the lockfiles are read (Rust crates, the Rust standard library, the npm
 * production closure and the adapted-source list) - a preview, not a payload.
 */
export async function collectCodevalancheDesktopThirdPartyNotices({
  repoRoot = defaultRepoRoot,
  resources = null,
  resourceBase = path.join(repoRoot, "desktop", "src-tauri"),
  strict = false,
  policy = loadCodevalancheThirdPartyNoticesPolicy(),
  runCommand = defaultRunCommand,
  env = process.env,
} = {}) {
  const warnings = []
  const registry = new ComponentRegistry()
  const payload = resources ? classifyPayload(resources, resourceBase) : null
  const kinds = new Set(payload ? payload.map((entry) => entry.kind) : [])
  const shipsNpm = !payload || kinds.has("next-standalone") || kinds.has("next-static-export")
  for (const entry of payload ?? []) {
    if (entry.kind === "first-party" || entry.kind === "notices-file" || !entry.sourcePath) continue
    if (!existsSync(entry.sourcePath)) {
      fail("third_party_notices_source_missing", `payload source ${entry.source} (${entry.destination}) does not exist`)
    }
  }

  const pinned = rustEnvironment(env)
  const rust = await readRustToolchain({ repoRoot, runCommand, env: pinned })
  const context = { repoRoot, policy, runCommand, env: pinned, rust, warnings }
  const cargo = await collectCargoComponents(registry, context)
  collectRustStandardLibrary(registry, context)
  const npmLock = shipsNpm ? readNpmLock(repoRoot) : null
  const sources = { cargo: cargo.counts, npm: {} }
  if (shipsNpm) {
    sources.npm["package-lock.json"] = collectNpmLockComponents(registry, { repoRoot, npmLock })
    collectAdaptedSources(registry, { repoRoot, policy, warnings })
    collectDownloadedModels(registry, { repoRoot, policy })
  }
  const payloadFileNames = payload ? new Set() : null
  for (const entry of payload ?? []) {
    const sourceDir = entry.sourcePath
    switch (entry.kind) {
      case "next-standalone":
        sources.npm[entry.destination] = collectStagedNodeModules(registry, {
          root: sourceDir, origin: "Next standalone server", repoRoot, npmLock, repoMirror: true, payloadFileNames,
        })
        break
      case "codex-cli":
        collectCodexCli(registry, { sourceDir, policy })
        break
      case "whisper-cpp":
        collectWhisper(registry, { sourceDir })
        break
      case "onnxruntime-native":
        // Lets the onnxruntime-native supplement (keyed on onnxruntime.dll) list it.
        payloadFileNames?.add(path.basename(entry.destination).toLowerCase())
        break
      case "llama-cpp-chat-templates":
        collectChatTemplates(registry, { sourceDir })
        break
      case "msvc-runtime":
        collectMsvcRuntime(registry, { destination: entry.destination })
        break
      case "rust-host":
        assertRustHostDirectory(sourceDir, entry.destination, { linuxPayload: rustHostTargetOs(rust.host) === "linux" })
        break
      default:
        break
    }
  }
  addSupplements(registry, policy, { payloadFileNames })
  // Stale exceptions are reported where the inputs are complete: the lockfiles
  // preview does not see payload-only packages (Next-vendored, CLI updater).
  resolveTexts(registry, policy, warnings, { auditedEcosystems: payload ? ["cargo", "npm"] : ["cargo"], rustHost: rust.host })
  const rendered = renderNotices(registry.list())
  const pending = rendered.pending.map((component) => `${component.ecosystem} ${component.name} ${component.version} (${component.license})`)
  if (strict && pending.length > 0) {
    fail(
      "third_party_notices_pending_in_strict_mode",
      "a publishable build cannot ship notices with pending licence texts (resolve them in third-party-notices-policy.json)",
      pending,
    )
  }
  const components = sortComponents(registry.list()).map((component) => ({
    ecosystem: component.ecosystem,
    name: component.name,
    version: component.version,
    license: component.license,
    resolution: component.resolution,
    origins: [...component.origins].sort(compareStrings),
    textCount: component.textRefs.length,
  }))
  return {
    text: rendered.text,
    summary: {
      fileName: CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
      mode: payload ? "payload" : "lockfiles",
      bytes: Buffer.byteLength(rendered.text, "utf8"),
      sha256: sha256(rendered.text),
      componentCount: components.length,
      textCount: rendered.textCount,
      counts: rendered.counts,
      sources,
      cargoLockfiles: cargo.lockfiles,
      excludedCargoLockfiles: cargo.excluded,
      payloadClasses: [...kinds].sort(compareStrings),
      pending,
      warnings: [...new Set(warnings)].sort(compareStrings),
      components,
    },
  }
}

/** Generates the notices and writes them atomically to `outputPath`. */
export async function writeCodevalancheDesktopThirdPartyNotices({ outputPath, ...options }) {
  if (!outputPath) fail("third_party_notices_output_missing", "outputPath is required")
  const { text, summary } = await collectCodevalancheDesktopThirdPartyNotices(options)
  const target = path.resolve(outputPath)
  mkdirSync(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, "utf8")
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
  return { ...summary, path: target }
}

export function codevalancheThirdPartyNoticesCargoHomes(env = process.env) {
  const home = os.homedir()
  return {
    cargoHome: env.CARGO_HOME ? path.resolve(env.CARGO_HOME) : path.join(home, ".cargo"),
    rustupHome: env.RUSTUP_HOME ? path.resolve(env.RUSTUP_HOME) : path.join(home, ".rustup"),
  }
}

async function main(argv) {
  const args = [...argv]
  const take = (flag) => {
    const index = args.indexOf(flag)
    if (index < 0) return null
    const value = args[index + 1]
    if (!value || value.startsWith("--")) fail("third_party_notices_usage", `${flag} needs a value`)
    args.splice(index, 2)
    return value
  }
  const output = take("--output")
  const strict = args.includes("--strict")
  const json = args.includes("--json")
  const unknown = args.filter((arg) => !["--strict", "--json"].includes(arg))
  if (unknown.length > 0) fail("third_party_notices_usage", `unknown arguments: ${unknown.join(" ")}`)
  const result = output
    ? await writeCodevalancheDesktopThirdPartyNotices({ outputPath: output, strict })
    : (await collectCodevalancheDesktopThirdPartyNotices({ strict })).summary
  if (json) {
    console.log(JSON.stringify({ ...result, components: undefined }, null, 2))
    return
  }
  console.log(`[third-party-notices] ${result.mode}: ${result.componentCount} components`
    + ` (bundled ${result.counts.bundled}, download ${result.counts.download}, source ${result.counts.source}, cargo ${result.counts.cargo}, npm ${result.counts.npm}),`
    + ` ${result.textCount} texts, ${result.bytes} bytes, sha256 ${result.sha256}`)
  for (const item of result.pending) console.log(`[third-party-notices] PENDING ${item}`)
  for (const warning of result.warnings) console.log(`[third-party-notices] warning: ${warning}`)
  if (result.path) console.log(`[third-party-notices] wrote ${result.path}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof CodevalancheThirdPartyNoticesError ? error.message : error)
    process.exitCode = 1
  })
}
