#!/usr/bin/env node
// Pinned acquisition of Codevalanche's local dictation runtime: whisper.cpp
// v1.9.2 for Windows x64, BUILT FROM SOURCE with the Vulkan GPU backend beside
// the same CPU variants the official CPU release ships (owner, 12 Oct 2026:
// local dictation runs on the GPU when the machine has one, AMD, NVIDIA or
// Intel). Speech MODEL weights remain optional user downloads; this runtime is
// shipped with the app so an installed model can run.
//
// THE BUILD, from tag v1.9.2 (commit 306c88f4d1286aec1bf96e544632897886af5501),
// MSVC 19.44 x64 + Ninja + Vulkan SDK 1.4.363.0, nothing fetched by CMake:
//
//   cmake -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON
//     -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON
//     -DGGML_VULKAN=ON -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF
//     -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON
//     -DFETCHCONTENT_FULLY_DISCONNECTED=ON
//
// This build passes /experimental:deterministic /Brepro and /pathmap for both
// spellings of the source root, mapped to src. The flat ZIP uses uncompressed
// entries sorted by name with timestamps fixed at 1980-01-01.
// Package the files below, flat, with build/bin/ggml-vulkan.dll renamed to
// CODEVALANCHE_WHISPER_SERVER_GPU_BACKEND_FILE. ggml loads every ggml-*.dll
// beside the executable, and a loaded Vulkan backend touches the GPU driver
// even under --no-gpu; under its own name the backend loads only when the
// engine path names it (lib/codevalanche/voice/codevalancheVoiceEnginePath.ts),
// so the CPU path never contacts a driver. The receipt beside the zip records
// the toolchain and every hash.
//
// THERE IS NO DOWNLOAD: a self-built set has no release URL (`url` below is
// the source it was built from, for provenance). The zip is a local input,
// verified by its own sha256 and every file's; when it is absent the build
// refuses by name.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

export const CODEVALANCHE_WHISPER_SERVER_VENDOR_DIR_ENV = "CODEVALANCHE_WHISPER_SERVER_VENDOR_DIR"
export const CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP_ENV = "CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP"

/** ggml's Vulkan backend under a name ggml's own scan never loads; equal to the voice engine path's. */
export const CODEVALANCHE_WHISPER_SERVER_GPU_BACKEND_FILE = "whisper-gpu-vulkan.dll"
/** Where the build left the zip, relative to the repository root (beside it, under _build). */
export const CODEVALANCHE_WHISPER_SERVER_BUILD_DIR = Object.freeze(["..", "_build", "whisper-gpu-20261012"])

export const CODEVALANCHE_WHISPER_SERVER_VENDOR = Object.freeze({
  release: "v1.9.2",
  commit: "306c88f4d1286aec1bf96e544632897886af5501",
  zipFile: "whisper-v1.9.2-win-x64-vulkan-selfbuilt.zip",
  zipSha256: "ff714dea4e268f2137fddede88959db403845cbeca7e355fb2bf8b940d269061",
  url: "https://github.com/ggml-org/whisper.cpp/tree/306c88f4d1286aec1bf96e544632897886af5501",
  exeFile: "whisper-server.exe",
  sourceDirectoryName: "whisper-v1.9.2-win-x64-vulkan-selfbuilt",
  licenceSha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
  files: Object.freeze({
    "ggml-base.dll": "931c4e085db62ff6d6c19b5df92847eaee4d84870d4158f88f74b8092c6ff186",
    "ggml-cpu-alderlake.dll": "9dfe72e9083010b22e23dc7e9937d7503707e4e1c2bfa542682a74b3b01b324d",
    "ggml-cpu-cannonlake.dll": "26bc2ee9aced0904574d1de4833d42e2921cefaed466a1587db7387961956f55",
    "ggml-cpu-cascadelake.dll": "c6e67c7ad6befc80990532817d11f356b109233e7d34d371bff9b50213daafae",
    "ggml-cpu-haswell.dll": "550736b0f09b04ded8a8044434d24a9eea335e1daf2abbc8fb4ec0434e52fea8",
    "ggml-cpu-icelake.dll": "615f9b514b054731b5d126ae69e8b6f9aae1e66bb50dcf5b8e9553eaefc052bc",
    "ggml-cpu-sandybridge.dll": "d79effcb248fa662197053b8490ae7961c1bd56e0cc7c141b3060ecb1e783cff",
    "ggml-cpu-skylakex.dll": "8931974bbcf30ae813ec80476a264a98009e2f4afbb4cceac97bcd0ad64f13af",
    "ggml-cpu-sse42.dll": "687a85c653ad49fcb26bf8490b83f3a16403e6f292fb65a748a3221b3fd5eef6",
    "ggml-cpu-x64.dll": "594ec53f76ef28a53a086b1709e073d8c37639bdb58367ed095fc7f8d80164a0",
    "ggml.dll": "cd95bbbe5c18074a52e80fc2c11fcc0f50bc8264290451e0bb7f05426c82ad3d",
    [CODEVALANCHE_WHISPER_SERVER_GPU_BACKEND_FILE]: "e724a2e3539381994b661d3d1e2fb60424e835d7d2c5a44b8ed5c853fdc565ae",
    "whisper-server.exe": "383c56f02bd99501afb25b6593c15bccb3ef5872b1d1005204741d1394049a46",
    "whisper.dll": "3da0e8eeb0ef71c65e636a4e3ae2dd3e76e209b08d038d08a8e8186599fd8165",
  }),
})

