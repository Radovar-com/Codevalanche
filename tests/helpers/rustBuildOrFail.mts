/**
 * BUILD-OR-FAIL for the pre-harness Rust suites.
 *
 * The migrated satellites get this guarantee from `prepareRustSatellite`. The
 * ones still on dedicated suites did not, and two of them showed exactly what
 * that costs, both at exit 0:
 *
 *   tests/adapters/rust-pty-host-lifecycle.test.mts        pass 0 / fail 0 / skipped 4
 *   tests/codevalanche-rust-downloader-integrity.test.mts   pass 1 / skipped 12
 *
 * Their skip messages were honest — one of them literally says "SKIPPED
 * EXPLICITLY (not silently)" — and that is the trap. A truthful message is read
 * by a human; an exit code is read by a gate. Nothing that reads exit codes
 * could tell those runs apart from a run that proved something.
 *
 * The objection those files recorded is real and is answered rather than
 * ignored: "building Rust inside a Node gate phase would make an unrelated suite
 * pay for a toolchain it does not own." So this helper does not build
 * unconditionally. It rebuilds only what the calling suite is ABOUT, and it
 * fails loudly — with the cargo output — instead of
 * degrading to a skip. `tests/codevalanche-rust-contained-fileops.test.mts` has done
 * exactly this since it was written; this is that pattern, shared.
 *
 * A PLATFORM skip is a different thing and stays legal: ConPTY does not exist on
 * Linux, and no build makes it exist. What is no longer legal is skipping
 * because nobody ran cargo.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { resolveCodevalancheCargoOutputDirectory } from "../../scripts/codevalanche-desktop-cargo-target.mjs"

import { resolveCargoExecutable } from "./rustSatelliteHarness.mts"

export interface RustBuildOrFailOptions {
  /** What the suite is grading, for the failure message. */
  readonly label: string
  /** Absolute path of the Cargo workspace to build in. */
  readonly workspaceDir: string
  /** Absolute path of the executable that must exist afterwards. */
  readonly binaryPath: string
  /** Extra `cargo build --release` arguments (features, -p, --offline). */
  readonly cargoArgs?: readonly string[]
  /** A cold build with dependencies needs minutes. */
  readonly timeoutMs?: number
}

/**
 * Rebuilds `binaryPath` before its suite runs. An existing target executable
 * may be from a prior protocol version, so only that artifact is removed before
 * Cargo rebuilds its current release target; the helper never cleans a workspace.
 * Throws — never returns a
 * "skip this suite" signal, because there is no such signal to return.
 */
export function ensureRustBinaryBuilt(options: RustBuildOrFailOptions): void {
  if (existsSync(options.binaryPath)) rmSync(options.binaryPath)

  const cargo = resolveCargoExecutable()
  const args = ["build", "--release", ...(options.cargoArgs ?? [])]
  const build = spawnSync(cargo, args, {
    cwd: options.workspaceDir,
    encoding: "utf8",
    windowsHide: true,
    timeout: options.timeoutMs ?? 10 * 60_000,
  })

  assert.equal(
    build.status,
    0,
    `${options.label}: \`cargo ${args.join(" ")}\` FAILED in ${options.workspaceDir}.\n` +
      "This is a FAILURE, not a skip: a suite that cannot obtain its subject has proved nothing, " +
      "and exit 0 over zero executed tests is indistinguishable from success to every gate that reads it.\n" +
      `${build.stdout ?? ""}\n${build.stderr ?? ""}`,
  )
  // Every build on this PC goes to the one shared CARGO_TARGET_DIR (owner rule, 13 Nov 2026), so cargo
  // leaves the binary there, not under the checkout. Suites name the checkout path: give them a real copy.
  const built = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot: options.workspaceDir }), path.basename(options.binaryPath))
  if (!existsSync(options.binaryPath) && path.resolve(built) !== path.resolve(options.binaryPath) && existsSync(built)) {
    mkdirSync(path.dirname(options.binaryPath), { recursive: true })
    copyFileSync(built, options.binaryPath)
  }
  assert.ok(
    existsSync(options.binaryPath),
    `${options.label}: cargo reported success but ${options.binaryPath} is absent. ` +
      "Either the binary name changed or it is behind a feature this build did not enable.",
  )
}
