#!/usr/bin/env node
// Build the Rust supervisor and emit its exact native-build receipt.
//
// The real lifecycle suite loads a prebuilt helper strictly through this receipt shape
// (`tests/helpers/windowsProcessSupervisorNativeHarness.mts` -> loadPrebuiltNativeSupervisor).
//
// Every hash is computed from bytes on disk. Nothing here is self-attested.

import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import process from "node:process"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"
import { rustEnvironment } from "./rust-toolchain.mjs"

function fail(stableName) {
  process.stderr.write(`codevalanche-process-supervisor-rust: ${stableName}\n`)
  process.exit(1)
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}


function parseArgs(argv) {
  const parsed = { cargo: null, profile: "release" }
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (value === undefined) fail("invalid_arguments")
    if (flag === "--cargo") parsed.cargo = value
    else if (flag === "--profile") parsed.profile = value
    else fail("invalid_arguments")
  }
  if (parsed.profile !== "release" && parsed.profile !== "debug") fail("invalid_profile")
  return parsed
}

function main() {
  if (!["win32", "linux", "darwin"].includes(process.platform)
    || !["x64", "arm64"].includes(process.arch)) fail("unsupported_platform")
  const input = parseArgs(process.argv.slice(2))
  const repositoryRoot = realpathSync(process.cwd())
  const workspace = path.join(repositoryRoot, "desktop", "native", "rust")
  const sourcePath = path.join(workspace, "process-supervisor", "src", "main.rs")
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) fail("source_missing")

  const suffix = process.platform === "win32" ? ".exe" : ""
  const cargo = input.cargo
    ?? path.join(process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "bin", `cargo${suffix}`)
  if (!existsSync(cargo) || !statSync(cargo).isFile()) fail("cargo_missing")

  // Resolve the compiler before choosing an output. Unix guardians use their
  // actual host target; Windows retains the required MSVC candidate target.
  const shim = path.join(path.dirname(cargo), `rustc${suffix}`)
  if (!existsSync(shim)) fail("rustc_missing")
  const sysroot = spawnSync(shim, ["--print", "sysroot"], { env: rustEnvironment(), encoding: "utf8", windowsHide: true })
  if (sysroot.status !== 0) fail("rustc_sysroot_failed")
  const rustc = path.join(String(sysroot.stdout ?? "").trim(), "bin", `rustc${suffix}`)
  if (!existsSync(rustc)) fail("rustc_missing")
  const version = spawnSync(rustc, ["--version"], { encoding: "utf8", windowsHide: true })
  if (version.status !== 0) fail("rustc_version_failed")
  const hostQuery = spawnSync(rustc, ["-vV"], { encoding: "utf8", windowsHide: true })
  if (hostQuery.status !== 0) fail("rustc_host_failed")
  const hostLine = String(hostQuery.stdout ?? "").split(/\r?\n/u).find((line) => line.startsWith("host: "))
  if (hostLine === undefined) fail("rustc_host_failed")
  const host = hostLine.slice("host: ".length).trim()
  const architecture = process.arch === "arm64" ? "aarch64" : "x86_64"
  const hostPattern = process.platform === "win32" ? /^(x86_64|aarch64)-pc-windows-msvc$/u
    : process.platform === "darwin" ? new RegExp(`^${architecture}-apple-darwin$`, "u")
      : new RegExp(`^${architecture}-unknown-linux-(?:gnu|musl)$`, "u")
  if (!hostPattern.test(host)) fail("rustc_host_mismatch")
  const target = process.platform === "win32" ? windowsTarget().triple : host

  const cargoArgs = ["build", "-p", "codevalanche-process-supervisor", "--target", target]
  if (input.profile === "release") cargoArgs.push("--release")
  const built = spawnSync(cargo, cargoArgs, {
    cwd: workspace,
    encoding: "utf8",
    windowsHide: true,
  })
  if (built.status !== 0) {
    process.stderr.write(`${built.stdout ?? ""}\n${built.stderr ?? ""}\n`)
    fail("compiler_failed")
  }
  const executable = realpathSync(path.join(
    resolveCodevalancheCargoOutputDirectory({workspaceRoot: workspace, target, profile: input.profile}),
    `codevalanche-process-supervisor${suffix}`,
  ))

  const commandMaterial = `${cargo}\n${cargoArgs.join("\n")}`
  const receipt = {
    schema: "codevalanche.process-supervisor.native-build@1",
    evidenceClass: process.platform === "win32" ? "CI_MSVC_CANDIDATE" : "CI_UNIX_CANDIDATE",
    machine: process.platform === "win32" ? windowsTarget().arch : process.arch,
    sourcePath: realpathSync(sourcePath),
    sourceSha256: sha256File(sourcePath),
    executablePath: executable,
    executableSha256: sha256File(executable),
    compilerPath: realpathSync(rustc),
    compilerSha256: sha256File(rustc),
    compilerVersion: String(version.stdout ?? "").trim(),
    sdkVersion: host,
    commandSha256: createHash("sha256").update(commandMaterial).digest("hex"),
  }
  process.stdout.write(JSON.stringify(receipt))
}

main()
