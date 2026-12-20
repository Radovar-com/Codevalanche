// Gives the next Codevalanche Desktop EXE its own number (owner 20 Oct 2026:
// simple numbering from 1.0.0). Run it, commit the result, then build:
//   npm run desktop:version:next              patch + 1   (1.0.0 -> 1.0.1)
//   npm run desktop:version:next -- --minor   feature     (1.0.4 -> 1.1.0)
//   npm run desktop:version:next -- --build   test build  (1.1.69 -> 1.1.69.1 -> 1.1.69.2)
//   npm run desktop:version:next -- --set X.Y.Z
// It rewrites every place the app version is declared (package.json,
// tauri.conf.json, the shell's Cargo.toml and its Cargo.lock entry) at once and
// prints the new version alone on the last line.

import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  nextCodevalancheDesktopVersion,
  readCodevalancheDesktopVersion,
  writeCodevalancheDesktopVersion,
} from "./codevalanche-desktop-version.mjs"

export function parseCodevalancheDesktopVersionBumpArgs(argv) {
  let request = { kind: "patch" }
  let dryRun = false
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--minor") request = { kind: "minor" }
    else if (token === "--patch") request = { kind: "patch" }
    else if (token === "--build") request = { kind: "build" }
    else if (token === "--set") {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) throw new Error("[desktop-version] --set needs a version, e.g. --set 1.2.0")
      request = { kind: "set", version: value }
      index += 1
    } else if (token.startsWith("--set=")) request = { kind: "set", version: token.slice("--set=".length) }
    else if (token === "--dry-run") dryRun = true
    else throw new Error(`[desktop-version] unknown argument: ${token}`)
  }
  return { request, dryRun }
}

export function bumpCodevalancheDesktopVersion(repoRoot, argv, io) {
  const { request, dryRun } = parseCodevalancheDesktopVersionBumpArgs(argv)
  const current = readCodevalancheDesktopVersion(repoRoot, io?.readText)
  const next = nextCodevalancheDesktopVersion(current, request)
  const files = dryRun ? [] : writeCodevalancheDesktopVersion(repoRoot, next, io)
  return { current, next, files, dryRun }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url))
  const result = bumpCodevalancheDesktopVersion(repoRoot, process.argv.slice(2))
  console.error(result.dryRun
    ? `[desktop-version] would change ${result.current} -> ${result.next} (dry run, nothing written)`
    : `[desktop-version] ${result.current} -> ${result.next} in ${result.files.join(", ")}; commit this before building the EXE`)
  console.log(result.next)
}
