#!/usr/bin/env node

import fs from "node:fs"
import path from "node:path"

const ROOT = process.cwd()
const SCAN_ROOTS = ["app", "components", "data", "desktop", "hooks", "lib", "src"]
const SCAN_FILES = ["next.config.mjs", "package.json"]
const TEXT_EXTENSIONS = new Set([
  ".cjs", ".css", ".html", ".js", ".json", ".jsx", ".mjs", ".scss", ".ts", ".tsx",
])

const RETIRED_TEXT = [
  ["design", "System"].join(""),
  ["Design", "System"].join(""),
  ["design", "-system"].join(""),
  ["design", " system"].join(""),
  ["Design", " System"].join(""),
  ["component", "-library"].join(""),
  ["component", " library"].join(""),
  ["design", "TokenManifest"].join(""),
  ["design", "Tokens"].join(""),
  ["DT", "CG"].join(""),
  ["Style", " Dictionary"].join(""),
  ["tokens", ".dtcg"].join(""),
  ["tier1_tokens", "_dtcg"].join(""),
  ["search_", "design_system"].join(""),
  ["search_", "design_templates"].join(""),
  ["sync_", "design_system_surface"].join(""),
  ["components/", "ds"].join(""),
  ["@/components/", "ds"].join(""),
  ["--", "ds-"].join(""),
  ["mobile", "-first"].join(""),
  ["raw html ", "inline style tokens"].join(""),
  ["me", "niga"].join(""),
  ["br", "ics"].join(""),
  ["compatible", "PatternIds"].join(""),
  ["Pattern", " Registry"].join(""),
  ["pattern", "Contracts"].join(""),
  ["template", "Contracts"].join(""),
  ["blank_", "next_app"].join(""),
  ["webview_", "journey"].join(""),
  ["retail_", "transfer_flow"].join(""),
]

const RETIRED_PATHS = [
  ["components", "ds"],
  ["lib", "design-system"],
  ["lib", "codevalanche", "workspace", "designSystemPolicy"],
  ["lib", "codevalanche", "workspace", "patterns"],
  ["lib", "codevalanche", "workspace", "templates"],
]

// PINNED NATIVE UPSTREAM TEXT ONLY. This file is the Codex CLI model catalog
// captured from the pinned native CLI and hash-pinned (`instructionsSha256`,
// `nativeCatalogSha256`, scripts/verify-local-engine-template-fidelity.mts).
// Codevalanche hands it to the native harness verbatim and must never rewrite
// it, so filtering it at generation is not an option. Two of the upstream
// instruction sentences use one retired two-word marker in its generic sense;
// they are not the retired Codevalanche feature. Only these exact sentences are allowed: in
// source only inside this file, and in the shipped artifact wherever the
// bundler inlines them (they are plain ASCII, so they survive any JS/JSON
// string encoding verbatim). Any other retired marker - including a new one in
// this same file - still fails, and a sentence the next upstream capture drops
// is reported as a stale allowance.
const PINNED_UPSTREAM_SOURCE = "lib/desktop/codexCliLocalEngineFallbackMetadata.generated.json"
const PINNED_UPSTREAM_PHRASES = [
  ["unless the existing ", "design", " system requires otherwise"].join(""),
  ["If working within an existing website or ", "design", " system, preserve the established patterns"].join(""),
]

// The artifact scan cannot see file names the bundler chose (and the bundler
// may drop the catalog's unused hash fields), so it binds the allowance to the
// vendored TEXT itself: an occurrence is admitted only where it sits inside
// the pinned upstream instructions, with the exact surrounding vendor text on
// both sides. A Codevalanche-owned file that merely repeats a sentence is
// still refused.
const VENDOR_CONTEXT_CHARS = 60
export function readPinnedUpstreamVendorTexts(root = ROOT) {
  try {
    const document = JSON.parse(fs.readFileSync(path.join(root, PINNED_UPSTREAM_SOURCE), "utf8"))
    const texts = []
    const walk = (value) => {
      if (typeof value === "string") { if (PINNED_UPSTREAM_PHRASES.some((phrase) => value.includes(phrase))) texts.push(value) }
      else if (value && typeof value === "object") for (const item of Object.values(value)) walk(item)
    }
    walk(document)
    return texts
  } catch {
    return []
  }
}

// One escape level per pass (a JSON module is often a JSON string inside a JS
// string, i.e. two levels); repeated until stable, at most three levels.
function unescapeJsText(text) {
  const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" }
  let current = text
  for (let level = 0; level < 3; level += 1) {
    const next = current.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (_, escape) =>
      escape.length === 5 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : (ESCAPES[escape] ?? escape))
    if (next === current) break
    current = next
  }
  return current
}
function withoutVendorContextPhrases(content, vendorTexts) {
  let remaining = content
  for (const phrase of PINNED_UPSTREAM_PHRASES) {
    let searchFrom = 0
    for (let index = remaining.indexOf(phrase, searchFrom); index >= 0; index = remaining.indexOf(phrase, searchFrom)) {
      const before = unescapeJsText(remaining.slice(Math.max(0, index - 4 * VENDOR_CONTEXT_CHARS), index)).slice(-VENDOR_CONTEXT_CHARS)
      const after = unescapeJsText(remaining.slice(index + phrase.length, index + phrase.length + 4 * VENDOR_CONTEXT_CHARS)).slice(0, VENDOR_CONTEXT_CHARS)
      const vendored = before.length === VENDOR_CONTEXT_CHARS && after.length === VENDOR_CONTEXT_CHARS
        && vendorTexts.some((text) => text.includes(before + phrase + after))
      if (vendored) remaining = remaining.slice(0, index) + remaining.slice(index + phrase.length)
      else searchFrom = index + phrase.length
    }
  }
  return remaining
}
function withoutPinnedUpstreamPhrases(content) {
  let remaining = content
  for (const phrase of PINNED_UPSTREAM_PHRASES) remaining = remaining.replaceAll(phrase, "")
  return remaining
}

