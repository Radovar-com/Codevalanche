import { ENGINE_LOAD_PLAN_DEFAULT, type EngineLoadPlan } from "../../ai/engineLoadPlan.ts"
import {
  buildCodevalancheDesktopLocalEngineStarters,
  type CodevalancheDesktopLocalEngineStarters,
} from "./codevalancheDesktopLocalEngineStartupPolicy.ts"

/** Load-plan projection consumed by the Rust EngineHost. No TypeScript host exists. */
export function buildCodevalancheManagedLlamaServerEngineLoadPlan(contextSize: number): EngineLoadPlan {
  return {
    ...ENGINE_LOAD_PLAN_DEFAULT,
    engine: "llama-server",
    contextSize,
  }
}

/** Fill the single llama-server startup slot only with the Rust host launcher — the sole host. */
export function buildCodevalancheDesktopLocalEngineStartersForSelectedEngine(input: {
  readonly ensureCodevalancheLocalEngineStarted?: (() => Promise<unknown>) | undefined
  readonly ensureRustEngineHostStarted?: (() => Promise<unknown>) | undefined
  readonly modelTag?: string | null
} = {}): CodevalancheDesktopLocalEngineStarters {
  const selectedHostStarter = input.ensureRustEngineHostStarted
  return buildCodevalancheDesktopLocalEngineStarters({
    ...(input.ensureCodevalancheLocalEngineStarted
      ? { ensureCodevalancheLocalEngineStarted: input.ensureCodevalancheLocalEngineStarted }
      : {}),
    ...(selectedHostStarter ? { ensureLlamaServerEngineStarted: selectedHostStarter } : {}),
  })
}
