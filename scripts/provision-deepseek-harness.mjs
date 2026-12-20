#!/usr/bin/env node
/**
 * Provision the pinned DeepSeek Harness checkout that
 * `lib/desktop/deepseekHarnessExternalAgentProvider.ts` hosts.
 *
 * The upstream checkout is ~1.6 GB across ~71k files and carries its own `.git`
 * and pnpm store, so it is provisioned per machine and never committed. This
 * script is the documented way a second machine (the owner's MacBook, a CI
 * runner, a fresh Windows install) obtains byte-identical harness sources.
 *
 * It is deliberately fail-closed: it verifies the resolved commit against the
 * pin and refuses rather than leaving an unidentified checkout behind. It never
 * deletes an existing checkout and never rewrites owner state.
 *
 * Usage:
 *   node scripts/provision-deepseek-harness.mjs            # clone + verify + install deps
 *   node scripts/provision-deepseek-harness.mjs --check     # report only, change nothing
 *   node scripts/provision-deepseek-harness.mjs --no-install # sources only, skip pnpm
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  inspectCodevalancheDesktopDeepseekHarnessCheckout,
  resolveCodevalancheDesktopDeepseekHarnessEntry,
} from "../lib/desktop/deepseekHarnessExternalAgentProvider.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const harnessRoot = path.join(repoRoot, "desktop", "harnesses", "deepseek-harness")
const registryPath = path.join(repoRoot, "lib", "ai", "codevalancheHarnessRegistry.ts")
const closureManifestPath = path.join(harnessRoot, "codevalanche-deepseek-harness-executable-closure.json")

/**
 * The pin is AUTHORED ONCE, in the harness registry the product itself reads.
 * This script parses it rather than restating it, so a provisioned checkout can
 * never drift from the identity the running product claims. If the registry
 * shape changes, this fails closed instead of provisioning something unpinned.
 */
export function readDeepseekHarnessPin(source = fs.readFileSync(registryPath, "utf8")) {
  const block = source.match(/id:\s*"deepseek-harness"[\s\S]*?upstreamPin:\s*\{([\s\S]*?)\}/)
  if (!block) throw new Error(`no deepseek-harness upstreamPin found in ${registryPath}`)
  const field = (name) => {
    const hit = block[1].match(new RegExp(`${name}:\\s*"([^"]+)"`))
    if (!hit) throw new Error(`deepseek-harness upstreamPin is missing "${name}"`)
    return hit[1]
  }
  const sourceRef = field("source")
  const repo = sourceRef.startsWith("github:") ? sourceRef.slice("github:".length) : null
  if (!repo) throw new Error(`unsupported upstreamPin source "${sourceRef}"; only github: is provisionable`)
  return {
    remote: `https://github.com/${repo}`,
    tag: field("version"),
    commit: field("commit"),
  }
}

const DEEPSEEK_HARNESS_PIN = readDeepseekHarnessPin()

/** The two files the provider needs before it will host the harness at all. */
const REQUIRED_ARTIFACTS = [
  path.join("packages", "examples", "acp-demo", "src", "bin.ts"),
  path.join("node_modules", "tsx", "dist", "loader.mjs"),
]

function writeExecutableClosureManifest() {
  const loader = REQUIRED_ARTIFACTS[1]
  const loaderPath = path.join(harnessRoot, loader)
  const manifest = {
    schema: "codevalanche.deepseek-harness.executable-closure@1",
    commit: DEEPSEEK_HARNESS_PIN.commit,
    files: {
      [loader.split(path.sep).join("/")]: createHash("sha256").update(fs.readFileSync(loaderPath)).digest("hex"),
    },
  }
  fs.writeFileSync(closureManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

const checkOnly = process.argv.includes("--check")
const skipInstall = process.argv.includes("--no-install")

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    cwd: options.cwd ?? repoRoot,
    // Windows resolves pnpm/git through .cmd shims; POSIX does not need a shell.
    shell: process.platform === "win32",
  })
  return {
    code: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  }
}

function describeCheckout() {
  if (!fs.existsSync(path.join(harnessRoot, ".git"))) return null
  const inspected = inspectCodevalancheDesktopDeepseekHarnessCheckout(harnessRoot)
  return inspected ? { commit: inspected.commit, dirty: !inspected.clean } : { commit: null, dirty: null }
}

function missingArtifacts() {
  return REQUIRED_ARTIFACTS.filter((rel) => !fs.existsSync(path.join(harnessRoot, rel)))
}

