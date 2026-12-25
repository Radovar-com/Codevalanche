// Assembles the Linux .deb from the staged application tree.
//
// WHY NOT `tauri bundle --bundles deb`. Tauri's Debian bundler installs the main
// executable at /usr/bin/<name> and the resources at /usr/lib/<product>/. Every
// part of this application that finds its payload does so BESIDE its own
// executable: bootstrap::packaged_payload_root (exe_dir/resources),
// packaged_dirs.rs, the agent process helper and the Claude permission bridge
// (agents_owners_plans.rs `helper_path`, agents_tools.rs `bridge_path`), the
// engine host's whisper lookup, the workspace kernel's pause file. That is the
// layout the Windows installer writes and the one the shell is tested against.
//
// So the .deb keeps it: the whole staged tree (the executable, resources/ and
// the root helpers) goes to /usr/lib/codevalanche/, and /usr/bin/codevalanche
// is a relative symlink to the executable. On Linux std::env::current_exe()
// reads /proc/self/exe, which is the resolved target, so every "beside the
// executable" lookup lands in /usr/lib/codevalanche/ whichever name started it.
// No Rust path code changes for Linux.
//
// The package metadata (Depends, Recommends, section, priority) is read from
// desktop/src-tauri/tauri.linux.conf.json, the one place it is declared.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { isCodevalancheElfFile } from "./codevalanche-desktop-elf.mjs"

export const CODEVALANCHE_DEB_PACKAGE_NAME = "codevalanche"
export const CODEVALANCHE_DEB_INSTALL_ROOT = "/usr/lib/codevalanche"
export const CODEVALANCHE_DEB_LAUNCHER = "/usr/bin/codevalanche"
export const CODEVALANCHE_DEB_MAIN_EXECUTABLE = "Codevalanche"
const DEBIAN_VERSION = /^[0-9][A-Za-z0-9.+~-]*$/u

/** Reads `bundle.linux.deb` from the Linux Tauri config. */
export function readCodevalancheDebConfig(linuxConfigPath) {
  const config = JSON.parse(readFileSync(linuxConfigPath, "utf8"))
  const deb = config?.bundle?.linux?.deb
  if (!deb || !Array.isArray(deb.depends) || deb.depends.length === 0) {
    throw new Error("[deb] tauri.linux.conf.json declares no bundle.linux.deb.depends")
  }
  return {
    depends: deb.depends.map(String),
    recommends: Array.isArray(deb.recommends) ? deb.recommends.map(String) : [],
    section: typeof deb.section === "string" ? deb.section : "devel",
    priority: typeof deb.priority === "string" ? deb.priority : "optional",
    icons: (config.bundle.icon ?? []).filter((icon) => /\.png$/iu.test(icon)),
  }
}

/** The DEBIAN/control file. Pure, so a test can assert it on any host. */
export function renderCodevalancheDebControl({ version, installedSizeKiB, config, maintainer = "Codevalanche <info@radovar.com>" }) {
  if (!DEBIAN_VERSION.test(String(version))) throw new Error(`[deb] invalid Debian version: ${version}`)
  if (!Number.isSafeInteger(installedSizeKiB) || installedSizeKiB <= 0) throw new Error("[deb] invalid installed size")
  const lines = [
    `Package: ${CODEVALANCHE_DEB_PACKAGE_NAME}`,
    `Version: ${version}`,
    "Architecture: amd64",
    `Maintainer: ${maintainer}`,
    `Installed-Size: ${installedSizeKiB}`,
    `Depends: ${config.depends.join(", ")}`,
    ...(config.recommends.length > 0 ? [`Recommends: ${config.recommends.join(", ")}`] : []),
    `Section: ${config.section}`,
    `Priority: ${config.priority}`,
    "Homepage: https://codevalanche.com",
    "Description: Codevalanche",
    " Desktop app for coding agents.",
  ]
  return `${lines.join("\n")}\n`
}

/** The .desktop entry. The product name is a brand, not translated text. */
export function renderCodevalancheDesktopEntry() {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Codevalanche",
    `Exec=${CODEVALANCHE_DEB_LAUNCHER} %U`,
    `Icon=${CODEVALANCHE_DEB_PACKAGE_NAME}`,
    "Terminal=false",
    "Categories=Development;IDE;",
    "StartupNotify=true",
    // The window's WM_CLASS is ("codevalanche", "Codevalanche"): the shell
    // matches the running window to this entry by its class.
    "StartupWMClass=Codevalanche",
    "",
  ].join("\n")
}

/**
 * The Debian version of a package: the app version, plus a Debian revision when
 * the same app version is packaged again (`1.1.85.2-2` sorts after `1.1.85.2`,
 * so apt upgrades over the earlier package). The app's own version is unchanged.
 */
export function codevalancheDebVersion(displayVersion, revision) {
  if (revision === undefined || revision === null || revision === "") return String(displayVersion)
  if (!/^[1-9][0-9]{0,3}$/u.test(String(revision))) throw new Error(`[deb] invalid Debian revision: ${revision}`)
  return `${displayVersion}-${revision}`
}

