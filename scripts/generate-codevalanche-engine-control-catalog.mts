/**
 * Catalog projection codegen for codevalanche-engine-control (WO-RUST-LOCAL-ENGINE-R1,
 * slice R1-C2).
 *
 * ONE source of truth: `lib/desktop/codevalancheDesktopLocalAiCatalog.ts`. The Rust
 * control plane must know which artifacts exist, their identity fields, their
 * digests and their download URLs — and a hand-copied list is how two spellings
 * of one catalog drift apart while both suites stay green (the provider
 * registration law, generalized to the TS↔Rust boundary). So the projection is
 * GENERATED from the live catalog, through the SAME URL builder and the SAME
 * architecture gate the TypeScript store uses, and committed; the freshness pin
 * (`tests/local-models/codevalanche-engine-control-catalog-projection.test.mts`) regenerates and
 * fails on any drift.
 *
 * Run:    node --experimental-strip-types --experimental-specifier-resolution=node scripts/generate-codevalanche-engine-control-catalog.mts
 * Check:  … --check   (exits 1 on drift, writes nothing)
 */

import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG } from "../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
import { buildHuggingFaceResolveUrlAtRevision } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts"
import { isCodevalancheEngineArchitectureRunnable } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineArchitecture.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const OUTPUT_PATH = path.join(
  repoRoot,
  "desktop", "native", "rust", "engine-host", "codevalanche-engine-control", "src",
  "codevalanche-local-ai-catalog.generated.json",
)

export function buildCodevalancheEngineControlCatalogProjection(): string {
  const entries = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG
    .filter((model) => model.gguf && model.downloadable && !model.cloudOnly)
    .map((model) => ({
      id: model.id,
      tag: model.tag,
      modelId: model.modelId,
      label: model.label,
      repo: model.gguf!.repo,
      file: model.gguf!.file,
      quant: model.gguf!.quant,
      sizeBytes: model.gguf!.sizeBytes,
      // Absent digests project as "" — the transfer layer refuses them, which
      // is the downloader lane's no-digest-free-download law, not a fallback.
      sha256: model.gguf!.sha256 ?? "",
      downloadUrl: buildHuggingFaceResolveUrlAtRevision(model.gguf!.repo, model.gguf!.file, model.gguf!.sourceRevision?.commit),
      architectureRunnable: isCodevalancheEngineArchitectureRunnable(model.tag),
      // R16 / H-L10B-08: the chat template bound to these exact bytes — its
      // file name in the shipped template directory and the pin the engine
      // host re-checks. Provenance stays in the TypeScript catalog.
      chatTemplate: model.gguf!.chatTemplateOverride
        ? {
          ggufSha256: model.gguf!.chatTemplateOverride.ggufSha256,
          file: model.gguf!.chatTemplateOverride.file,
          sha256: model.gguf!.chatTemplateOverride.sha256,
        }
        : null,
      // The vision adapter, downloaded beside the weights as one more part.
      ...(model.gguf!.visionAdapter
        ? {
          visionAdapter: {
            file: model.gguf!.visionAdapter.file,
            sizeBytes: model.gguf!.visionAdapter.sizeBytes,
            sha256: model.gguf!.visionAdapter.sha256,
            downloadUrl: buildHuggingFaceResolveUrlAtRevision(model.gguf!.repo, model.gguf!.visionAdapter.file, model.gguf!.sourceRevision?.commit),
          },
        }
        : {}),
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
  if (entries.some((entry) => entry.downloadUrl.includes("/resolve/main/"))) {
    throw new Error("codevalanche_engine_control_catalog_mutable_revision")
  }
  return `${JSON.stringify({ format: "codevalanche-engine-control-catalog/v1", entries }, null, 2)}\n`
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const artifacts: readonly { path: string; content: string; label: string }[] = [
    { path: OUTPUT_PATH, content: buildCodevalancheEngineControlCatalogProjection(), label: "catalog projection" },
  ]
  if (process.argv.includes("--check")) {
    for (const artifact of artifacts) {
      let committed = ""
      try {
        committed = readFileSync(artifact.path, "utf8")
      } catch {
        // Missing file is drift by definition.
      }
      if (committed.replace(/\r\n/g, "\n") !== artifact.content) {
        console.error(
          `[engine-control-catalog] DRIFT in ${artifact.label}. Regenerate with: node `
            + "--experimental-strip-types --experimental-specifier-resolution=node "
            + "scripts/generate-codevalanche-engine-control-catalog.mts",
        )
        process.exit(1)
      }
    }
    console.log("[engine-control-catalog] projections are fresh")
  } else {
    for (const artifact of artifacts) {
      writeFileSync(artifact.path, artifact.content)
      console.log(`[engine-control-catalog] wrote ${artifact.path}`)
    }
  }
}
