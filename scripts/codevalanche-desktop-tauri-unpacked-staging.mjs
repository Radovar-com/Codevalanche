import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs"
import { linkCodevalancheBuildTree, copyCodevalancheBuildSnapshot } from "./codevalanche-desktop-build-copy.mjs"
import { tmpdir } from "node:os"
import path from "node:path"

import { CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME } from "./release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"
import { CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME } from "./codevalanche-desktop-agent-process-host.mjs"
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME } from "./codevalanche-desktop-claude-permission-bridge.mjs"

// Resources whose destination is the install ROOT rather than resources/: the
// installer writes them beside the executable, so the unpacked payload must too
// (the pre/post-bundle path sets are compared file by file).
export const CODEVALANCHE_DESKTOP_TAURI_ROOT_RESOURCE_FILES = Object.freeze([
  CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
  CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME,
  CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME,
])
const ROOT_RESOURCE_FILES = CODEVALANCHE_DESKTOP_TAURI_ROOT_RESOURCE_FILES

const ephemeralRoots = new Set()
let cleanupRegistered = false

export function stageCodevalancheDesktopTauriUnpackedPayload({
  cargoOutputRoot,
  mainExecutableName,
  stageParent = tmpdir(),
  // The name the installed product carries: the Windows installer writes
  // Codevalanche.exe; the Linux package ships the bare Codevalanche.
  stagedExecutableName = "Codevalanche.exe",
}) {
  const sourceRoot = path.resolve(String(cargoOutputRoot || ""))
  const resources = path.join(sourceRoot, "resources")
  if (!existsSync(resources) || !statSync(resources).isDirectory()) {
    throw new Error("tauri_unpacked_resources_missing")
  }
  const mainBinary = readdirSync(sourceRoot)
    .filter((name) => mainExecutableName ? name === mainExecutableName : name.toLowerCase().endsWith(".exe"))
    .map((name) => path.join(sourceRoot, name))
    .find((candidate) => statSync(candidate).isFile())
  if (!mainBinary) throw new Error("tauri_unpacked_main_executable_missing")

  const parent = path.resolve(String(stageParent || ""))
  if (parent === path.parse(parent).root) throw new Error("tauri_unpacked_stage_parent_invalid")
  mkdirSync(parent, { recursive: true })
  const stagedRoot = mkdtempSync(path.join(parent, "codevalanche-tauri-unpacked-"))
  try {
    copyCodevalancheBuildSnapshot(mainBinary, path.join(stagedRoot, stagedExecutableName))
    linkCodevalancheBuildTree(resources, path.join(stagedRoot, "resources"), {
      // The Codex inventory deliberately rejects multiple links. Preserve that
      // trust boundary; do not weaken its verifier to save a staging copy.
      canLink: (entry) => !path.relative(resources, entry).startsWith(`runtime${path.sep}codex-cli${path.sep}`),
    })
    for (const name of ROOT_RESOURCE_FILES) {
      const source = path.join(sourceRoot, name)
      if (existsSync(source) && statSync(source).isFile()) copyCodevalancheBuildSnapshot(source, path.join(stagedRoot, name))
    }
  } catch (error) {
    rmSync(stagedRoot, { recursive: true, force: true })
    throw error
  }
  registerCleanup(stagedRoot)
  return stagedRoot
}

function registerCleanup(stagedRoot) {
  ephemeralRoots.add(stagedRoot)
  if (cleanupRegistered) return
  cleanupRegistered = true
  process.once("exit", () => {
    for (const root of ephemeralRoots) rmSync(root, { recursive: true, force: true })
    ephemeralRoots.clear()
  })
}

export function cleanupCodevalancheDesktopTauriUnpackedPayload(root) {
  if (!ephemeralRoots.has(root)) throw new Error("tauri_unpacked_cleanup_not_owned")
  rmSync(root, { recursive: true, force: true })
}
