import "./prepare-test-tmpdir.mjs"

import { spawnSync } from "node:child_process"
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

import { isolateCodevalancheTestLaneProfileEnvironment } from "./codevalanche-e2e-profile-isolation.mjs"

// Codevalanche's OWN locators, set before any test module is evaluated, so product
// code never falls back to the developer's real user data, the real usage ledger,
// or `.creator-workspaces` under process.cwd() (the repository root) during a lane.
// Same three names and the same rule as tests/_helpers/codevalancheTestSandboxIsolate.mts:
// a lane, a test, or a parent process that chose its own location keeps it, but a
// locator inherited from the app (a terminal or an agent started inside it) that
// names the real profile is replaced, or unset when it is not one of the three. The
// ambient locators (APPDATA, LOCALAPPDATA, USERPROFILE, HOME) are deliberately NOT
// touched, so the isolation pin's poison detector keeps working; its probes strip
// these three again before observing a file.
const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-test-lane-"))
isolateCodevalancheTestLaneProfileEnvironment(process.env, { isolatedRoot })
process.on("exit", () => {
  try {
    rmSync(isolatedRoot, { recursive: true, force: true })
  } catch {
    // Litter in the OS temp directory is not a correctness problem; never fail a lane here.
  }
})

const CONTAINED_FS_ENV_NAME = "CODEVALANCHE_CONTAINED_FS_PROBE_EXE"
const KERNEL_HOST_ENV_NAME = "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH"
const SAFE_RESET_ENV_NAME = "CODEVALANCHE_DESKTOP_SAFE_RESET_HOST_PATH"
const NATIVE_BUILD_ARGS = Object.freeze([
  "build",
  "--release",
  "--features",
  "codevalanche-contained-fs/probe-cli",
  "-p",
  "codevalanche-contained-fs",
  "-p",
  "codevalanche-native-host",
  "-p",
  "codevalanche-bridge-tls",
  "-p",
  "codevalanche-safe-reset",
  // R11: the automation delivery host the store and schedule tests drive must
  // exist at the canonical release path of the checkout under test.
  "-p",
  "codevalanche-automation-delivery",
  // F5 uses the real process identity reader from this checkout's supervisor.
  "-p",
  "codevalanche-process-supervisor",
  "--offline",
])

export function verifyCanonicalNativeTestAuthority(input, deps = {}) {
  const pathApi = deps.pathApi || path
  const lstat = deps.lstatSync || lstatSync
  const realpath = deps.realpathSync || realpathSync.native
  try {
    const expectedRoot = pathApi.resolve(input.expectedRoot)
    const expectedPath = pathApi.resolve(input.expectedPath)
    if (pathApi.basename(expectedPath) !== input.expectedName) return null
    if (pathApi.dirname(expectedPath) !== expectedRoot) return null
    const stats = lstat(expectedPath)
    if (stats.isSymbolicLink() || !stats.isFile()) return null
    const physicalRoot = realpath(expectedRoot)
    const physicalPath = realpath(expectedPath)
    if (physicalRoot !== expectedRoot || physicalPath !== expectedPath) return null
    return expectedPath
  } catch {
    return null
  }
}

export function prepareCodevalancheNativeTestAuthorities(input = {}, deps = {}) {
  const repoRoot = path.resolve(input.repoRoot || fileURLToPath(new URL("..", import.meta.url)))
  const rustRoot = path.join(repoRoot, "desktop", "native", "rust")
  const releaseRoot = resolveCodevalancheCargoOutputDirectory({ workspaceRoot: rustRoot })
  const platform = input.platform || process.platform
  const suffix = platform === "win32" ? ".exe" : ""
  const definitions = [
    { env: CONTAINED_FS_ENV_NAME, name: `codevalanche-contained-fs-probe${suffix}` },
    // The kernel host resolver looks in the checkout's own target folder; a shared CARGO_TARGET_DIR lives elsewhere,
    // so the canonical output is named explicitly (the same file as the default when the target is the default).
    { env: KERNEL_HOST_ENV_NAME, name: `codevalanche-native-host${suffix}` },
    { env: null, name: `codevalanche-bridge-tls-host${suffix}` },
    { env: SAFE_RESET_ENV_NAME, name: `codevalanche-safe-reset-host${suffix}` },
    { env: null, name: `codevalanche-process-supervisor${suffix}` },
  ]
  if (input.build !== false) {
    const build = (deps.spawnSync || spawnSync)(
      "cargo",
      [...NATIVE_BUILD_ARGS],
      { cwd: rustRoot, stdio: input.stdio || "inherit", shell: false, windowsHide: true },
    )
    if (build.error || build.status !== 0) {
      throw build.error
        ?? new Error(`could not build the native test authorities (exit ${build.status ?? "unknown"})`)
    }
  }

  const verified = {}
  for (const definition of definitions) {
    const expectedPath = path.join(releaseRoot, definition.name)
    const canonical = verifyCanonicalNativeTestAuthority({
      expectedRoot: releaseRoot,
      expectedPath,
      expectedName: definition.name,
    }, deps)
    if (!canonical) {
      throw new Error(`native test authority is not the canonical release output: ${definition.name}; run npm run test:prepare-native first`)
    }
    verified[definition.name] = canonical
    if (definition.env) {
      ;(input.env || process.env)[definition.env] = canonical
    }
  }
  return {
    build: { command: "cargo", args: [...NATIVE_BUILD_ARGS] },
    releaseRoot,
    authorities: verified,
  }
}

// Direct execution is the explicit compile step. An import by a test runner
// only validates and publishes the already prepared canonical binaries.
const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
prepareCodevalancheNativeTestAuthorities({ build: Boolean(invokedDirectly) })
