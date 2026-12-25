import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { planCodevalancheDesktopTauriPayload } from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import {
  CODEVALANCHE_DESKTOP_LINUX_DROPPED_SOURCES,
  CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_DESTINATION,
  planCodevalancheDesktopTauriLinuxPayload,
} from "../../scripts/codevalanche-desktop-tauri-payload-linux.mjs"
import {
  readCodevalancheDebConfig,
  renderCodevalancheDebControl,
  renderCodevalancheDesktopEntry,
  codevalancheDebVersion,
  runCodevalancheDebPackagingTool,
} from "../../scripts/codevalanche-desktop-deb.mjs"
import { isCodevalancheElfFile } from "../../scripts/codevalanche-desktop-elf.mjs"
import {
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PREPARERS,
  codevalancheDesktopPosixToolchainHomes,
  codevalancheDesktopTauriPayloadPreparerCommands,
} from "../../scripts/codevalanche-desktop-tauri-build-steps.mjs"
import { CODEVALANCHE_CODEX_CLI_LINUX_REQUIRED_FILES, readLinuxCodexContract } from "../../scripts/prepare-codevalanche-codex-cli-package-linux.mjs"
import { isCodevalancheExtensionlessElfExecutable } from "../../scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"
import { CODEVALANCHE_DESKTOP_SATELLITE_PINS } from "../../scripts/codevalanche-desktop-satellite-pins.mjs"
import { CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME } from "../../scripts/codevalanche-desktop-agent-process-host.mjs"
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME } from "../../scripts/codevalanche-desktop-claude-permission-bridge.mjs"

const repo = path.resolve(import.meta.dirname, "../..")
const linuxConfig = path.join(repo, "desktop", "src-tauri", "tauri.linux.conf.json")

