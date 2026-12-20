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
 * (`tests/codevalanche-engine-control-catalog-projection.test.mts`) regenerates and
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
import { buildCodevalancheManagedLlamaServerEngineLoadPlan } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"
import {
  CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV,
  mintCodevalancheManagedLlamaServerLaunchCredential,
} from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts"
import { resolveCodevalancheManagedLocalEngineLoadContextSize } from "../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoader.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const OUTPUT_PATH = path.join(
  repoRoot,
  "desktop", "native", "rust", "engine-host", "codevalanche-engine-control", "src",
  "codevalanche-local-ai-catalog.generated.json",
)
const PLAN_TEMPLATE_PATH = path.join(
  repoRoot,
  "desktop", "native", "rust", "engine-host", "codevalanche-engine-control", "src",
  "engine-load-plan-template.generated.json",
)

/**
 * The EngineLoadPlan template the Rust control plane fills at spawn time —
 * generated from the SAME TypeScript builders the product's own launcher uses,
 * so the plan the host reads can never be a second spelling of the contract.
 *
 * Two runtime slots, marked structurally rather than by field-name knowledge:
 *   - `contextSize` is emitted as 0 and replaced per model (the per-model
 *     context comes from the catalog through the same loader resolver);
 *   - the credential's SECRET leaves are discovered by minting two credentials
 *     and diffing them — any leaf that differs between two mints is by
 *     definition the per-launch secret — and emitted as "__CODEVALANCHE_SECRET__"
 *     for the Rust side to fill with its own CSPRNG value.
 */
export function buildCodevalancheEngineControlPlanTemplate(): string {
  const base = buildCodevalancheManagedLlamaServerEngineLoadPlan(0)
  const first = mintCodevalancheManagedLlamaServerLaunchCredential(base).plan as Record<string, unknown>
  const second = mintCodevalancheManagedLlamaServerLaunchCredential(base).plan as Record<string, unknown>
  const templated = markSecretLeaves(first, second)
  return `${JSON.stringify({
    format: "codevalanche-engine-control-plan-template/v1",
    envNames: {
      llamaServerExecutable: CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV,
    },
    perModelContextSizes: CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG
      .filter((model) => model.gguf && model.downloadable && !model.cloudOnly)
      .map((model) => ({
        tag: model.tag,
        contextSize: resolveCodevalancheManagedLocalEngineLoadContextSize(model.tag, null),
      }))
      .sort((left, right) => left.tag.localeCompare(right.tag)),
    plan: templated,
  }, null, 2)}\n`
}

function markSecretLeaves(first: unknown, second: unknown): unknown {
  if (typeof first === "string") {
    return first === second ? first : "__CODEVALANCHE_SECRET__"
  }
  if (Array.isArray(first) && Array.isArray(second)) {
    return first.map((item, index) => markSecretLeaves(item, second[index]))
  }
  if (first && second && typeof first === "object" && typeof second === "object") {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(first as Record<string, unknown>)) {
      result[key] = markSecretLeaves(
        (first as Record<string, unknown>)[key],
        (second as Record<string, unknown>)[key],
      )
    }
    return result
  }
  return first
}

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
    { path: PLAN_TEMPLATE_PATH, content: buildCodevalancheEngineControlPlanTemplate(), label: "plan template" },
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
