#!/usr/bin/env node
// Stages the natural voice that ships inside the installer.
//
// Owner, 11 Nov 2026: "I want this voice to come in the package, so that it is
// natural for the user and as premium as it gets". Until then the voice was a
// 401 MB download the app offered on the first voice conversation, and whoever
// skipped it heard the Windows voice. The app now has no other voice, so the
// installer carries this one: the same Supertonic 3 model with its numbers on
// 16 bits (203 MB) and, with it, the speaker model voice mode tells the
// person's voice from other voices with (15 MB), both made by
// scripts/voice/make-natural-voice-bundle.py.
//
// The files are too large for the repository. They are read from a folder on
// the build machine (CODEVALANCHE_NATURAL_VOICE_BUNDLE_SOURCE, or
// .creator/natural-voice-source/<bundle id>/), checked one by one against the
// sizes and SHA-256 the app itself pins (voice/catalog.json, "bundle"), copied
// to .creator/natural-voice-package/<bundle id>/ and given the receipt the
// voice host reads. A missing or altered file stops the build: an installer
// without its voice would be an app that cannot speak.

import { createHash } from "node:crypto"
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

/** The catalog the native voice host compiles in: the one list of what the bundle holds. */
export const CODEVALANCHE_NATURAL_VOICE_CATALOG = "desktop/native/rust/codevalanche-conversations/src/voice/catalog.json"
/** Where the staged bundle is written, and what the payload map copies into `resources/voice/natural/`. */
export const CODEVALANCHE_NATURAL_VOICE_PACKAGE_STAGE = ".creator/natural-voice-package"
/** Where the bundle's files are looked for when no folder is named. */
export const CODEVALANCHE_NATURAL_VOICE_SOURCE_STAGE = ".creator/natural-voice-source"

function fail(code, detail = "") {
  throw new Error(`codevalanche-natural-voice-package: ${code}${detail ? ` (${detail})` : ""}`)
}

async function sha256(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

/** The bundle as the catalog describes it: its id, the model's revision, and every file with its size and digest. */
export function readCodevalancheNaturalVoiceBundle(catalog) {
  const bundle = catalog?.bundle
  const files = Array.isArray(bundle?.assets) ? bundle.assets : []
  if (typeof catalog?.revision !== "string" || typeof bundle?.id !== "string" || files.length === 0) fail("catalog_invalid")
  if (!/^[a-z0-9][a-z0-9.-]*$/u.test(bundle.id)) fail("catalog_invalid", "bundle id")
  for (const file of files) {
    const relative = file?.relativePath
    const safe = typeof relative === "string" && relative.split("/").every((part) => /^[A-Za-z0-9._-]+$/u.test(part) && part !== "." && part !== "..")
    if (!safe || !/^[0-9a-f]{64}$/u.test(file.sha256 ?? "") || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) fail("catalog_invalid", String(relative))
  }
  return { id: bundle.id, revision: catalog.revision, files: files.map(({ relativePath, sha256: digest, bytes }) => ({ relativePath, sha256: digest, bytes })) }
}

/**
 * Copies the bundle from `sourceDir` to `outputRoot/<bundle id>/` after checking every file, and writes the receipt.
 * The receipt is exactly what the voice host builds from its own catalog (natural.rs, `receipt`): the bundle is
 * "ready" to the app only when the two are the same.
 */
export async function stageCodevalancheNaturalVoicePackage({ bundle, sourceDir, outputRoot }) {
  if (!existsSync(sourceDir)) {
    fail("source_missing", `${sourceDir}: make it with scripts/voice/make-natural-voice-bundle.py, or name its folder in CODEVALANCHE_NATURAL_VOICE_BUNDLE_SOURCE`)
  }
  for (const file of bundle.files) {
    const source = path.join(sourceDir, ...file.relativePath.split("/"))
    if (!existsSync(source) || !statSync(source).isFile()) fail("file_missing", file.relativePath)
    if (statSync(source).size !== file.bytes) fail("file_size_mismatch", file.relativePath)
    if (await sha256(source) !== file.sha256) fail("file_digest_mismatch", file.relativePath)
  }
  rmSync(outputRoot, { recursive: true, force: true })
  const folder = path.join(outputRoot, bundle.id)
  for (const file of bundle.files) {
    const destination = path.join(folder, ...file.relativePath.split("/"))
    mkdirSync(path.dirname(destination), { recursive: true })
    copyFileSync(path.join(sourceDir, ...file.relativePath.split("/")), destination)
  }
  // Key order as the host writes it: revision, files; relativePath, sha256, bytes.
  const receipt = { revision: bundle.revision, files: bundle.files.map((file) => ({ relativePath: file.relativePath, sha256: file.sha256, bytes: file.bytes })) }
  writeFileSync(path.join(folder, "receipt.json"), JSON.stringify(receipt))
  return { status: "ADMIT", bundle: bundle.id, folder, files: bundle.files.length, bytes: bundle.files.reduce((total, file) => total + file.bytes, 0) }
}

export async function prepareCodevalancheNaturalVoicePackage({ repositoryRoot, env = process.env } = {}) {
  const catalog = JSON.parse(readFileSync(path.join(repositoryRoot, ...CODEVALANCHE_NATURAL_VOICE_CATALOG.split("/")), "utf8"))
  const bundle = readCodevalancheNaturalVoiceBundle(catalog)
  const named = env.CODEVALANCHE_NATURAL_VOICE_BUNDLE_SOURCE
  const sourceDir = named ? path.resolve(named) : path.join(repositoryRoot, ...CODEVALANCHE_NATURAL_VOICE_SOURCE_STAGE.split("/"), bundle.id)
  const outputRoot = path.join(repositoryRoot, ...CODEVALANCHE_NATURAL_VOICE_PACKAGE_STAGE.split("/"))
  return stageCodevalancheNaturalVoicePackage({ bundle, sourceDir, outputRoot })
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
    const result = await prepareCodevalancheNaturalVoicePackage({ repositoryRoot })
    process.stdout.write(`${JSON.stringify({ schema: "codevalanche.natural-voice.package-preparation@1", status: result.status, bundle: result.bundle, files: result.files, bytes: result.bytes })}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-natural-voice-package: failure"}\n`)
    process.exitCode = 1
  }
}
