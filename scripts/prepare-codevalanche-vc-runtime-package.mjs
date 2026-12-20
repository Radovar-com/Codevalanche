#!/usr/bin/env node
// Stages the Visual C++ runtime DLLs that whisper-server and ONNX Runtime
// import (scripts/codevalanche-desktop-vc-runtime.mjs), copied from the build
// machine's Visual Studio redistributable folder (Microsoft's app-local
// deployment). One staged copy per payload folder, so every resource has one
// source. A missing DLL stops the build instead of shipping a payload that a
// clean Windows cannot start.

import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_VC_RUNTIME_PAYLOAD,
  CODEVALANCHE_VC_RUNTIME_STAGE,
  codevalancheVcRuntimeStageFolder,
} from "./codevalanche-desktop-vc-runtime.mjs"

function fail(code, detail = "") {
  throw new Error(`codevalanche-vc-runtime-package: ${code}${detail ? ` (${detail})` : ""}`)
}

function newestVersion(directory) {
  const versions = readdirSync(directory).filter((name) => /^\d+(?:\.\d+)+$/u.test(name))
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  return versions[0] ?? null
}

/** The target folders holding the CRT and OpenMP DLLs of the newest installed MSVC redistributable. */
export function findCodevalancheVcRedistFolders(env = process.env, arch = "x64") {
  const roots = []
  if (env.VCToolsRedistDir) roots.push(path.resolve(env.VCToolsRedistDir))
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  const vswhere = path.join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe")
  if (existsSync(vswhere)) {
    const output = execFileSync(vswhere, ["-all", "-products", "*", "-property", "installationPath"], { encoding: "utf8", windowsHide: true })
    for (const installation of output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)) {
      const msvc = path.join(installation, "VC", "Redist", "MSVC")
      if (!existsSync(msvc)) continue
      const version = newestVersion(msvc)
      if (version) roots.push(path.join(msvc, version))
    }
  }
  for (const root of roots) {
    const directory = path.join(root, arch)
    if (!existsSync(directory)) continue
    const crt = readdirSync(directory).find((name) => /^Microsoft\.VC\d+\.CRT$/u.test(name))
    const openmp = readdirSync(directory).find((name) => /^Microsoft\.VC\d+\.OpenMP$/u.test(name))
    if (crt && arch === "arm64") return [path.join(directory, crt)]
    if (crt && openmp) return [path.join(directory, crt), path.join(directory, openmp)]
  }
  return null
}

export function prepareCodevalancheVcRuntimePackage({ repositoryRoot, env = process.env } = {}) {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) fail("unsupported_platform")
  const folders = findCodevalancheVcRedistFolders(env)
  if (!folders) fail("redist_missing", "install the Visual Studio Build Tools C++ workload")
  const outputRoot = path.join(repositoryRoot, ...CODEVALANCHE_VC_RUNTIME_STAGE.split("/"))
  rmSync(outputRoot, { recursive: true, force: true })
  const staged = []
  for (const [destination, names] of Object.entries(CODEVALANCHE_VC_RUNTIME_PAYLOAD)) {
    const nativeFolders = destination.includes("/onnxruntime/")
      ? findCodevalancheVcRedistFolders(env, windowsTarget(env).arch) : folders
    if (!nativeFolders) fail("redist_missing", destination)
    const folder = path.join(outputRoot, codevalancheVcRuntimeStageFolder(destination))
    mkdirSync(folder, { recursive: true })
    for (const name of names) {
      const source = nativeFolders.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate))
      if (!source) fail("redist_dll_missing", name)
      copyFileSync(source, path.join(folder, name))
      staged.push({ destination: `${destination}${name}`, bytes: statSync(source).size })
    }
  }
  return { status: "ADMIT", redist: folders, staged }
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
    const result = prepareCodevalancheVcRuntimePackage({ repositoryRoot })
    process.stdout.write(`${JSON.stringify({ schema: "codevalanche.vc-runtime.package-preparation@1", status: result.status, redist: result.redist, files: result.staged.length })}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-vc-runtime-package: failure"}\n`)
    process.exitCode = 1
  }
}
