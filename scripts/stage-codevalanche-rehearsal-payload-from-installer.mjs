// Stages the `.creator/*-package` payloads and the static Studio export a `--rehearsal` build reuses,
// from an UNPACKED installer of the same release (7-Zip, `$R8`), instead of rebuilding every native
// sidecar. Only the shell (Codevalanche.exe) is then compiled, with the rehearsal install identity.
//
// Why: P31 T4 needs rehearsal-identity installers (own uninstall key, own profile, own single-instance
// lock, fault seam) to run the REAL recovery executor without touching the owner's install. The
// rehearsal build already reuses staged payloads by design; this fills them from shipped bytes.
//
//   node scripts/stage-codevalanche-rehearsal-payload-from-installer.mjs --payload <unpacked>\$R8 [--dry-run]
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP, CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE, CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION } from "./codevalanche-desktop-tauri-payload.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const srcTauri = path.join(repoRoot, "desktop", "src-tauri")

/** resources/native/ is shared by five packages: each keeps the files named after it. */
export const NATIVE_SPLIT = Object.freeze({
  "rust-downloader-package": ["codevalanche-downloader.exe", "codevalanche-rust-downloader-package.json"],
  "automation-delivery-package": ["codevalanche-automation-delivery-host.exe", "codevalanche-automation-delivery-package.json"],
  "updater-verification-package": ["codevalanche-updater-verification.exe", "creator-updater-verification-package.json"],
  "pty-host-package": ["codevalanche-pty-host.exe", "codevalanche-pty-host-package.json"],
  "terminal-launcher-package": ["codevalanche-terminal.exe", "codevalanche-terminal-launcher-package.json"],
})

/**
 * The copy plan: [from (inside the unpacked payload), to (inside the repository), kind]. Pure.
 * Directory packages skip files another entry of the map places at the same destination.
 */
export function stagingPlan(map = CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP) {
  const plan = []
  const fileDestinations = new Set(Object.entries(map).filter(([source]) => !source.endsWith("/")).map(([, destination]) => destination))
  for (const [source, destination] of Object.entries(map)) {
    if (!source.startsWith("../../.creator/")) continue
    const target = path.join(srcTauri, ...source.split("/"))
    if (!source.endsWith("/")) { plan.push({ from: destination, to: target, kind: "file" }); continue }
    if (destination === "resources/native/") {
      const pkg = source.slice("../../.creator/".length, -1)
      for (const name of NATIVE_SPLIT[pkg] ?? []) plan.push({ from: destination + name, to: path.join(target, name), kind: "file" })
      continue
    }
    const skip = [...fileDestinations].filter((file) => file.startsWith(destination)).map((file) => file.slice(destination.length))
    plan.push({ from: destination, to: target, kind: "dir", skip })
  }
  plan.push({ from: CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION, to: path.join(srcTauri, ...CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE.split("/")), kind: "dir", skip: [] })
  return plan
}

function main(argv) {
  const payload = argv[argv.indexOf("--payload") + 1]
  if (!payload || !existsSync(path.join(payload, "Codevalanche.exe"))) throw new Error("--payload must be an unpacked installer's $R8 folder")
  const dryRun = argv.includes("--dry-run")
  for (const step of stagingPlan()) {
    const from = path.join(payload, ...step.from.split("/"))
    if (!existsSync(from)) { console.log(`missing in payload: ${step.from}`); continue }
    console.log(`${step.kind} ${step.from} -> ${path.relative(repoRoot, step.to)}`)
    if (dryRun) continue
    if (step.kind === "file") { mkdirSync(path.dirname(step.to), { recursive: true }); copyFileSync(from, step.to); continue }
    const skip = new Set(step.skip.map((name) => path.join(from, ...name.split("/")).toLowerCase()))
    cpSync(from, step.to, { recursive: true, filter: (file) => !skip.has(path.resolve(file).toLowerCase()) })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