function withRoot(run: (root: string) => void) {
  const root = mkdtempSync(path.join(tmpdir(), "cv-linux-package-"))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("the Linux payload is the Windows map minus the declared Windows-only entries", () => {
  const windows = planCodevalancheDesktopTauriPayload("native").resources
  const linux = planCodevalancheDesktopTauriLinuxPayload()
  // Every declared drop names a real Windows entry: a stale drop would hide a rename.
  for (const source of Object.keys(CODEVALANCHE_DESKTOP_LINUX_DROPPED_SOURCES)) {
    assert.ok(Object.hasOwn(windows, source), `dropped source is not in the Windows map: ${source}`)
    assert.equal(linux.resources[source], null, source)
  }
  const shipped = Object.entries(linux.resources).filter(([, destination]) => destination !== null)
  for (const [source, destination] of shipped) {
    assert.doesNotMatch(String(source), /\.(?:exe|dll|ico)$/iu)
    assert.doesNotMatch(String(destination), /\.(?:exe|dll|ico)$/iu)
  }
  const destinations = new Set(shipped.map(([, destination]) => destination))
  for (const required of [
    "resources/runtime/engine-host/",
    "resources/runtime/engine-control/",
    "resources/runtime/kernel-host/",
    "resources/runtime/computer-use/",
    "resources/runtime/codex-cli/",
    "resources/runtime/account-credentials/",
    "resources/app/studio-static/",
    "resources/build-info/creator-desktop-build-info.json",
    "codevalanche-agent-process-host",
    "codevalanche-claude-permission-bridge",
    CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_DESTINATION,
  ]) assert.ok(destinations.has(required), `missing on Linux: ${required}`)
  // Without its host the Terminal panel can only ask for a reinstall.
  assert.equal(linux.resources["../../.creator/pty-host-package/"], "resources/native/")
  assert.equal(
    CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_DESTINATION,
    "resources/runtime/onnxruntime/x86_64-unknown-linux-gnu/lib/libonnxruntime.so.1.30.0",
  )
})

test("the Windows payload keeps its Windows file names on a Windows host", { skip: process.platform !== "win32" }, () => {
  assert.equal(CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME, "codevalanche-agent-process-host.exe")
  assert.equal(CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME, "codevalanche-claude-permission-bridge.exe")
  assert.deepEqual(
    CODEVALANCHE_DESKTOP_SATELLITE_PINS.map((pin) => pin.expectedName),
    ["codevalanche-updater-verification.exe", "codevalanche-cli-update-host.exe"],
  )
  const windows = planCodevalancheDesktopTauriPayload("native").resources
  assert.equal(windows["../../.creator/agent-process-host-package/codevalanche-agent-process-host.exe"], "codevalanche-agent-process-host.exe")
})

test("the .deb metadata comes from tauri.linux.conf.json", () => {
  const config = readCodevalancheDebConfig(linuxConfig)
  assert.ok(config.depends.includes("libwebkit2gtk-4.1-0"))
  assert.ok(config.depends.includes("libsecret-1-0"))
  assert.ok(config.depends.includes("libayatana-appindicator3-1"))
  assert.ok(config.recommends.includes("gnome-keyring"))
  // Without these the UI falls back to a Helvetica clone and monochrome emoji (WebKitGTK reads no Windows/macOS font names).
  assert.ok(config.recommends.includes("fonts-ubuntu | fonts-noto-core"))
  assert.ok(config.recommends.includes("fonts-noto-color-emoji"))
  assert.deepEqual(config.icons, ["app-icons/icon-256.png", "app-icons/codevalanche-app-icon-default-512.png"])
  const control = renderCodevalancheDebControl({ version: "1.1.85.2", installedSizeKiB: 1234, config })
  assert.match(control, /^Package: codevalanche\nVersion: 1\.1\.85\.2\nArchitecture: amd64\n/u)
  assert.match(control, /\nInstalled-Size: 1234\n/u)
  assert.match(control, /\nDepends: libwebkit2gtk-4\.1-0, libgtk-3-0t64 \| libgtk-3-0, /u)
  assert.ok(control.endsWith("\n"))
  assert.throws(() => renderCodevalancheDebControl({ version: "v1.1", installedSizeKiB: 1, config }), /invalid Debian version/u)
  const entry = renderCodevalancheDesktopEntry()
  assert.match(entry, /^\[Desktop Entry\]\n/u)
  assert.match(entry, /\nExec=\/usr\/bin\/codevalanche %U\n/u)
  assert.match(entry, /\nIcon=codevalanche\n/u)
  assert.match(entry, /\nStartupWMClass=Codevalanche\n/u)
  // A repackaging of the same app version sorts after it, so apt upgrades over it.
  assert.equal(codevalancheDebVersion("1.1.85.2", undefined), "1.1.85.2")
  assert.equal(codevalancheDebVersion("1.1.85.2", "2"), "1.1.85.2-2")
  assert.match(renderCodevalancheDebControl({ version: "1.1.85.2-2", installedSizeKiB: 1, config }), /\nVersion: 1\.1\.85\.2-2\n/u)
  assert.throws(() => codevalancheDebVersion("1.1.85.2", "0"), /invalid Debian revision/u)
  assert.throws(() => codevalancheDebVersion("1.1.85.2", "2;rm"), /invalid Debian revision/u)
})

function writeCodexFixture(root: string, overrides: { installedOs?: string[], lockIntegrity?: string } = {}) {
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@openai/codex": "0.179.0" } }))
  writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
    packages: {
      "node_modules/@openai/codex": {
        optionalDependencies: { "@openai/codex-linux-x64": "npm:@openai/codex@0.179.0-linux-x64" },
      },
      "node_modules/@openai/codex-linux-x64": {
        name: "@openai/codex",
        version: "0.179.0-linux-x64",
        resolved: "https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz",
        integrity: overrides.lockIntegrity ?? "sha512-fixture",
        os: ["linux"],
        cpu: ["x64"],
      },
    },
  }))
  const platformRoot = path.join(root, "node_modules", "@openai", "codex-linux-x64")
  mkdirSync(path.join(platformRoot, "vendor", "x86_64-unknown-linux-musl", "bin"), { recursive: true })
  writeFileSync(path.join(platformRoot, "package.json"), JSON.stringify({
    name: "@openai/codex",
    version: "0.179.0-linux-x64",
    os: overrides.installedOs ?? ["linux"],
    cpu: ["x64"],
  }))
}

test("the Linux Codex is bound to its exact lockfile entry", () => {
  withRoot((root) => {
    writeCodexFixture(root)
    const contract = readLinuxCodexContract({ sourceRepoRoot: root })
    assert.equal(contract.integrity, "sha512-fixture")
    assert.equal(contract.entrypoint, "bin/codex")
    assert.equal(contract.vendorRoot, path.join(root, "node_modules", "@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl"))
  })
  withRoot((root) => {
    writeCodexFixture(root, { installedOs: ["win32"] })
    assert.throws(() => readLinuxCodexContract({ sourceRepoRoot: root }), /does not match the lockfile/u)
  })
  withRoot((root) => {
    writeCodexFixture(root, { lockIntegrity: "sha1-weak" })
    assert.throws(() => readLinuxCodexContract({ sourceRepoRoot: root }), /lockfile entry/u)
  })
})

test("only a real ELF image without an extension counts as a Linux host executable", () => {
  withRoot((root) => {
    const elf = path.join(root, "codevalanche-engine-host")
    writeFileSync(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))
    const script = path.join(root, "launcher")
    writeFileSync(script, "#!/bin/sh\necho hi\n")
    const named = path.join(root, "image.bin")
    writeFileSync(named, Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
    assert.equal(isCodevalancheExtensionlessElfExecutable(elf), true)
    assert.equal(isCodevalancheExtensionlessElfExecutable(script), false)
    assert.equal(isCodevalancheExtensionlessElfExecutable(named), false)
    assert.equal(isCodevalancheExtensionlessElfExecutable(path.join(root, "missing")), false)
  })
})