export function scanCodevalancheNeutrality(root = ROOT) {
  const findings = []
  for (const segments of RETIRED_PATHS) {
    const absolutePath = path.join(root, ...segments)
    if (fs.existsSync(absolutePath)) {
      findings.push(`retired path still exists: ${segments.join("/")}`)
    }
  }

  const files = [
    ...SCAN_ROOTS.flatMap((relativeRoot) => collectTextFiles(path.join(root, relativeRoot))),
    ...SCAN_FILES.map((relativePath) => path.join(root, relativePath)).filter(fs.existsSync),
  ]
  for (const absolutePath of files) {
    const rawContent = fs.readFileSync(absolutePath, "utf8")
    const relativePath = path.relative(root, absolutePath).replaceAll(path.sep, "/")
    let content = rawContent
    if (relativePath === PINNED_UPSTREAM_SOURCE) {
      for (const phrase of PINNED_UPSTREAM_PHRASES) {
        if (!rawContent.includes(phrase)) findings.push(`${relativePath}: stale pinned upstream allowance ${JSON.stringify(phrase)}`)
      }
      content = withoutPinnedUpstreamPhrases(rawContent)
    }
    for (const retired of RETIRED_TEXT) {
      if (content.includes(retired)) findings.push(`${relativePath}: retired marker ${JSON.stringify(retired)}`)
    }
  }
  return findings.sort()
}

export function scanCodevalancheArtifactNeutrality(root, { vendorTexts = readPinnedUpstreamVendorTexts() } = {}) {
  const findings = []
  for (const segments of RETIRED_PATHS) {
    const absolutePath = path.join(root, ...segments)
    if (fs.existsSync(absolutePath)) {
      findings.push(`retired path still ships: ${segments.join("/")}`)
    }
  }

  for (const absolutePath of collectArtifactTextFiles(root)) {
    const content = withoutVendorContextPhrases(fs.readFileSync(absolutePath, "utf8"), vendorTexts)
    const relativePath = path.relative(root, absolutePath).replaceAll(path.sep, "/")
    for (const retired of RETIRED_TEXT) {
      if (content.includes(retired)) {
        findings.push(`${relativePath}: shipped retired marker ${JSON.stringify(retired)}`)
      }
    }
  }
  return findings.sort()
}

function collectTextFiles(root) {
  if (!fs.existsSync(root)) return []
  const files = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    // VENDORED UPSTREAM CHECKOUTS ONLY. desktop/harnesses/<name>/ is an
    // upstream repository Codevalanche merely HOSTS (pinned by commit, never
    // edited); its own vocabulary is its own. Codevalanche-owned files that live
    // DIRECTLY in desktop/harnesses/ (compositions, proofs) stay scanned —
    // the exclusion is the vendored tree, never Codevalanche's integration.
    if (path.basename(root) === "harnesses" && entry.isDirectory()) continue
    // BUILD OUTPUT ONLY (5 Oct 2026). Cargo targets and Next build trees are
    // regenerated copies, never source: a finished EXE build staged the vendored
    // catalog under desktop/src-tauri/target/release/resources/app and the source
    // scan refused that copy. Shipped output has its own scan (`--artifact`).
    if (entry.isDirectory() && (entry.name === "target" || entry.name.startsWith("target-") || entry.name === ".next")) continue
    const absolutePath = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...collectTextFiles(absolutePath))
    else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) files.push(absolutePath)
  }
  return files
}

function collectArtifactTextFiles(root) {
  if (!fs.existsSync(root)) return []
  const files = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "cache") continue
    const absolutePath = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...collectArtifactTextFiles(absolutePath))
    else if (
      entry.isFile() &&
      TEXT_EXTENSIONS.has(path.extname(entry.name)) &&
      !entry.name.endsWith(".map")
    ) files.push(absolutePath)
  }
  return files
}

if (path.resolve(process.argv[1] || "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, (value) => value.slice(1)))) {
  const artifactIndex = process.argv.indexOf("--artifact")
  const artifactRoot = artifactIndex >= 0 ? process.argv[artifactIndex + 1] : undefined
  if (artifactIndex >= 0 && !artifactRoot) {
    process.stderr.write("Codevalanche artifact neutrality verification requires a path after --artifact.\n")
    process.exitCode = 2
  }
  const findings = artifactRoot
    ? scanCodevalancheArtifactNeutrality(path.resolve(artifactRoot))
    : scanCodevalancheNeutrality()
  if (findings.length > 0) {
    process.stderr.write(`Codevalanche ${artifactRoot ? "artifact " : ""}neutrality verification failed (${findings.length}):\n${findings.map((item) => `- ${item}`).join("\n")}\n`)
    process.exitCode = 1
  } else if (process.exitCode !== 2) {
    process.stdout.write(`Codevalanche ${artifactRoot ? "artifact " : ""}neutrality verification passed.\n`)
  }
}
