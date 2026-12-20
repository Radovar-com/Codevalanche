import fs from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { assertEnvironmentIsolated, profileEnvironment } from "../lib/probe-profile.mjs"

export const HARNESS_UPDATE_SCRATCH_ROOT = "C:\\cvw\\harness-update-scratch"
export const HARNESS_UPDATE_MIN_FREE_BYTES = 40_000_000_000
/**
 * The 40 GB floor guards the owner's own disk. A GitHub-hosted runner is a
 * machine thrown away after the job and has less than that free on C:, so the
 * robot qualified nothing there (run 38073711321, 10 Oct 2026). On such a
 * runner the floor is what one qualification needs: a Codex pack is ~0.6 GB,
 * a probe host build a few GB. A self-hosted runner keeps 40 GB.
 */
export const HARNESS_UPDATE_HOSTED_RUNNER_MIN_FREE_BYTES = 10_000_000_000

export function resolveHarnessProbeMinimumFreeBytes(env = process.env) {
  return env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted"
    ? HARNESS_UPDATE_HOSTED_RUNNER_MIN_FREE_BYTES
    : HARNESS_UPDATE_MIN_FREE_BYTES
}

export function assertMinimumProbeFreeSpace(freeBytes, minimumBytes = resolveHarnessProbeMinimumFreeBytes()) {
  if (!Number.isSafeInteger(freeBytes) || !Number.isSafeInteger(minimumBytes) || minimumBytes < 0
      || freeBytes < minimumBytes) {
    const code = minimumBytes === HARNESS_UPDATE_MIN_FREE_BYTES ? "harness_probe_scratch_space_below_40gb" : "harness_probe_scratch_space_below_floor"
    throw new Error(`${code}:${describeGigabytes(freeBytes)}/${describeGigabytes(minimumBytes)}`)
  }
  return freeBytes
}

export function describeGigabytes(bytes) {
  return Number.isSafeInteger(bytes) ? `${(bytes / 1e9).toFixed(1)}GB` : "unknown"
}

/** The floor follows the machine (above); only where the free-space number comes from is injectable, and only by in-process callers (tests). */
export function assertProbeScratchCapacity(measureFreeBytes = measureProbeScratchFreeBytes) {
  return assertMinimumProbeFreeSpace(measureFreeBytes())
}

export function measureProbeScratchFreeBytes() {
  const volumeRoot = path.parse(HARNESS_UPDATE_SCRATCH_ROOT).root
  const volume = fs.statfsSync(volumeRoot)
  const freeBytes = Number(volume.bavail) * Number(volume.bsize)
  if (!Number.isSafeInteger(freeBytes)) throw new Error("harness_probe_scratch_space_unavailable")
  return freeBytes
}

