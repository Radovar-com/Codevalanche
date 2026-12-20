import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const rustRoot = path.join(root, "desktop", "native", "rust")
const packageRoot = path.join(root, ".creator", "account-credential-authority-package")
const executableName = process.platform === "win32"
  ? "codevalanche-account-credential-authority.exe"
  : "codevalanche-account-credential-authority"
if (!new Set(["win32", "darwin", "linux"]).has(process.platform)) {
  throw new Error(`account credential authority packaging is unsupported on ${process.platform}`)
}
const target = process.platform === "darwin" ? "aarch64-apple-darwin" : null
const cargoArgs = ["build", "--release", "-p", "codevalanche-account-credential-authority"]
if (target) cargoArgs.push("--target", target)
execFileSync("cargo", cargoArgs, {
  cwd: rustRoot,
  stdio: "inherit",
  windowsHide: true,
})
const source = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot: rustRoot, target }), executableName)
rmSync(packageRoot, { recursive: true, force: true })
mkdirSync(packageRoot, { recursive: true })
const destination = path.join(packageRoot, executableName)
copyFileSync(source, destination)
const bytes = readFileSync(destination)
writeFileSync(path.join(packageRoot, "codevalanche-account-credential-authority-package.json"), `${JSON.stringify({
  format: "codevalanche.account-credential-authority-package.v1",
  executable: executableName,
  exeSha256: createHash("sha256").update(bytes).digest("hex"),
  platform: process.platform,
  arch: process.platform === "win32" ? windowsTarget().arch : process.arch,
}, null, 2)}\n`)
process.stdout.write(`${packageRoot}\n`)
