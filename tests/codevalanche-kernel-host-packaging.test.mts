// Can the shipped application find the kernel host at all?
//
// Both engines resolved the binary from `desktop/native/rust/target/release`,
// which is a path in a CHECKOUT and does not exist inside an installed
// application. The packaged build also did not ship the binary: four Rust
// executables were staged into the installer and this one was not.
//
// Together those two facts meant the index and inventory engines could reach
// `Selectable` in development and never reach `Packaged` at all — switching
// either on inside the shipped product would have found nothing. Every green
// test in this vertical was green about a checkout.
//
// These tests are cheap and none of them needs an installer, which is the
// point: the gap was structural and visible in the build configuration, and
// nobody had looked.

import "./_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH_ENV as CODEVALANCHE_KERNEL_HOST_PATH_ENV,
  CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV as CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV,
} from "../lib/desktop/codevalancheDesktopSidecarLaunchEnvironment.ts"
import {
  CODEVALANCHE_KERNEL_HOST_PACKAGED_SUBPATH,
  codevalancheKernelHostBinaryName,
  codevalancheKernelHostCandidatePaths,
  resolveCodevalancheKernelHostPath,
} from "../lib/desktop/codevalancheKernelHostPath.ts"
import { codevalancheDesktopTauriPayloadPreparerCommands } from "../scripts/codevalanche-desktop-tauri-build-steps.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BUILDER_CONFIG = path.join(REPO_ROOT, "scripts", "codevalanche-desktop-tauri-payload.mjs")
const WINDOWS_BUILD = path.join(
  REPO_ROOT, "scripts", "build-codevalanche-desktop-tauri-windows.mjs",
)

test("the packaged build ships the kernel host", () => {
  // The half that no amount of runtime testing can substitute for: if the
  // installer does not carry the binary, no resolution order can find it.
  const config = readFileSync(BUILDER_CONFIG, "utf8")
  assert.match(
    config,
    /\.\.\/\.\.\/\.creator\/kernel-host-package\//u,
    "the Tauri payload does not stage the kernel host package",
  )
  assert.match(
    config,
    /resources\/runtime\/kernel-host\//u,
    "the kernel host is staged somewhere the resolver does not look",
  )
})

test("the build stages the kernel host before packaging", () => {
  // Shipping a directory that nothing fills produces an installer with an empty
  // folder in it, which is worse than no entry: the config would claim the
  // binary is there.
  const build = readFileSync(WINDOWS_BUILD, "utf8").replace(/\r\n/gu, "\n")
  assert.match(build, /runNode\(preparer, baseBuildEnv\)/u, "the Windows build never runs the shared preparer table")
  assert.ok(
    codevalancheDesktopTauriPayloadPreparerCommands("win32").some(([script]) => script === "scripts/prepare-codevalanche-kernel-host-package.mjs"),
    "the Windows build never runs the kernel host staging script",
  )
})

test("a packaged app looks inside itself before it looks at a checkout", () => {
  // The ordering that matters on a developer's machine, where BOTH paths exist.
  // An installed application reaching past itself into a working tree would run
  // whatever that tree last built — a different binary from the one shipped,
  // with no indication which answered.
  const candidates = codevalancheKernelHostCandidatePaths({
    env: {},
    repoRoot: "C:/checkout",
    resourcesPath: "C:/Program Files/Codevalanche/resources",
    platform: "win32",
  })
  const packagedIndex = candidates.findIndex((entry) => entry.includes("Program Files"))
  const checkoutIndex = candidates.findIndex((entry) => entry.includes("checkout"))
  assert.ok(packagedIndex >= 0, "the packaged location is not searched at all")
  assert.ok(checkoutIndex >= 0, "the checkout location is not searched at all")
  assert.ok(
    packagedIndex < checkoutIndex,
    "an installed app would prefer a developer checkout over its own bundled binary",
  )
})

test("an explicit override beats everything, including the shipped binary", () => {
  // The reason to set the override is usually that the shipped binary is the
  // thing under suspicion, so it has to win.
  const candidates = codevalancheKernelHostCandidatePaths({
    env: { [CODEVALANCHE_KERNEL_HOST_PATH_ENV]: "D:/build/host.exe" },
    repoRoot: "C:/checkout",
    resourcesPath: "C:/Program Files/Codevalanche/resources",
    platform: "win32",
  })
  assert.equal(candidates[0], "D:/build/host.exe")
})