export const CODEVALANCHE_WHISPER_SERVER_LICENCE_TEXT = [
  "MIT License",
  "",
  "Copyright (c) 2023-2026 The ggml authors",
  "",
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
  "",
].join("\n")

function fail(code, detail) {
  throw new Error(`codevalanche-whisper-server-vendor: ${code}${detail ? ` (${detail})` : ""}`)
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function assertCodevalancheWhisperServerLicenceTextIntact() {
  if (sha256(Buffer.from(CODEVALANCHE_WHISPER_SERVER_LICENCE_TEXT, "utf8"))
      !== CODEVALANCHE_WHISPER_SERVER_VENDOR.licenceSha256) {
    fail("licence_text_hash_mismatch")
  }
}

export function verifyCodevalancheWhisperServerVendorSourceDirectory(directory) {
  const resolved = path.resolve(String(directory ?? ""))
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    fail("source_directory_missing", resolved)
  }
  for (const [name, expected] of Object.entries(CODEVALANCHE_WHISPER_SERVER_VENDOR.files)) {
    const filePath = path.join(resolved, name)
    if (!existsSync(filePath)) fail("source_file_missing", filePath)
    if (sha256(readFileSync(filePath)) !== expected) fail("source_file_hash_mismatch", filePath)
  }
  return resolved
}

function cacheRoot(repositoryRoot) {
  return path.join(repositoryRoot, ".creator", "vendor")
}

function verifyZip(zipPath) {
  if (sha256(readFileSync(zipPath)) !== CODEVALANCHE_WHISPER_SERVER_VENDOR.zipSha256) {
    fail("zip_hash_mismatch", zipPath)
  }
}

// On Windows the system bsdtar, never PATH tar: under Git Bash GNU tar reads "C:\..." as a remote host.
// Same rule as scripts/fetch-llama-server-binary.mjs and lib/ai/runtimePackActivation.ts.
function whisperArchiveTool(env = process.env) {
  if (process.platform !== "win32") return "tar"
  return path.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "tar.exe")
}

function extractVerifiedZip(zipPath, repositoryRoot) {
  const root = cacheRoot(repositoryRoot)
  mkdirSync(root, { recursive: true })
  const extraction = mkdtempSync(path.join(root, "whisper-extract-"))
  try {
    const result = spawnSync(whisperArchiveTool(), ["-xf", zipPath, "-C", extraction], {
      encoding: "utf8",
      windowsHide: true,
    })
    if (result.status !== 0) fail("zip_extract_failed", zipPath)
    let payloadRoot = extraction
    if (!existsSync(path.join(payloadRoot, CODEVALANCHE_WHISPER_SERVER_VENDOR.exeFile))) {
      const candidates = readdirSync(extraction)
        .map((entry) => path.join(extraction, entry))
        .filter((entry) => existsSync(path.join(entry, CODEVALANCHE_WHISPER_SERVER_VENDOR.exeFile)))
      if (candidates.length !== 1) fail("zip_layout_unexpected", zipPath)
      payloadRoot = candidates[0]
    }
    verifyCodevalancheWhisperServerVendorSourceDirectory(payloadRoot)
    const cached = path.join(root, CODEVALANCHE_WHISPER_SERVER_VENDOR.sourceDirectoryName)
    rmSync(cached, { recursive: true, force: true })
    renameSync(payloadRoot, cached)
    return verifyCodevalancheWhisperServerVendorSourceDirectory(cached)
  } finally {
    rmSync(extraction, { recursive: true, force: true })
  }
}

