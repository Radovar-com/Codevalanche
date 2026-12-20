#!/usr/bin/env node
// Reads the Git-LFS POINTER of every speech model the Codevalanche voice catalog
// offers, and prints the sha256 and byte size a human then pastes into
// lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts.
//
// Run (from the worktree root):
//   node --experimental-strip-types --experimental-specifier-resolution=node \
//     scripts/capture-codevalanche-voice-model-digests.mjs
//
// ---------------------------------------------------------------------------
// IT NEVER DOWNLOADS THE MODEL. The URL fetched is
// https://huggingface.co/<repo>/raw/main/<file>, which for an LFS-tracked
// artifact serves a ~130-byte text record naming the artifact's oid and size —
// NOT the artifact. The multi-gigabyte object lives behind `resolve/main`, and
// nothing here asks for it. A response larger than a pointer plausibly could be
// is refused rather than read, because that is what "this repo is not
// LFS-tracked and you just started downloading a gigabyte" looks like.
//
// WHY BOTH FIELDS COME FROM ONE RECORD. A digest and a byte size describe the
// SAME artifact revision only if they were read out of the same pointer.
// Copying them from different places is how a catalog ends up with a current
// digest and a stale size — a pair that can never complete a download, because
// the transfer refuses the moment the byte count disagrees with either.
//
// WHY THIS PRINTS INSTEAD OF WRITING. The catalog is a file a human reviews.
// A script that edited it in place would make "the digest changed" a silent
// diff in a build, and the whole reason the install path fails closed on an
// uncaptured digest is that a person is supposed to have looked.
//
// EXIT CODES:
//   0  every entry resolved and the catalog already agrees with upstream.
//   1  an entry could not be fetched or parsed. Nothing is safe to paste.
//   2  every entry resolved, but the catalog disagrees with upstream. This is
//      the normal state before the first capture; the printed block is what to
//      paste.
// ---------------------------------------------------------------------------

import process from "node:process"

import {
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
} from "../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
// The pointer URL is built by the SAME module the shipped download builds its
// artifact URL with, and encodes the file name identically. Spelling the URL
// again here is how a capture ends up vouching for an object the user never
// fetches — the two differ only in the raw/resolve segment.
import { buildHuggingFaceLfsPointerUrl } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts"

/** A Git-LFS pointer is ~130 bytes. 64 KiB is generous and still not a model. */
const MAX_POINTER_BYTES = 64 * 1024

/**
 * Strict: returns null rather than a partial artifact. A pointer that does not
 * yield BOTH fields cannot vouch for a pair, and a caller must treat that as a
 * violation rather than as an absent check. CRLF-tolerant because this runs on
 * Windows.
 */
function parseLfsPointer(pointerText) {
  const oid = pointerText.match(/^oid sha256:([a-f0-9]{64})\r?$/m)
  const size = pointerText.match(/^size (\d+)\r?$/m)
  if (!oid || !size) return null
  const sizeBytes = Number(size[1])
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return null
  return { sha256: oid[1], sizeBytes }
}

async function readPointer(url) {
  const response = await fetch(url, { redirect: "follow" })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`HTTP ${response.status} for ${url}`)
  }
  const declaredLength = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declaredLength) && declaredLength > MAX_POINTER_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(
      `${url} answered ${declaredLength} bytes. That is the artifact, not a Git-LFS pointer — `
        + "this repository may not track the file with LFS. Refusing to read it.",
    )
  }
  const text = await response.text()
  if (text.length > MAX_POINTER_BYTES) {
    throw new Error(`${url} served ${text.length} bytes, which is not a Git-LFS pointer.`)
  }
  const parsed = parseLfsPointer(text)
  if (!parsed) {
    throw new Error(`${url} did not serve a Git-LFS pointer. Body was:\n${text.slice(0, 400)}`)
  }
  return parsed
}

function formatBytes(bytes) {
  const mib = bytes / (1024 * 1024)
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GB` : `${mib.toFixed(0)} MB`
}

async function main() {
  if (process.argv.slice(2).length > 0) {
    throw new Error("This script takes no arguments.")
  }
  if (CODEVALANCHE_VOICE_MODEL_VARIANTS.length === 0) {
    throw new Error("The voice catalog names no models to capture.")
  }

  const captured = []
  const failures = []
  for (const variant of CODEVALANCHE_VOICE_MODEL_VARIANTS) {
    const url = buildHuggingFaceLfsPointerUrl(variant.repo, variant.file)
    try {
      const pointer = await readPointer(url)
      captured.push({ variant, pointer, url })
      process.stdout.write(`captured ${variant.id} <- ${url}\n`)
    } catch (error) {
      failures.push({ variant, url, error })
      process.stderr.write(`FAILED   ${variant.id} <- ${url}\n  ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  if (failures.length > 0) {
    process.stderr.write(
      `\n${failures.length} of ${CODEVALANCHE_VOICE_MODEL_VARIANTS.length} entries could not be captured. `
        + "Nothing above is safe to paste for those entries; the ones that succeeded still are.\n",
    )
  }

  const disagreements = []
  process.stdout.write("\n--- captured upstream record ---\n")
  for (const record of captured) {
    const { variant, pointer } = record
    const sizeAgrees = pointer.sizeBytes === variant.sizeBytes
    const digestAgrees = variant.sha256 === pointer.sha256 && variant.digestStatus === "captured"
    if (!sizeAgrees || !digestAgrees) disagreements.push(record)
    process.stdout.write(
      `\n${variant.id}\n`
        + `  repo        ${variant.repo}\n`
        + `  file        ${variant.file}\n`
        + `  sha256      ${pointer.sha256}\n`
        + `  sizeBytes   ${pointer.sizeBytes}  (${formatBytes(pointer.sizeBytes)})\n`
        + `  catalog     sizeBytes=${variant.sizeBytes} sha256=${String(variant.sha256)} digestStatus=${variant.digestStatus}\n`
        + `  size        ${sizeAgrees ? "agrees with the catalog" : "DISAGREES with the catalog — the catalog's approximateSizeLabel is probably wrong too"}\n`
        + `  digest      ${digestAgrees ? "agrees with the catalog" : "NOT YET IN THE CATALOG — the entry refuses to install until it is"}\n`,
    )
  }

  if (disagreements.length > 0) {
    process.stdout.write(
      "\n--- paste into lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts ---\n"
        + "Replace the three fields on each entry below. Read the values off THIS run, not off\n"
        + "an older one: a digest and a size from different captures describe different revisions.\n",
    )
    for (const { variant, pointer } of disagreements) {
      process.stdout.write(
        `\n  // ${variant.id}\n`
          + `    sizeBytes: ${String(pointer.sizeBytes).replace(/\B(?=(\d{3})+(?!\d))/g, "_")},\n`
          + `    approximateSizeLabel: ${JSON.stringify(formatBytes(pointer.sizeBytes))},\n`
          + `    sha256: ${JSON.stringify(pointer.sha256)},\n`
          + `    digestStatus: "captured",\n`,
      )
    }
    process.stdout.write("\n")
  }

  if (failures.length > 0) return 1
  if (disagreements.length > 0) return 2
  process.stdout.write("\nEvery entry already agrees with upstream. Nothing to paste.\n")
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
