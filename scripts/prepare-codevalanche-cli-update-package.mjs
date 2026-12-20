import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"
import {
  ensurePlainProbeDirectory,
  isProbePathInside,
  resolveProbeToolchainHomes,
  safeRemoveProbeTree,
} from "./probes/harness-update/common.mjs"

// The CLI update host alone: Claude Code's native update and installer, and the Codex
// release update. Nothing beside it: no npm runtime and no Node.
const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const rustRoot = path.join(repoRoot, "desktop", "native", "rust")
const binaryName = process.platform === "win32" ? "codevalanche-cli-update-host.exe" : "codevalanche-cli-update-host"
if (process.argv.length > 2) {
  throw new Error("[cli-update-package] this script takes no arguments")
}
const scratchParent = path.join(repoRoot, "scratchpad")
const requestedOutputRoot = String(process.env.CODEVALANCHE_CLI_UPDATE_PACKAGE_OUTPUT_ROOT || "").trim()
const outputRoot = requestedOutputRoot
  ? path.resolve(requestedOutputRoot)
  : path.join(repoRoot, ".creator", "cli-update-package")
const outputAllowedRoot = requestedOutputRoot ? scratchParent : path.join(repoRoot, ".creator")
if (requestedOutputRoot && !isProbePathInside(scratchParent, outputRoot)) {
  throw new Error("[cli-update-package] test output root must stay under scratchpad")
}
if (requestedOutputRoot) ensurePlainProbeDirectory(scratchParent, repoRoot)
ensurePlainProbeDirectory(path.dirname(outputRoot), outputAllowedRoot)
safeRemoveProbeTree(outputAllowedRoot, outputRoot)
ensurePlainProbeDirectory(outputRoot, outputAllowedRoot)

const toolchain = resolveProbeToolchainHomes()
const cargoEnvironment = {
  ...process.env,
  CARGO_HOME: toolchain.cargoHome,
  RUSTUP_HOME: toolchain.rustupHome,
  CARGO_NET_OFFLINE: "true",
  PATH: [toolchain.cargoBin, process.env.PATH || ""].filter(Boolean).join(path.delimiter),
}
execFileSync("cargo", ["build", "--release", "-p", "codevalanche-cli-update"], {
  cwd: rustRoot,
  stdio: "inherit",
  env: cargoEnvironment,
})
const source = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot: rustRoot, env: cargoEnvironment }), binaryName)
if (!existsSync(source)) throw new Error("[cli-update-package] release binary missing")
const target = path.join(outputRoot, binaryName)
copyFileSync(source, target)
const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex")
writeFileSync(path.join(outputRoot, "cli-update-manifest.json"), JSON.stringify({
  format: "codevalanche-cli-update-package/v1",
  binary: binaryName,
  sha256,
}, null, 2) + "\n")
console.log(`[cli-update-package] staged ${target} sha256=${sha256}`)
