import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

/**
 * Builds and stages `codevalanche-bridge-tls` for packaging.
 *
 * Without this the installed application had NO pinned transport at all.
 * `resolveCodevalancheDesktopBridgeTlsHostPath` (desktop/electron/bridge-tls.cjs:90)
 * searches `resources/runtime/bridge-tls/` first inside a packaged app, nothing
 * staged it there, and the dev-tree fallbacks under
 * `desktop/native/rust/target/**` do not exist in an installed build — so
 * `main.cjs` took its `else` branch and logged "mobile bridge TLS host not found
 * — bridge stays HTTP with v1 pairing" (main.cjs:1673). Measured 2026-08-18.
 *
 * That mattered more than a missing feature: the Mobile companion's 19/19
 * round-trip — including "a wrong pin refuses the desktop instead of trusting
 * the network" — was produced against a DEV desktop, where the release binary
 * happens to sit in the Cargo target directory. The packaged product it was
 * read as describing served plain HTTP.
 *
 * Shape is deliberately identical to its siblings: a release build from the
 * checked-out sources, staged with a sha256 manifest so the packaged smoke can
 * hash-verify the shipped bytes instead of trusting a filename.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const workspaceRoot = path.join(repoRoot, "desktop", "native", "rust")
// The crate is codevalanche-bridge-tls; its [[bin]] is the exact host name the
// Tauri runtime package resolves.
const binaryName = process.platform === "win32"
  ? "codevalanche-bridge-tls-host.exe"
  : "codevalanche-bridge-tls-host"

export function prepareCodevalancheBridgeTlsPackage(input = {}) {
  const outputRoot = path.resolve(
    input.outputRoot || path.join(repoRoot, ".creator", "bridge-tls-package"),
  )

  execFileSync("cargo", ["build", "--release", "-p", "codevalanche-bridge-tls"], {
    cwd: workspaceRoot,
    stdio: "inherit",
  })

  const builtBinary = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), binaryName)
  if (!existsSync(builtBinary)) {
    throw new Error(`[bridge-tls-package] release binary missing after build: ${builtBinary}`)
  }

  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(outputRoot, { recursive: true })
  const stagedBinary = path.join(outputRoot, binaryName)
  copyFileSync(builtBinary, stagedBinary)

  const sha256 = createHash("sha256").update(readFileSync(stagedBinary)).digest("hex")
  const manifest = {
    format: "codevalanche-bridge-tls-package/v1",
    binary: binaryName,
    sha256,
    stagedAt: new Date().toISOString(),
  }
  writeFileSync(
    path.join(outputRoot, "bridge-tls-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  return { outputRoot, stagedBinary, sha256 }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheBridgeTlsPackage()
  console.log(`[bridge-tls-package] staged ${staged.stagedBinary} sha256=${staged.sha256}`)
}