/**
 * Where the zip may be, in order: a declared path (only that one), else the
 * repository's vendor cache, then the build directory beside the repository.
 */
export function listCodevalancheWhisperServerVendorZipCandidates(repositoryRoot, env = process.env) {
  const explicitZip = String(env[CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP_ENV] ?? "").trim()
  if (explicitZip) return [path.resolve(explicitZip)]
  return [
    path.join(cacheRoot(repositoryRoot), CODEVALANCHE_WHISPER_SERVER_VENDOR.zipFile),
    path.join(repositoryRoot, ...CODEVALANCHE_WHISPER_SERVER_BUILD_DIR, CODEVALANCHE_WHISPER_SERVER_VENDOR.zipFile),
  ]
}

export function acquireCodevalancheWhisperServerVendorSource(input = {}) {
  assertCodevalancheWhisperServerLicenceTextIntact()
  const repositoryRoot = path.resolve(String(input.repositoryRoot ?? ""))
  if (!path.isAbsolute(repositoryRoot) || !existsSync(repositoryRoot)) {
    fail("repository_root_invalid", repositoryRoot)
  }
  const env = input.env ?? process.env
  const explicitDirectory = String(env[CODEVALANCHE_WHISPER_SERVER_VENDOR_DIR_ENV] ?? "").trim()
  if (explicitDirectory) {
    return {
      sourceDir: verifyCodevalancheWhisperServerVendorSourceDirectory(explicitDirectory),
      origin: "local-dir",
    }
  }
  const cachedDirectory = path.join(
    cacheRoot(repositoryRoot),
    CODEVALANCHE_WHISPER_SERVER_VENDOR.sourceDirectoryName,
  )
  if (existsSync(cachedDirectory)) {
    return {
      sourceDir: verifyCodevalancheWhisperServerVendorSourceDirectory(cachedDirectory),
      origin: "local-dir",
    }
  }

  const candidates = listCodevalancheWhisperServerVendorZipCandidates(repositoryRoot, env)
  const zipPath = candidates.find((candidate) => existsSync(candidate))
  if (!zipPath) {
    // M-CODEX-01::CVX-028: a fresh builder must learn exactly which bytes are
    // missing and that no authorized acquisition source exists yet; it never
    // falls back to a download or to another personal path.
    fail("source_zip_missing", [
      "no authorized acquisition source is configured for this input (no registry, no download)",
      `required: ${CODEVALANCHE_WHISPER_SERVER_VENDOR.zipFile} sha256 ${CODEVALANCHE_WHISPER_SERVER_VENDOR.zipSha256}`,
      `build it (see this script's header) and put it at ${candidates.join(" or ")}`,
      `or declare ${CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP_ENV} (zip) / ${CODEVALANCHE_WHISPER_SERVER_VENDOR_DIR_ENV} (verified directory)`,
    ].join("; "))
  }
  verifyZip(zipPath)
  return { sourceDir: extractVerifiedZip(zipPath, repositoryRoot), origin: "local-zip" }
}

function runCli() {
  if (process.argv.slice(2).length > 0) fail("argument_invalid")
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
  const acquired = acquireCodevalancheWhisperServerVendorSource({ repositoryRoot })
  process.stdout.write(`${JSON.stringify({
    schema: "codevalanche.whisper-server.vendor-acquisition@1",
    status: "ADMIT",
    origin: acquired.origin,
    sourceDir: acquired.sourceDir,
    fileCount: Object.keys(CODEVALANCHE_WHISPER_SERVER_VENDOR.files).length,
  })}\n`)
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-whisper-server-vendor: failure"}\n`)
    process.exitCode = 1
  }
}
