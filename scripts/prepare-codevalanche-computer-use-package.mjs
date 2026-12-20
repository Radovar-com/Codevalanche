import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const workspaceRoot = path.join(repoRoot, "desktop", "native", "rust")
const binaryName = process.platform === "win32"
  ? "codevalanche-computer-use-host.exe"
  : "codevalanche-computer-use-host"

export function prepareCodevalancheComputerUsePackage(input = {}) {
  const outputRoot = path.resolve(
    input.outputRoot || path.join(repoRoot, ".creator", "computer-use-package"),
  )
  execFileSync("cargo", ["build", "--release", "-p", "codevalanche-computer-use-host"], {
    cwd: workspaceRoot,
    stdio: "inherit",
  })
  const builtBinary = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), binaryName)
  if (!existsSync(builtBinary)) {
    throw new Error(`[computer-use-package] release binary missing after build: ${builtBinary}`)
  }

  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(outputRoot, { recursive: true })
  const stagedBinary = path.join(outputRoot, binaryName)
  copyFileSync(builtBinary, stagedBinary)
  const sha256 = createHash("sha256").update(readFileSync(stagedBinary)).digest("hex")
  writeFileSync(
    path.join(outputRoot, "computer-use-manifest.json"),
    `${JSON.stringify({
      format: "codevalanche-computer-use-package/v1",
      binary: binaryName,
      sha256,
      platform: process.platform,
      arch: process.platform === "win32" ? windowsTarget().arch : process.arch,
      stagedAt: new Date().toISOString(),
    }, null, 2)}\n`,
  )
  return { outputRoot, stagedBinary, sha256 }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheComputerUsePackage()
  console.log(`[computer-use-package] staged ${staged.stagedBinary} sha256=${staged.sha256}`)
}