function report(state) {
  console.log(`pin       ${DEEPSEEK_HARNESS_PIN.tag} (${DEEPSEEK_HARNESS_PIN.commit})`)
  console.log(`remote    ${DEEPSEEK_HARNESS_PIN.remote}`)
  console.log(`path      ${harnessRoot}`)
  console.log(`present   ${state ? "yes" : "no"}`)
  if (state) {
    console.log(`commit    ${state.commit ?? "<unreadable>"}`)
    console.log(`matches   ${state.commit === DEEPSEEK_HARNESS_PIN.commit ? "yes" : "NO"}`)
    console.log(`dirty     ${state.dirty === null ? "<unknown>" : state.dirty ? "yes" : "no"}`)
    const missing = missingArtifacts()
    console.log(`built     ${missing.length === 0 ? "yes" : `no (missing: ${missing.join(", ")})`}`)
  }
  const runnable = Boolean(resolveCodevalancheDesktopDeepseekHarnessEntry({ repoRoot }))
  console.log(`runnable  ${runnable ? "yes" : "no"}`)
  return runnable
}

function fail(message) {
  console.error(`\nprovision-deepseek-harness: ${message}`)
  process.exit(1)
}

function main() {
  const existing = describeCheckout()

  if (checkOnly) {
    process.exit(report(existing) ? 0 : 2)
  }

  if (existing) {
    if (existing.commit !== DEEPSEEK_HARNESS_PIN.commit) {
      report(existing)
      fail(
        "a checkout already exists at a different commit. Codevalanche never rewrites it for you: " +
          `inspect it, then either 'git -C "${harnessRoot}" checkout ${DEEPSEEK_HARNESS_PIN.commit}' ` +
          "or remove the directory and rerun.",
      )
    }
    if (existing.dirty !== false) {
      report(existing)
      fail("the existing checkout is modified or unreadable; inspect its source changes before provisioning dependencies")
    }
    console.log(`sources already at ${DEEPSEEK_HARNESS_PIN.tag}`)
  } else {
    console.log(`cloning ${DEEPSEEK_HARNESS_PIN.remote} @ ${DEEPSEEK_HARNESS_PIN.tag} ...`)
    fs.mkdirSync(path.dirname(harnessRoot), { recursive: true })
    const clone = run("git", [
      "clone",
      "--branch",
      DEEPSEEK_HARNESS_PIN.tag,
      DEEPSEEK_HARNESS_PIN.remote,
      harnessRoot,
    ])
    if (clone.code !== 0) fail("clone failed")

    const verified = describeCheckout()
    if (!verified || verified.commit !== DEEPSEEK_HARNESS_PIN.commit) {
      report(verified)
      fail(
        `the tag resolved to ${verified?.commit ?? "<unreadable>"} instead of the pinned commit. ` +
          "The upstream tag moved; do not use this checkout until the pin is re-decided.",
      )
    }
  }

  if (skipInstall) {
    if (missingArtifacts().length === 0) writeExecutableClosureManifest()
    report(describeCheckout())
    process.exit(0)
  }

  const missing = missingArtifacts()
  if (missing.length === 0) {
    writeExecutableClosureManifest()
    console.log("dependencies already present")
    process.exit(report(describeCheckout()) ? 0 : 2)
  }

  console.log("installing harness dependencies with pnpm (required by its package manager pin) ...")
  const install = run("pnpm", ["install", "--frozen-lockfile"], { cwd: harnessRoot })
  if (install.code !== 0) {
    fail(
      "pnpm install failed. The harness pins pnpm@11.7.0 and node ^22.19.0 || >=24. " +
        "Install pnpm (corepack enable) and rerun; Codevalanche will not substitute another package manager.",
    )
  }

  const stillMissing = missingArtifacts()
  if (stillMissing.length > 0) {
    report(describeCheckout())
    fail(`install finished but required artifacts are still absent: ${stillMissing.join(", ")}`)
  }

  writeExecutableClosureManifest()

  console.log("\nharness sources and dependencies provisioned")
  if (!report(describeCheckout())) {
    console.error("Runtime qualification is incomplete. A clean pinned checkout and a reviewed executable-closure digest are both required.")
    process.exit(2)
  }
}

// Importing this module (the provisioning pin test does) must never clone,
// install, or exit. Only a direct invocation provisions anything.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