export function buildProbeBuildEnvironment(profile, input) {
  const systemRoot = requireAbsolutePath(input.systemRoot)
  const cargoHome = requireAbsolutePath(input.cargoHome)
  const rustupHome = requireAbsolutePath(input.rustupHome)
  const cargoBin = requireAbsolutePath(input.cargoBin)
  const cargoTargetDir = requireAbsolutePath(input.cargoTargetDir)
  const runtimeManifestPath = requireAbsolutePath(input.runtimeManifestPath)
  if (!isProbePathInside(HARNESS_UPDATE_SCRATCH_ROOT, profile.root)
      || !isProbePathInside(HARNESS_UPDATE_SCRATCH_ROOT, cargoTargetDir)
      || !isProbePathInside(profile.root, runtimeManifestPath)) {
    throw new Error("harness_probe_build_path_outside_root")
  }
  const system32 = path.join(systemRoot, "System32")
  const environment = {
    ...profileEnvironment(profile),
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: path.join(system32, "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: [cargoBin, system32, systemRoot].join(path.delimiter),
    CARGO_HOME: cargoHome,
    RUSTUP_HOME: rustupHome,
    CARGO_NET_OFFLINE: "true",
    CARGO_TARGET_DIR: cargoTargetDir,
    CODEVALANCHE_CLI_UPDATE_RUNTIME_MANIFEST: runtimeManifestPath,
  }
  assertEnvironmentIsolated(profile, environment)
  if (Object.keys(environment).some((key) => /(?:TOKEN|PASSWORD|SECRET|NPM_CONFIG)/iu.test(key))) {
    throw new Error("harness_probe_build_environment_not_isolated")
  }
  return environment
}

export function isProbePathInside(root, candidate) {
  if (!path.isAbsolute(root) || !path.isAbsolute(candidate)) return false
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

export function assertSafeProbeRoot(probeRoot) {
  if (!path.isAbsolute(probeRoot)) throw new Error("harness_probe_root_absolute_required")
  const root = path.resolve(probeRoot)
  if (!isProbePathInside(HARNESS_UPDATE_SCRATCH_ROOT, root) || samePhysicalPath(root, HARNESS_UPDATE_SCRATCH_ROOT)) {
    throw new Error("harness_probe_root_outside_scratch")
  }
  const relative = path.relative(path.resolve(HARNESS_UPDATE_SCRATCH_ROOT), root)
  if (relative.split(path.sep).some((component) => !/^[A-Za-z0-9._-]+$/u.test(component))) {
    throw new Error("harness_probe_root_component_invalid")
  }
  return root
}

export function resolveProbeRuntimeInputPaths(probeRoot) {
  const root = assertSafeProbeRoot(probeRoot)
  const inputDirectory = path.join(root, "input-runtime", "node")
  const nodePath = path.join(inputDirectory, "node.exe")
  const manifestPath = path.join(inputDirectory, "codevalanche-node-runtime.json")
  try {
    assertPlainAncestors(inputDirectory)
    assertPlainPath(nodePath)
    assertPlainPath(manifestPath)
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("harness_probe_runtime_input_missing")
    throw error
  }
  if (!fs.lstatSync(nodePath).isFile() || !fs.lstatSync(manifestPath).isFile()) {
    throw new Error("harness_probe_runtime_input_missing")
  }
  return { nodePath, manifestPath }
}

export function resolveProbeOutputRoot(probeRoot) {
  const root = assertSafeProbeRoot(probeRoot)
  return path.join(root, "output", "runtime", "cli-update")
}

/** Create a directory one component at a time after proving that every existing
 * component is ordinary. Recursive mkdir would follow an unexpected junction. */
export function ensurePlainProbeDirectory(target, allowedRoot = HARNESS_UPDATE_SCRATCH_ROOT) {
  const absolute = path.resolve(target)
  const root = path.resolve(allowedRoot)
  if (!isProbePathInside(root, absolute)) throw new Error("harness_probe_path_outside_root")
  ensurePlainDirectoryChain(root)
  const relative = path.relative(root, absolute)
  let current = root
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component)
    try {
      assertPlainPath(current)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
      fs.mkdirSync(current)
      assertPlainPath(current)
    }
  }
  return absolute
}

/** Remove only a tree owned below `allowedRoot`; reject a reparse point that leads
 * out of the tree before deleting any entry. No recursive-delete API is used and no
 * link is ever followed.
 *
 * Windows itself plants compatibility junctions in a fresh profile handed to a process:
 * `home\AppData\Local\Microsoft\Windows\INetCache\Content.IE5` points back into the same
 * INetCache, and refusing it failed every Gemini probe host on a GitHub-hosted runner
 * (robot run 38076293208, 10 Oct 2026). A link whose target lies inside the tree being
 * removed is deleted as a link; one that points anywhere else is refused. */
