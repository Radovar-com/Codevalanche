import { linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCodevalancheCargoTargetDirectory } from "./codevalanche-desktop-cargo-target.mjs"

export const CARGO_TARGET_OWNER_FILE = ".codevalanche-installer-checkout.json"
const SCHEMA = "codevalanche.installer-cargo-target.v1"
// The machine's build queue gives each checkout its own target folder and
// writes that checkout's path, as plain text, in this file.
const BUILD_QUEUE_OWNER_FILE = ".copie-de-lucru"

function readIfPresent(file) {
  try { return readFileSync(file, "utf8") } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

function realOrGiven(file) {
  try { return realpathSync.native(file) } catch { return path.resolve(file) }
}

// null: no marker. undefined: a marker that cannot be read.
function readOwner(marker) {
  const text = readIfPresent(marker)
  if (text === null) return null
  try {
    const owner = JSON.parse(text)
    if (owner?.schema === SCHEMA && typeof owner.checkout === "string" && owner.checkout) return owner.checkout
  } catch { /* Reported below as unreadable. */ }
  return undefined
}

// Cargo decides what to rebuild by file times, so a target folder that another
// checkout compiled into can hand that checkout's code to this installer.
// An installer build therefore uses only a folder that was empty when this
// checkout claimed it, or one the build queue gave to this checkout. Nothing is
// ever deleted here: a refused folder stays as it is. Development builds and
// tests do not come through this check.
export function claimCodevalancheInstallerCargoTarget({ repoRoot, targetDirectory, platform = process.platform }) {
  mkdirSync(targetDirectory, { recursive: true })
  // Real paths, so a junction or another spelling names the same folder.
  const checkout = realpathSync.native(repoRoot)
  const target = realpathSync.native(targetDirectory)
  const marker = path.join(target, CARGO_TARGET_OWNER_FILE)
  const refuse = reason => {
    throw new Error(`[tauri-build] cargo_target_not_owned: ${reason}\n  target:   ${target}\n  checkout: ${checkout}\n`
      + "  Nothing was compiled or deleted. Set CARGO_TARGET_DIR to a new empty folder used only by this checkout's installer builds.")
  }
  const requireSame = owner => {
    if (!owner) refuse("its owner marker cannot be read")
    const same = platform === "win32" ? owner.toLowerCase() === checkout.toLowerCase() : owner === checkout
    if (!same) refuse(`the folder belongs to another checkout: ${owner}`)
  }
  const queued = readIfPresent(path.join(target, BUILD_QUEUE_OWNER_FILE))
  if (queued !== null) requireSame(queued.trim() && realOrGiven(queued.trim()))
  let owner = readOwner(marker)
  if (owner === null) {
    if (queued === null && readdirSync(target).length > 0) refuse("the folder already holds files and does not say which checkout made them")
    // Written beside the folder and linked in, so the marker appears whole and
    // only one of two builds starting together can create it.
    const draft = `${target}.${randomUUID()}.owner`
    try {
      writeFileSync(draft, JSON.stringify({ schema: SCHEMA, checkout }) + "\n", { flag: "wx" })
      try { linkSync(draft, marker) } catch (error) { if (error.code !== "EEXIST") throw error }
    } finally { rmSync(draft, { force: true }) }
    owner = readOwner(marker)
  }
  requireSame(owner)
  return { target, checkout }
}

// Outside the build queue, a release job that compiles anything before the
// installer script claims the folder first: node scripts/codevalanche-desktop-cargo-target-owner.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url))
  const targetDirectory = resolveCodevalancheCargoTargetDirectory({ workspaceRoot: path.join(repoRoot, "desktop/native/rust") })
  try {
    console.log(`[tauri-build] cargo target ${claimCodevalancheInstallerCargoTarget({ repoRoot, targetDirectory }).target}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
