import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

/**
 * Builds and stages the Rust engine control plane for packaging
 * (WO-RUST-LOCAL-ENGINE-R1, slice R1-C4), mirroring the engine-host package's
 * shape: a release build from the checked-out sources, staged with a sha256
 * manifest so the packaged smoke can hash-verify the shipped bytes.
 * The Tauri payload map stages `.creator/engine-control-package` at
 * `resources/runtime/engine-control`, the path the selection seam resolves.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const workspaceRoot = path.join(repoRoot, "desktop", "native", "rust")
const binaryName = process.platform === "win32" ? "codevalanche-engine-control.exe" : "codevalanche-engine-control"

export function prepareCodevalancheEngineControlPackage(input = {}) {
  const outputRoot = path.resolve(input.outputRoot || path.join(repoRoot, ".creator", "engine-control-package"))

  execFileSync("cargo", ["build", "--release", "-p", "codevalanche-engine-control"], {
    cwd: workspaceRoot,
    stdio: "inherit",
  })

  const builtBinary = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), binaryName)
  if (!existsSync(builtBinary)) {
    throw new Error(`[engine-control-package] release binary missing after build: ${builtBinary}`)
  }

  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(outputRoot, { recursive: true })
  const stagedBinary = path.join(outputRoot, binaryName)
  copyFileSync(builtBinary, stagedBinary)

  const sha256 = createHash("sha256").update(readFileSync(stagedBinary)).digest("hex")
  const manifest = {
    format: "codevalanche-engine-control-package/v1",
    binary: binaryName,
    sha256,
    stagedAt: new Date().toISOString(),
  }
  writeFileSync(path.join(outputRoot, "engine-control-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  return { outputRoot, stagedBinary, sha256 }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheEngineControlPackage()
  console.log(`[engine-control-package] staged ${staged.stagedBinary} sha256=${staged.sha256}`)
}