export function safeRemoveProbeTree(allowedRoot, target) {
  const root = path.resolve(allowedRoot)
  const absolute = path.resolve(target)
  if (!isProbePathInside(root, absolute) || samePhysicalPath(root, absolute)) {
    throw new Error("harness_probe_cleanup_outside_root")
  }
  assertPlainAncestors(root)
  const targetMetadata = lstatOrNull(absolute)
  if (!targetMetadata) return false
  assertPlainPath(absolute)
  const entries = []
  const inspect = current => {
    const linked = fs.lstatSync(current)
    if (linked.isSymbolicLink()) {
      const linkTarget = readProbeLinkTarget(current)
      if (!isProbePathInside(absolute, linkTarget)) throw new Error(`harness_probe_reparse_refused:link:${current}`)
      entries.push({ path: current, link: linkTarget, dev: linked.dev, ino: linked.ino })
      return
    }
    const metadata = assertPlainPath(current)
    if (metadata.isDirectory()) {
      const children = fs.readdirSync(current).sort()
      for (const child of children) inspect(path.join(current, child))
    } else if (!metadata.isFile()) {
      throw new Error("harness_probe_cleanup_non_file_refused")
    }
    entries.push({ path: current, directory: metadata.isDirectory(), dev: metadata.dev, ino: metadata.ino })
  }
  inspect(absolute)
  for (const entry of entries) {
    if (entry.link) {
      const metadata = fs.lstatSync(entry.path)
      if (!metadata.isSymbolicLink() || metadata.dev !== entry.dev || metadata.ino !== entry.ino
          || readProbeLinkTarget(entry.path) !== entry.link) {
        throw new Error("harness_probe_cleanup_identity_changed")
      }
      // Removes the link itself: a junction or directory link through rmdir, a file link through unlink.
      try { fs.rmdirSync(entry.path) } catch (error) {
        if (error?.code !== "ENOTDIR") throw error
        fs.unlinkSync(entry.path)
      }
      continue
    }
    const metadata = assertPlainPath(entry.path)
    if (metadata.dev !== entry.dev || metadata.ino !== entry.ino || metadata.isDirectory() !== entry.directory) {
      throw new Error("harness_probe_cleanup_identity_changed")
    }
    if (entry.directory) fs.rmdirSync(entry.path)
    else fs.unlinkSync(entry.path)
  }
  return true
}

/** Where a link points, as an absolute path without a namespace prefix (`\\?\`, `\??\`). */
function readProbeLinkTarget(link) {
  const raw = String(fs.readlinkSync(link)).replace(/^(?:\\\\\?\\|\\\?\?\\)/u, "")
  return path.resolve(path.dirname(link), raw)
}

function ensurePlainAncestors(target) {
  const absolute = path.resolve(target)
  const parsed = path.parse(absolute)
  const components = absolute.slice(parsed.root.length).split(/[\\/]+/u).filter(Boolean)
  let current = parsed.root
  assertPlainPath(current)
  for (const component of components) {
    current = path.join(current, component)
    try {
      assertPlainPath(current)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
      fs.mkdirSync(current)
      assertPlainPath(current)
    }
  }
}

function ensurePlainDirectoryChain(target) {
  const absolute = path.resolve(target)
  const parsed = path.parse(absolute)
  const components = absolute.slice(parsed.root.length).split(/[\\/]+/u).filter(Boolean)
  let current = parsed.root
  assertPlainPath(current)
  for (const component of components) {
    current = path.join(current, component)
    try {
      assertPlainPath(current)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
      fs.mkdirSync(current)
      assertPlainPath(current)
    }
  }
}

/** The refusal names the entry and what it was: robot run 38075203336 (10 Oct 2026) refused to
 * clean a probe tree on a GitHub-hosted runner and did not say which entry. */
function assertPlainPath(candidate) {
  const metadata = fs.lstatSync(candidate)
  if (metadata.isSymbolicLink()) throw new Error(`harness_probe_reparse_refused:link:${candidate}`)
  const physical = fs.realpathSync(candidate)
  if (samePhysicalPath(physical, path.resolve(candidate)) === false) {
    throw new Error(`harness_probe_reparse_refused:resolves-to:${physical}:${candidate}`)
  }
  return metadata
}

/** Prefer explicit toolchain homes and follow the current user defaults otherwise. */
export function resolveProbeToolchainHomes(env = process.env) {
  const cargoHome = requireAbsolutePath(env.CARGO_HOME || path.join(homedir(), ".cargo"))
  const rustupHome = requireAbsolutePath(env.RUSTUP_HOME || path.join(homedir(), ".rustup"))
  return { cargoHome, rustupHome, cargoBin: path.join(cargoHome, "bin") }
}

function requireAbsolutePath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Error("harness_probe_path_absolute_required")
  }
  return path.resolve(value)
}

function assertPlainAncestors(candidate) {
  const absolute = path.resolve(candidate)
  const parsed = path.parse(absolute)
  let current = parsed.root
  assertPlainPath(current)
  for (const component of absolute.slice(parsed.root.length).split(/[\\/]+/u).filter(Boolean)) {
    current = path.join(current, component)
    assertPlainPath(current)
  }
}

function lstatOrNull(candidate) {
  try { return fs.lstatSync(candidate) } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
}

function samePhysicalPath(left, right) {
  const normalize = value => {
    const resolved = path.resolve(String(value)).replace(/^\\\\\?\\/u, "")
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}
