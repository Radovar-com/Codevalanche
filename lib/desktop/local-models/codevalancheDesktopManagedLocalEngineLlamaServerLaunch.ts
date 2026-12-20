import {
  createEngineLoadPlanApiCredential,
  type EngineLoadPlan,
  type EngineLoadPlanApiCredential,
  type EngineLoadPlanEngine,
} from "../../ai/engineLoadPlan.ts"

/**
 * Rust is the only backing-engine host. The former engine-host selector env
 * accepted exactly one spelling (`rust-engine-host`) or refused the start, so
 * it selected nothing; the owner's post-Rust-migration decision (2026-08-18:
 * delete the seam, ship Rust as-is) retired it — its name lives on only in the
 * census registry (scripts/codevalanche-rust-single-authority-census.mjs). What
 * remains is the constant the product composes against: a change of host is a
 * diff to this file, not an environment variable.
 */
export const CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV = "CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE"

export const CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_AUTHORITIES = ["rust-engine-host"] as const
type CodevalancheManagedLocalEngineHostAuthority =
  (typeof CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_AUTHORITIES)[number]

export type CodevalancheManagedLocalEngineHostSelection = {
  readonly engine: EngineLoadPlanEngine
  readonly authority: CodevalancheManagedLocalEngineHostAuthority
  readonly startsRustEngineHost: true
}

/** The sole host: the managed llama-server engine behind the Rust engine host. */
export const CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_SELECTION: CodevalancheManagedLocalEngineHostSelection = {
  engine: "llama-server",
  authority: "rust-engine-host",
  startsRustEngineHost: true,
}

/** Mint the ephemeral credential carried in the Rust host's load-plan document. */
export function mintCodevalancheManagedLlamaServerLaunchCredential(
  plan: EngineLoadPlan,
): { readonly plan: EngineLoadPlan; readonly credential: EngineLoadPlanApiCredential } {
  if (plan.apiCredential) return { plan, credential: plan.apiCredential }
  const credential = createEngineLoadPlanApiCredential()
  return { plan: { ...plan, apiCredential: credential }, credential }
}
