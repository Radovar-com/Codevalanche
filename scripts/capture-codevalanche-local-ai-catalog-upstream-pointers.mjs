#!/usr/bin/env node
// Captures, verbatim, the Hugging Face Git-LFS pointer of every GGUF artifact
// the Codevalanche local-AI catalog offers for download, and regenerates
// lib/desktop/local-models/codevalancheDesktopLocalAiCatalogUpstreamPointers.ts from what the
// server actually served.
//
// Why a captured register instead of two hand-copied fields: a digest and a
// byte size only describe the SAME artifact revision if they were read out of
// the SAME pointer record. Copying them separately is how a catalog ends up
// with a current digest and a stale size — a pair that can never complete a
// download. This script never transcribes; it stores the pointer body as
// served, and the catalog's sha256 / sizeBytes are checked back against it.
//
// Run (from the worktree root):
//   node --experimental-strip-types --experimental-specifier-resolution=node \
//     scripts/capture-codevalanche-local-ai-catalog-upstream-pointers.mjs
//
// The script writes only when every entry resolved. A partial capture is
// refused, so the register can never describe a subset of the catalog.

import { writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG } from "../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
// The pointer URL is built by the SAME module the shipped download builds its
// artifact URL with, and encodes the file name identically. Spelling the URL
// again here is how a register ends up vouching for an object the user never
// fetches — the two differ only in the raw/resolve segment.
import { buildHuggingFaceLfsPointerUrlAtRevision } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TARGET = path.join(HERE, "..", "lib", "desktop", "codevalancheDesktopLocalAiCatalogUpstreamPointers.ts")

async function main() {
  const entries = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.filter((model) => Boolean(model.gguf))
  if (entries.length === 0) throw new Error("Catalog has no downloadable entries to capture.")

  const captured = []
  for (const model of entries) {
    const url = buildHuggingFaceLfsPointerUrlAtRevision(
      model.gguf.repo,
      model.gguf.file,
      model.gguf.sourceRevision?.commit,
    )
    const response = await fetch(url, { redirect: "follow" })
    if (!response.ok) throw new Error(`Pointer fetch failed for ${model.id}: HTTP ${response.status} ${url}`)
    const pointerText = await response.text()
    if (!/^oid sha256:[a-f0-9]{64}\r?$/m.test(pointerText) || !/^size \d+\r?$/m.test(pointerText)) {
      throw new Error(`Pointer for ${model.id} is not a Git-LFS pointer:\n${pointerText}`)
    }
    captured.push({ catalogId: model.id, repo: model.gguf.repo, file: model.gguf.file, pointerText })
    process.stdout.write(`captured ${model.id} <- ${url}\n`)
  }

  const capturedAt = new Date().toISOString()
  const records = captured
    .map((record) => `  {
    catalogId: ${JSON.stringify(record.catalogId)},
    repo: ${JSON.stringify(record.repo)},
    file: ${JSON.stringify(record.file)},
    pointerText: ${JSON.stringify(record.pointerText)},
  },`)
    .join("\n")

  const source = `// GENERATED FILE - do not hand-edit.
// Regenerate with:
//   node --experimental-strip-types --experimental-specifier-resolution=node \\
//     scripts/capture-codevalanche-local-ai-catalog-upstream-pointers.mjs
//
// Each pointerText is the verbatim body of
// https://huggingface.co/<repo>/raw/main/<file> as Hugging Face served it at
// the capture time below. A Git-LFS pointer names ONE artifact revision: its
// oid and its size are two fields of a single record, so a catalog entry whose
// sha256 and sizeBytes both come from one record here is internally
// consistent by construction, and one that mixes revisions cannot be.
//
// Captured at: ${capturedAt}

export type CodevalancheDesktopLocalAiUpstreamPointerRecord = {
  readonly catalogId: string
  readonly repo: string
  readonly file: string
  /** Verbatim Git-LFS pointer body, exactly as served. */
  readonly pointerText: string
}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS_CAPTURED_AT = ${JSON.stringify(capturedAt)}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS:
  readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = [
${records}
]

export type CodevalancheDesktopLocalAiUpstreamArtifact = {
  readonly sha256: string
  readonly sizeBytes: number
}

/**
 * Strict Git-LFS pointer parser. Returns null rather than a partial artifact:
 * a pointer that does not yield BOTH fields cannot vouch for a pair, and a
 * caller must treat that as a violation, not as an absent check.
 *
 * CRLF-tolerant on purpose: this ships on Windows, and a pointer body that
 * arrives with CRLF line endings must still parse rather than degrade into an
 * "unparsable" verdict that would look like an upstream problem.
 */
export function parseCodevalancheHuggingFaceLfsPointer(pointerText: string): CodevalancheDesktopLocalAiUpstreamArtifact | null {
  if (typeof pointerText !== "string") return null
  const oid = pointerText.match(/^oid sha256:([a-f0-9]{64})\\r?$/m)
  const size = pointerText.match(/^size (\\d+)\\r?$/m)
  if (!oid || !size) return null
  const sizeBytes = Number(size[1])
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return null
  return { sha256: oid[1]!, sizeBytes }
}

export function findCodevalancheDesktopLocalAiUpstreamPointer(
  repo: string,
  file: string,
  register: readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS,
): CodevalancheDesktopLocalAiUpstreamPointerRecord | null {
  return register.find((record) => record.repo === repo && record.file === file) ?? null
}
`

  await writeFile(TARGET, source, "utf8")
  process.stdout.write(`\nwrote ${TARGET} (${captured.length} records)\n`)
}

await main()
