// The build steps the Windows and the Linux Tauri builds share, declared once:
// scripts/build-codevalanche-desktop-tauri-windows.mjs and
// scripts/build-codevalanche-desktop-tauri-linux.mjs both read this table and
// this prune list instead of keeping their own copies.
//
// Each preparer names the platforms whose build runs it. A build runs its
// platform's entries in table order; the order is the Windows build's order.

import path from "node:path"
import { CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME } from "./codevalanche-desktop-agent-process-host.mjs"
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME } from "./codevalanche-desktop-claude-permission-bridge.mjs"
import { CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME } from "./release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"

const BOTH = Object.freeze(["win32", "linux"])
const WINDOWS = Object.freeze(["win32"])

const preparer = (script, args, platforms) => Object.freeze({ script, args: Object.freeze(args), platforms })

/**
 * The payload preparers that run after the process supervisor and the build
 * metadata, before the static Studio export. Both builds run the supervisor
 * and the metadata themselves (Windows through its npm route).
 */
export const CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PREPARERS = Object.freeze([
  // Engine host, downloader, automation delivery, updater verifier, terminal
  // launcher, agent process helper and Claude permission bridge. llama.cpp
  // ships as a signed on-demand runtime pack; compiling/staging its large
  // vendor archive here would slow the build without adding one payload byte.
  preparer("scripts/prepare-codevalanche-engine-host-package.mjs", ["--without-llama-server"], BOTH),
  preparer("scripts/prepare-codevalanche-whisper-server-package.mjs", [], WINDOWS),
  preparer("scripts/prepare-codevalanche-vc-runtime-package.mjs", [], WINDOWS),
  // The natural voice ships inside the installer (owner, 11 Nov 2026). The
  // build stops when its files are missing or differ from the pinned ones.
  preparer("scripts/prepare-codevalanche-natural-voice-package.mjs", [], BOTH),
  preparer("scripts/build-codevalanche-codex-job-launcher.mjs", [], WINDOWS),
  // The Codex CLI the app actually spawns, staged from the lockfile-pinned
  // platform package. Owner decision 2026-08-30: shipped in the installer
  // rather than left behind an on-demand runtime pack nothing installed.
  // Linux stages its Codex with prepare-codevalanche-codex-cli-package-linux.mjs
  // FIRST, before any of these: every later cargo build compiles its pin in.
  preparer("scripts/prepare-codevalanche-codex-cli-package.mjs", [], WINDOWS),
  // The Electron-era sidecar-env verification script died with
  // desktop/electron/sidecar-runtime.cjs (2026-08-30 cutover). The sidecar
  // environment authority is Rust (src/sidecar.rs), pinned by
  // `cargo test --test sidecar_contract` — run in this repo's CI gates.
  preparer("scripts/prepare-codevalanche-engine-control-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-kernel-host-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-bridge-tls-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-safe-reset-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-cli-update-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-account-credential-authority-package.mjs", [], BOTH),
  preparer("scripts/prepare-codevalanche-windows-power-package.mjs", [], WINDOWS),
  // Computer Use is not offered on Linux, but the sidecar refuses to boot a
  // packaged install whose computer-use host is missing (sidecar.rs
  // PACKAGED_EXECUTABLE_ENVIRONMENT); there the host reports itself unavailable.
  preparer("scripts/prepare-codevalanche-computer-use-package.mjs", [], BOTH),
])

/** The node argument lists of the preparers `platform`'s build runs, in order. */
export function codevalancheDesktopTauriPayloadPreparerCommands(platform) {
  return CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PREPARERS
    .filter((entry) => entry.platforms.includes(platform))
    .map((entry) => [entry.script, ...entry.args])
}

/**
 * tauri-build copies resources but never removes vanished ones, so both builds
 * delete these before cargo runs: the resources tree and the files copied to
 * the install ROOT (the licence notices, the agent process helper and the
 * Claude permission bridge), in the shared cargo output and in the two
 * per-checkout release folders an older build may have left.
 */
export function codevalancheDesktopTauriStaleResourcePaths({ cargoOutputRoot, srcTauriDir, repoRoot }) {
  const srcTauriRelease = path.join(srcTauriDir, "target", "release")
  const repoRelease = path.join(repoRoot, "target", "release")
  const releaseDirectories = [cargoOutputRoot, srcTauriRelease, repoRelease]
  return [
    path.join(cargoOutputRoot, "resources"),
    path.join(cargoOutputRoot, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME),
    path.join(srcTauriRelease, "resources"),
    path.join(repoRelease, "resources"),
    path.join(srcTauriRelease, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME),
    path.join(repoRelease, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME),
    ...releaseDirectories.map((directory) => path.join(directory, CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME)),
    ...releaseDirectories.map((directory) => path.join(directory, CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME)),
  ]
}

/**
 * The cargo and rustup homes a POSIX build names for its preparers. Some of
 * them (prepare-codevalanche-cli-update-package.mjs through
 * probes/harness-update/common.mjs resolveProbeToolchainHomes) refuse to guess
 * a home off Windows, while rustup's own installer exports none: the Linux
 * build fills in rustup's defaults ($HOME/.cargo, $HOME/.rustup) and keeps any
 * home the environment already names.
 */
export function codevalancheDesktopPosixToolchainHomes(env, home) {
  if (typeof home !== "string" || !path.posix.isAbsolute(home)) throw new Error("posix_toolchain_home_absolute_required")
  return {
    CARGO_HOME: env.CARGO_HOME || path.posix.join(home, ".cargo"),
    RUSTUP_HOME: env.RUSTUP_HOME || path.posix.join(home, ".rustup"),
  }
}
