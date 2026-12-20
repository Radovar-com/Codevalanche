import path from "node:path"
import {
  CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS,
  CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS,
} from "./codevalancheDesktopLocalAiRuntimeLimits.ts"

import {
  findCodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogModel,
} from "../codevalancheDesktopLocalAiCatalog.ts"
import { resolveCodevalancheLocalRuntimeModel } from "../codevalancheDesktopLocalRuntimeModelResolution.ts"
import {
  readCodevalancheManagedLocalEngineModelMetadata,
  resolveCodevalancheManagedLocalEngineModelDirectory,
} from "./codevalancheDesktopManagedLocalEngineModelStore.ts"

const CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_SIZE = 8192

/**
 * The CEILING a planner is given for this model: the largest window it may
 * consider, before any memory is measured.
 *
 * TWO CASES, and the old code answered the first one wrong.
 *
 *   1. NOBODY NAMED A WINDOW (`requestedContextSize === null`). The ceiling is
 *      what the weights declare, and how much of it this machine can hold is the
 *      planner's question. This used to substitute the 8,192 template default
 *      and then run it through `Math.min(32_768, Math.max(…))` — so the ceiling
 *      handed to the Rust autotune was at most 32,768, and exactly 8,192 for any
 *      model whose `agent` block the admission gate had stripped. A planner
 *      cannot exceed a ceiling: that line, not the hardware, was the "8,192 for
 *      every model" the Round 9 report recorded.
 *   2. SOMEBODY NAMED ONE. A request is CAPPED by the weights, never raised by
 *      them: asking llama-server for more than the model was trained for is a
 *      launch failure, and asking for less is a choice this function does not
 *      get to overrule.
 *
 * The declared window is read from `declaredContextWindowTokens` as well as
 * `agent`, because the `agent` block is stripped from a model with no passing
 * admission record while a context window is a fact about weights rather than a
 * permission.
 */
function resolveCodevalancheManagedLocalEngineContextSize(
  model: CodevalancheDesktopLocalAiCatalogModel,
  requestedContextSize: number | null,
): number {
  if (requestedContextSize !== null && (!Number.isSafeInteger(requestedContextSize)
    || requestedContextSize < CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS
    || requestedContextSize > CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS)) {
    throw new Error("Invalid local model context size.")
  }
  const declared = model.agent?.contextWindowTokens ?? model.declaredContextWindowTokens
  if (requestedContextSize === null) {
    return declared ?? CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_SIZE
  }
  return declared ? Math.min(requestedContextSize, declared) : requestedContextSize
}

export type CodevalancheManagedEngineLoaderDependencies = {
  readonly readMetadata?: typeof readCodevalancheManagedLocalEngineModelMetadata
  readonly resolveModelDirectory?: typeof resolveCodevalancheManagedLocalEngineModelDirectory
}

/**
 * Resolves the on-disk artifact a tag must load from, and refuses tags whose
 * artifact is not installed. This is the boundary where "Installed" (published
 * atomically, exact-size validated by the model store) becomes a precondition
 * for any runtime transition — nothing starts from a half-staged artifact.
 */
export async function resolveCodevalancheManagedLocalEngineInstalledArtifactPath(
  modelTag: string,
  deps: CodevalancheManagedEngineLoaderDependencies = {},
): Promise<string> {
  const model = findCodevalancheDesktopLocalAiCatalogModel(modelTag)
  if (!model?.gguf) {
    // F1: a tag the compiled catalog does not know may still be an INSTALLED
    // model — a registry record whose artifact was verified present at the
    // recorded size by the reader. The registry answer carries the artifact
    // path itself (blob or adopted legacy dir), so the catalog's
    // directory+file reconstruction below does not apply to it.
    const resolution = resolveCodevalancheLocalRuntimeModel(modelTag)
    if (resolution?.installation) return resolution.installation.artifactPath
    throw new Error("Unknown Codevalanche local model.")
  }
  const metadata = await (deps.readMetadata ?? readCodevalancheManagedLocalEngineModelMetadata)(model)
  if (!metadata) throw new Error("Model is not downloaded in Codevalanche model store.")
  const directory = (deps.resolveModelDirectory ?? resolveCodevalancheManagedLocalEngineModelDirectory)(model)
  return path.join(directory, model.gguf.file)
}

export function resolveCodevalancheManagedLocalEngineLoadContextSize(
  modelTag: string,
  requestedContextSize: number | null,
): number {
  // F1: registry installations resolve through the same projection the rest
  // of the runtime uses, so an import's context ceiling comes from its GGUF
  // header (or the discovered default) instead of from a thrown "Unknown".
  const resolution = resolveCodevalancheLocalRuntimeModel(modelTag)
  if (!resolution) throw new Error("Unknown Codevalanche local model.")
  // `null` travels THROUGH rather than being substituted with the template
  // default here: "nobody named a window" and "somebody asked for 8,192" are
  // different questions, and collapsing them into one number is what made the
  // ceiling 8,192 for every model.
  return resolveCodevalancheManagedLocalEngineContextSize(resolution.model, requestedContextSize)
}