/** Runs a packaging tool and stops the build when it does not succeed. */
export function runCodevalancheDebPackagingTool(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.status !== 0) {
    throw new Error(`[deb] ${command} failed with ${result.status ?? result.error?.message ?? result.signal}`)
  }
}

/**
 * Copies the staged tree into the package root with Debian modes: directories
 * 0755, ELF images and files that were already executable 0755, the rest 0644.
 * Links are refused: the staged tree is the application, not a pointer to one.
 */
function copyTreeWithModes(source, destination, report) {
  mkdirSync(destination, { recursive: true, mode: 0o755 })
  chmodSync(destination, 0o755)
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    const metadata = lstatSync(from)
    if (metadata.isSymbolicLink()) throw new Error(`[deb] link in the staged tree: ${from}`)
    if (metadata.isDirectory()) {
      copyTreeWithModes(from, to, report)
      continue
    }
    if (!metadata.isFile()) throw new Error(`[deb] non-regular entry in the staged tree: ${from}`)
    copyFileSync(from, to)
    const executable = isCodevalancheElfFile(from) || (metadata.mode & 0o111) !== 0
    chmodSync(to, executable ? 0o755 : 0o644)
    report.bytes += metadata.size
    report.files += 1
    if (executable) report.executables.push(path.relative(report.root, from).split(path.sep).join("/"))
  }
}

/**
 * Builds the .deb with dpkg-deb. Returns the package path, its SHA-256 and the
 * list of files installed executable.
 */
export function buildCodevalancheDesktopDeb({ stagedRoot, outputDirectory, version, linuxConfigPath, srcTauriDir, workParent }) {
  if (process.platform !== "linux") throw new Error("[deb] linux_host_required")
  runCodevalancheDebPackagingTool(process.execPath, [path.resolve(import.meta.dirname, "contracts/check-agent-actions.mjs"), "--full"])
  const config = readCodevalancheDebConfig(linuxConfigPath)
  const main = path.join(stagedRoot, CODEVALANCHE_DEB_MAIN_EXECUTABLE)
  if (!statSync(main).isFile() || !isCodevalancheElfFile(main)) throw new Error(`[deb] main executable is not an ELF image: ${main}`)
  mkdirSync(workParent, { recursive: true })
  const packageRoot = mkdtempSync(path.join(workParent, "codevalanche-deb-"))
  try {
    const installRoot = path.join(packageRoot, ...CODEVALANCHE_DEB_INSTALL_ROOT.split("/").filter(Boolean))
    const report = { root: stagedRoot, bytes: 0, files: 0, executables: [] }
    for (const directory of ["usr", "usr/lib", "usr/bin", "usr/share", "usr/share/applications"]) {
      mkdirSync(path.join(packageRoot, directory), { recursive: true, mode: 0o755 })
      chmodSync(path.join(packageRoot, directory), 0o755)
    }
    copyTreeWithModes(stagedRoot, installRoot, report)
    symlinkSync(`../lib/codevalanche/${CODEVALANCHE_DEB_MAIN_EXECUTABLE}`, path.join(packageRoot, "usr", "bin", CODEVALANCHE_DEB_PACKAGE_NAME))
    writeFileSync(path.join(packageRoot, "usr", "share", "applications", `${CODEVALANCHE_DEB_PACKAGE_NAME}.desktop`), renderCodevalancheDesktopEntry(), { mode: 0o644 })
    for (const icon of config.icons) {
      const size = /(\d+)\.png$/iu.exec(icon)?.[1]
      if (!size) continue
      const directory = path.join(packageRoot, "usr", "share", "icons", "hicolor", `${size}x${size}`, "apps")
      mkdirSync(directory, { recursive: true, mode: 0o755 })
      copyFileSync(path.join(srcTauriDir, icon), path.join(directory, `${CODEVALANCHE_DEB_PACKAGE_NAME}.png`))
      chmodSync(path.join(directory, `${CODEVALANCHE_DEB_PACKAGE_NAME}.png`), 0o644)
    }
    runCodevalancheDebPackagingTool("chmod", ["-R", "go-w", path.join(packageRoot, "usr")])
    const debian = path.join(packageRoot, "DEBIAN")
    mkdirSync(debian, { mode: 0o755 })
    writeFileSync(path.join(debian, "control"), renderCodevalancheDebControl({
      version,
      installedSizeKiB: Math.max(1, Math.ceil(report.bytes / 1024)),
      config,
    }), { mode: 0o644 })
    mkdirSync(outputDirectory, { recursive: true })
    const debPath = path.join(outputDirectory, `${CODEVALANCHE_DEB_PACKAGE_NAME}_${version}_amd64.deb`)
    rmSync(debPath, { force: true })
    runCodevalancheDebPackagingTool("dpkg-deb", ["--root-owner-group", "--build", packageRoot, debPath])
    const sha256 = createHash("sha256").update(readFileSync(debPath)).digest("hex")
    return { debPath, sha256, sizeBytes: statSync(debPath).size, payloadFiles: report.files, payloadBytes: report.bytes, executables: report.executables.sort() }
  } finally {
    rmSync(packageRoot, { recursive: true, force: true })
  }
}
