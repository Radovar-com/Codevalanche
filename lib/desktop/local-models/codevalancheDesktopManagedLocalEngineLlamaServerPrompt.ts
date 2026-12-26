import {
  buildCodevalancheDesktopLocalEngineStarters,
  type CodevalancheDesktopLocalEngineStarters,
} from "./codevalancheDesktopLocalEngineStartupPolicy.ts"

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
