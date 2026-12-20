// The installer's own NSIS sources, hashed for the build receipt (update
// rollback phase 2, 12 Oct 2026).
//
// makensis compiles the generated template, the hooks file Tauri includes by
// absolute path, and every .nsh those include: the rollback, its restore half,
// the process authority and the generated payload-path budget. They are found by FOLLOWING the !include graph rather than
// from a list, so an include is hashed the day it is added, and an include this
// cannot resolve fails the build instead of going unhashed. installer-ui.nsh,
// which P6 inlines into the template, is listed beside them.
//
// Not repository sources, and so not listed: NSIS's own headers (LogicLib.nsh,
// MUI2.nsh, ...) and what Tauri renders beside installer.nsi (utils.nsh,
// FileAssociation.nsh, the language files) - those come from the Tauri CLI the
// same receipt binds by identity (`tools.tauriCli`).

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const INCLUDE_LINE = /^[ \t]*!include[ \t]+(?:\/\S+[ \t]+)*(?:"([^"\r\n]*)"|(\S+))[ \t]*(?:;.*)?$/u
const FILE_EXISTS_GUARD = /^[ \t]*!if[ \t]+\/FileExists[ \t]+"([^"\r\n]*)"/u
const FILEDIR = "${__FILEDIR__}\\"
const TAURI_DIR = "${CODEVALANCHE_DESKTOP_TAURI_DIR}\\"

function resolveInclude(target, includingFile, srcTauriDir, hooksPath) {
  if (target === "{{installer_hooks}}") return hooksPath
  if (target.startsWith(FILEDIR)) return path.join(path.dirname(includingFile), ...target.slice(FILEDIR.length).split("\\"))
  // installer-process-authority.nsh defines it as its own ${__FILEDIR__}: desktop/src-tauri.
  if (target.startsWith(TAURI_DIR)) return path.join(srcTauriDir, ...target.slice(TAURI_DIR.length).split("\\"))
  // The language files Tauri renders into its output directory.
  if (target === "{{this}}") return null
  if (/\$\{|\{\{/u.test(target)) {
    throw new Error(`[nsis-sources] installer_include_unresolved: ${path.basename(includingFile)} includes ${target}`)
  }
  // A bare name: an NSIS header, or a file Tauri renders beside installer.nsi.
  return null
}

function previousCodeLine(lines, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const line = lines[cursor].trim()
    if (line !== "" && !/^[;#]/u.test(line)) return line
  }
  return ""
}

/**
 * @param {{ repoRoot: string, templatePath: string, hooksPath: string }} input
 * @returns {Array<{ path: string, sha256: string, sizeBytes: number }>} sorted by path
 */
export function collectCodevalancheDesktopNsisInstallerSources({ repoRoot, templatePath, hooksPath }) {
  const srcTauriDir = path.dirname(path.resolve(hooksPath))
  const inlined = path.join(srcTauriDir, "installer-ui.nsh")
  const queue = [path.resolve(templatePath), path.resolve(hooksPath), ...(existsSync(inlined) ? [inlined] : [])]
  const entries = new Map()
  while (queue.length > 0) {
    const file = queue.shift()
    if (entries.has(file)) continue
    const relative = path.relative(repoRoot, file)
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`[nsis-sources] installer_source_outside_repo: ${file}`)
    }
    const bytes = readFileSync(file)
    entries.set(file, {
      path: relative.split(path.sep).join("/"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
    })
    const lines = bytes.toString("utf8").split(/\r?\n/u)
    lines.forEach((line, index) => {
      const match = INCLUDE_LINE.exec(line)
      if (!match) return
      const target = match[1] ?? match[2]
      const resolved = resolveInclude(target, file, srcTauriDir, path.resolve(hooksPath))
      if (!resolved) return
      if (existsSync(resolved)) {
        queue.push(path.resolve(resolved))
        return
      }
      // `!if /FileExists "<same>"` around it: absent is a state the compile allows.
      if (FILE_EXISTS_GUARD.exec(previousCodeLine(lines, index))?.[1] === target) return
      throw new Error(`[nsis-sources] installer_include_missing: ${path.basename(file)} includes ${target}`)
    })
  }
  return [...entries.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}
