#!/usr/bin/env node

import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_WHISPER_SERVER_LICENCE_TEXT,
  CODEVALANCHE_WHISPER_SERVER_VENDOR,
  acquireCodevalancheWhisperServerVendorSource,
} from "./fetch-whisper-server-binary.mjs"
import { stageCodevalancheDesktopNativeFilesPackage } from "./prepare-codevalanche-engine-host-package.mjs"

export const CODEVALANCHE_WHISPER_SERVER_PACKAGE = Object.freeze({
  schema: "codevalanche.whisper-server.package@1",
  exeFile: "whisper-server.exe",
  manifestFile: "creator-whisper-server-package.json",
  outputDirectoryName: "whisper-server-package",
  licenceFile: "LICENSE-whisper.cpp.txt",
  licence: "MIT (whisper.cpp v1.9.2 Windows x64, built from source with the Vulkan and CPU backends; github.com/ggml-org/whisper.cpp).",
})

function fail(code) {
  throw new Error(`codevalanche-whisper-server-package: ${code}`)
}

export function prepareCodevalancheDesktopWhisperServerPackage(input = {}) {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) fail("unsupported_platform")
  const repositoryRoot = path.resolve(String(input.repositoryRoot ?? ""))
  const outputRoot = path.resolve(String(input.outputRoot ?? ""))
  const expectedRoot = path.join(
    repositoryRoot,
    ".creator",
    CODEVALANCHE_WHISPER_SERVER_PACKAGE.outputDirectoryName,
  )
  if (outputRoot !== expectedRoot) fail("output_root_invalid")
  if (!/^[a-f0-9]{40}$/iu.test(String(input.gitSha ?? ""))) fail("git_sha_invalid")

  const acquired = acquireCodevalancheWhisperServerVendorSource({
    repositoryRoot,
    env: input.env ?? process.env,
  })
  const staged = stageCodevalancheDesktopNativeFilesPackage({
    outputRoot,
    sourceDir: acquired.sourceDir,
    files: Object.keys(CODEVALANCHE_WHISPER_SERVER_VENDOR.files),
    exeFile: CODEVALANCHE_WHISPER_SERVER_PACKAGE.exeFile,
    manifestFile: CODEVALANCHE_WHISPER_SERVER_PACKAGE.manifestFile,
    schema: CODEVALANCHE_WHISPER_SERVER_PACKAGE.schema,
    gitSha: input.gitSha,
    licence: CODEVALANCHE_WHISPER_SERVER_PACKAGE.licence,
    licenceFile: CODEVALANCHE_WHISPER_SERVER_PACKAGE.licenceFile,
    licenceText: CODEVALANCHE_WHISPER_SERVER_LICENCE_TEXT,
    source: {
      origin: acquired.origin,
      release: CODEVALANCHE_WHISPER_SERVER_VENDOR.release,
      url: CODEVALANCHE_WHISPER_SERVER_VENDOR.url,
      zipFile: CODEVALANCHE_WHISPER_SERVER_VENDOR.zipFile,
      zipSha256: CODEVALANCHE_WHISPER_SERVER_VENDOR.zipSha256,
    },
  })
  for (const [name, expected] of Object.entries(CODEVALANCHE_WHISPER_SERVER_VENDOR.files)) {
    if (staged.files[name] !== expected) fail("staged_file_hash_drift")
  }
  return Object.freeze({ status: "ADMIT", ...staged })
}

function runCli() {
  if (process.argv.slice(2).length > 0) fail("argument_invalid")
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
  const gitSha = String(process.env.CODEVALANCHE_DESKTOP_COMMIT ?? "").trim()
  if (!gitSha) fail("git_sha_unavailable")
  const result = prepareCodevalancheDesktopWhisperServerPackage({
    repositoryRoot,
    outputRoot: path.join(repositoryRoot, ".creator", CODEVALANCHE_WHISPER_SERVER_PACKAGE.outputDirectoryName),
    gitSha,
  })
  process.stdout.write(`${JSON.stringify({
    schema: "codevalanche.whisper-server.package-preparation@1",
    status: result.status,
    exeSha256: result.exeSha256,
    fileCount: result.fileCount,
    manifestSha256: result.manifestSha256,
  })}\n`)
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-whisper-server-package: failure"}\n`)
    process.exitCode = 1
  }
}