test("the packaged path is the one the Tauri resource map actually writes", () => {
  // Two strings that must agree and live in different files. If the resolver
  // and the packaging config drift, the binary ships and is never found — the
  // most expensive kind of green build.
  const config = readFileSync(BUILDER_CONFIG, "utf8")
  const expected = CODEVALANCHE_KERNEL_HOST_PACKAGED_SUBPATH.replace(/\\/gu, "/")
  assert.equal(expected, "runtime/kernel-host")
  assert.ok(
    config.includes(`"resources/${expected}/"`),
    `the resolver looks in ${expected}; the packaging config disagrees`,
  )
})

test("resolution reports every place it looked when it finds nothing", () => {
  // "No kernel host binary was found" is unactionable. The candidate list is
  // what turns it into a bug report.
  const candidates = codevalancheKernelHostCandidatePaths({
    env: {},
    repoRoot: "C:/checkout",
    resourcesPath: "C:/app/resources",
    platform: "win32",
  })
  assert.ok(candidates.length >= 2)
  assert.equal(
    resolveCodevalancheKernelHostPath({
      env: {},
      repoRoot: "C:/checkout",
      resourcesPath: "C:/app/resources",
      platform: "win32",
      exists: () => false,
    }),
    null,
  )
})

test("the binary name follows the platform", () => {
  assert.equal(codevalancheKernelHostBinaryName("win32"), "codevalanche-native-host.exe")
  assert.equal(codevalancheKernelHostBinaryName("darwin"), "codevalanche-native-host")
  assert.equal(codevalancheKernelHostBinaryName("linux"), "codevalanche-native-host")
})

test("the Next sidecar finds the packaged binary, where process.resourcesPath is undefined", () => {
  // The product's search and inventory routes do NOT run in the Electron main
  // process. They run in the Next sidecar, an ordinary Node process where
  // `process.resourcesPath` does not exist — so resolving from that property
  // alone left the packaged branch dead in the only process that needed it,
  // and the resolver fell through to a checkout path that is not on an
  // installed machine.
  // The value must be absolute for the machine that reads it, so it is this host's.
  const resources = path.resolve(path.parse(process.cwd()).root, "Program Files", "Codevalanche", "resources")
  const candidates = codevalancheKernelHostCandidatePaths({
    env: { [CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV]: resources },
    repoRoot: path.resolve("checkout"),
    platform: process.platform,
    // No resourcesPath: this is what the sidecar actually sees.
  })
  assert.ok(
    candidates.some((entry) => entry.includes("Program Files") && entry.includes("kernel-host")),
    `the sidecar cannot see the packaged binary: ${candidates.join(", ")}`,
  )
})

test("an unusable resources path is ignored rather than joined onto nothing", () => {
  // A relative value joined onto whatever working directory the sidecar happens
  // to have produces a path that is neither the packaged location nor an error.
  // The failure then looks like a missing binary rather than a bad launch.
  for (const bad of ["", "   ", "resources", "./resources", "..\resources"]) {
    const candidates = codevalancheKernelHostCandidatePaths({
      env: { [CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV]: bad },
      repoRoot: "C:/checkout",
      platform: "win32",
    })
    assert.ok(
      candidates.every((entry) => !entry.includes("kernel-host")),
      `${JSON.stringify(bad)} produced a packaged candidate: ${candidates.join(", ")}`,
    )
  }
})

test("the environment path outranks Electron's own, and the override outranks both", () => {
  // Ordering, stated once: an operator override, then whatever the launcher
  // told us, then Electron's own property, then the checkout.
  const candidates = codevalancheKernelHostCandidatePaths({
    env: {
      [CODEVALANCHE_KERNEL_HOST_PATH_ENV]: "D:/suspect/host.exe",
      [CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV]: "C:\App\resources",
    },
    resourcesPath: "C:\Electron\resources",
    repoRoot: "C:/checkout",
    platform: "win32",
  })
  assert.equal(candidates[0], "D:/suspect/host.exe")
  // `resourcesPath` is an explicit argument and still wins over the env var,
  // because a caller that passed one knows more than the environment does.
  assert.ok(candidates[1]?.includes("Electron"), candidates.join(", "))
})

test("the single Tauri payload map owns the kernel host", () => {
  const config = readFileSync(BUILDER_CONFIG, "utf8")
  assert.match(config, /\.\.\/\.\.\/\.creator\/kernel-host-package\//u)
  assert.match(config, /resources\/runtime\/kernel-host\//u)
  const tauriConfig = readFileSync(path.join(REPO_ROOT, "desktop", "src-tauri", "tauri.conf.json"), "utf8")
  assert.doesNotMatch(tauriConfig, /kernel-host-package/u)
})