test("one ELF reader serves the .deb, the Linux payload check and the notices", () => {
  withRoot((root) => {
    const elf = path.join(root, "image.so")
    writeFileSync(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]))
    const short = path.join(root, "short")
    writeFileSync(short, Buffer.from([0x7f, 0x45]))
    assert.equal(isCodevalancheElfFile(elf), true)
    assert.equal(isCodevalancheElfFile(short), false)
    assert.equal(isCodevalancheElfFile(path.join(root, "missing")), false)
  })
  for (const script of ["scripts/codevalanche-desktop-deb.mjs", "scripts/build-codevalanche-desktop-tauri-linux.mjs", "scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"]) {
    const source = readFileSync(path.join(repo, script), "utf8")
    assert.match(source, /import \{ isCodevalancheElfFile \} from "[./]+codevalanche-desktop-elf\.mjs"/u, script)
    assert.doesNotMatch(source, /0x7f, 0x45, 0x4c, 0x46/u, `${script} keeps its own ELF magic`)
  }
})

test("the Linux build runs the Windows preparer table's Linux entries, in the Windows order", () => {
  const windows = codevalancheDesktopTauriPayloadPreparerCommands("win32")
  const linux = codevalancheDesktopTauriPayloadPreparerCommands("linux")
  assert.equal(windows.length, CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PREPARERS.length, "every preparer runs on Windows")
  assert.deepEqual(linux, windows.filter(([script]) => linux.some(([candidate]) => candidate === script)), "same relative order")
  assert.deepEqual(linux, [
    ["scripts/prepare-codevalanche-engine-host-package.mjs", "--without-llama-server"],
    ["scripts/prepare-codevalanche-natural-voice-package.mjs"],
    ["scripts/prepare-codevalanche-engine-control-package.mjs"],
    ["scripts/prepare-codevalanche-kernel-host-package.mjs"],
    ["scripts/prepare-codevalanche-bridge-tls-package.mjs"],
    ["scripts/prepare-codevalanche-safe-reset-package.mjs"],
    ["scripts/prepare-codevalanche-cli-update-package.mjs"],
    ["scripts/prepare-codevalanche-account-credential-authority-package.mjs"],
    ["scripts/prepare-codevalanche-computer-use-package.mjs"],
  ])
  const source = readFileSync(path.join(repo, "scripts", "build-codevalanche-desktop-tauri-linux.mjs"), "utf8")
  assert.match(source, /for \(const preparer of codevalancheDesktopTauriPayloadPreparerCommands\("linux"\)\) runNode\(preparer\)/u)
  // No preparer list of its own: the table is the one place a preparer is added.
  assert.doesNotMatch(source, /"scripts\/prepare-codevalanche-(?:engine-host|engine-control|kernel-host|computer-use|natural-voice)-package\.mjs"/u)
})

test("a packaging tool that fails stops the .deb build", () => {
  assert.throws(() => runCodevalancheDebPackagingTool(process.execPath, ["-e", "process.exit(3)"]), /\[deb\] .* failed with 3/u)
  assert.throws(() => runCodevalancheDebPackagingTool(path.join(tmpdir(), "codevalanche-no-such-tool"), []), /\[deb\] .* failed with /u)
  runCodevalancheDebPackagingTool(process.execPath, ["-e", "process.exit(0)"])
})

test("the Linux build names rustup's default homes and keeps homes the environment names", () => {
  assert.deepEqual(codevalancheDesktopPosixToolchainHomes({}, "/home/cv"), { CARGO_HOME: "/home/cv/.cargo", RUSTUP_HOME: "/home/cv/.rustup" })
  assert.deepEqual(codevalancheDesktopPosixToolchainHomes({ CARGO_HOME: "/opt/cargo", RUSTUP_HOME: "/opt/rustup" }, "/home/cv"), { CARGO_HOME: "/opt/cargo", RUSTUP_HOME: "/opt/rustup" })
  assert.throws(() => codevalancheDesktopPosixToolchainHomes({}, "relative"), /posix_toolchain_home_absolute_required/u)
  const build = readFileSync(path.join(repo, "scripts/build-codevalanche-desktop-tauri-linux.mjs"), "utf8")
  assert.match(build, /codevalancheDesktopPosixToolchainHomes\(baseBuildEnv, homedir\(\)\)/u)
})

test("the Linux Codex payload must hold ripgrep and bubblewrap beside the CLI", () => {
  assert.deepEqual([...CODEVALANCHE_CODEX_CLI_LINUX_REQUIRED_FILES], ["bin/codex", "codex-path/rg", "codex-resources/bwrap"])
})
