import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const workspaceRoot = path.join(repoRoot, "desktop", "native", "rust")
const binaryName = process.platform === "win32"
  ? "codevalanche-windows-power-host.exe"
  : "codevalanche-windows-power-host"

/**
 * Stages the native Windows power authority for packaging.
 *
 * The binary is hashed on the way in, exactly like every other Rust payload:
 * the process that holds a scoped OS power request is one whose bytes the
 * installer receipt must be able to name.
 */
export function prepareCodevalancheWindowsPowerPackage(input = {}) {
  const outputRoot = path.resolve(
    input.outputRoot || path.join(repoRoot, ".creator", "windows-power-package"),
  )

  execFileSync("cargo", ["build", "--release", "-p", "codevalanche-windows-power"], {
    cwd: workspaceRoot,
    stdio: "inherit",
  })

  const builtBinary = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), binaryName)
  if (!existsSync(builtBinary)) {
    throw new Error("[windows-power-package] release binary missing after build: " + builtBinary)
  }

  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(outputRoot, { recursive: true })
  const stagedBinary = path.join(outputRoot, binaryName)
  copyFileSync(builtBinary, stagedBinary)
  const sha256 = createHash("sha256").update(readFileSync(stagedBinary)).digest("hex")
  writeFileSync(
    path.join(outputRoot, "windows-power-manifest.json"),
    JSON.stringify({
      format: "codevalanche-windows-power-package/v1",
      binary: binaryName,
      sha256,
      stagedAt: new Date().toISOString(),
    }, null, 2) + "\n",
  )
  return { outputRoot, stagedBinary, sha256 }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheWindowsPowerPackage()
  console.log("[windows-power-package] staged " + staged.stagedBinary + " sha256=" + staged.sha256)
}
