/**
 * The client-safe half of the local-engine context-window projection.
 *
 * The native host BUILDS the projection (it reads the installed-model registry
 * and the engine load plan). The picker mapping in the renderer only
 * needs the shape and a lookup over data it already received, so those live
 * here with no Node built-in on the import path: a client chunk that pulls
 * `node:fs` breaks `next build`, measured 2026-09-03 on the first unified build.
 */
import type { CodevalancheResolvedModelWindow } from "../agent/codevalancheModelWindowResolver.ts"

export const CODEVALANCHE_LOCAL_ENGINE_CONTEXT_WINDOW_FORMAT =
  "codevalanche.local_engine.context_window.v1"

export type CodevalancheLocalEngineContextWindow = {
  readonly format: typeof CODEVALANCHE_LOCAL_ENGINE_CONTEXT_WINDOW_FORMAT
  /** The qualified selection this describes, e.g. `creator-local:qwen3.8:27b`. */
  readonly selectedModelId: string
  /** The model's declared capability. Null when the catalog does not say. */
  readonly maxTokens: number | null
  /** The existing model-window resolver's provenance, independent of a local effective load source. */
  readonly modelWindowSource?: CodevalancheResolvedModelWindow["source"]
  /** Saved plan capacity, or applied capacity when the source is loaded_runtime. */
  readonly effectiveTokens: number | null
  /** Named so the UI can say WHERE the effective number came from. */
  readonly effectiveSource: "engine_load_plan" | "loaded_runtime" | null
  /**
   * WHY the effective window is not the maximum.
   *
   * The number alone was the whole answer until 2026-09-05, and "8K effective on
   * this PC" for a model whose weights hold 262K is true while telling a user
   * nothing about whether anything can be done about it.
   *
   *   model_ceiling               it IS everything the weights hold
   *   memory_budget               a larger window did not fit this machine
   *   uncapped_safety_bound       it fit the measured estimate, but not the
   *                               conservative bound the planner also requires
   *                               of a model with sliding-window attention
   *   header_silent_flat_reserve  the model's own header carried no cache
   *                               figures, so a deliberately generous reserve
   *                               chose the window
   *
   * Null when the measured table did not say: an older table, or no entry.
   */
  readonly effectiveLimitedBy: CodevalancheLocalEngineContextLimit | null
  /**
   * W6 item 11: true on a row that is not a local load plan at all: `maxTokens` is the window the
   * model runs at (a cloud model, as the one resolver names it) and there is no "effective on this PC".
   */
  readonly modelWindowOnly?: true
}

export type CodevalancheLocalEngineContextLimit =
  | "model_ceiling"
  | "memory_budget"
  | "uncapped_safety_bound"
  | "header_silent_flat_reserve"

export type CodevalancheLocalEngineContextWindowProjection =
  readonly CodevalancheLocalEngineContextWindow[]

export function findCodevalancheLocalEngineContextWindow(
  projection: CodevalancheLocalEngineContextWindowProjection | null | undefined,
  selectedModelId: string | null | undefined,
): CodevalancheLocalEngineContextWindow | null {
  const id = (selectedModelId || "").trim()
  if (!id || !Array.isArray(projection)) return null
  return projection.find((entry) => entry.selectedModelId === id) ?? null
}
