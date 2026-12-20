import { createHash } from "node:crypto"
import type { CodevalancheDesktopLocalAiRuntimeState } from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"

/** The ONE derivation of the opaque id the facade, the progress poller and the
 * preparation spans share. The app's own run-trace rows keep the raw run id and
 * carry this value beside it as `localRunId`, so both journals correlate. */
export const opaqueLocalCorrelationId = (id: string) => createHash("sha256").update(id).digest("hex")

/** An observation to be revalidated under the native request lease, never a lease itself. */
export type ManagedLocalInstanceBinding = Readonly<{
  engineGeneration: number
  modelGeneration: number
  planVersion: string
  contextWindowTokens: number
}>

export const MANAGED_LOCAL_INSTANCE_HEADER = "X-Codevalanche-Instance-Binding"
export const MANAGED_LOCAL_INSTANCE_ENV = "CODEVALANCHE_LOCAL_INSTANCE_BINDING"
export const MANAGED_LOCAL_RUN_HEADER = "X-Codevalanche-Run-Id"
export const MANAGED_LOCAL_RUN_ENV = "CODEVALANCHE_LOCAL_RUN_ID"

export function readManagedLocalInstanceBinding(runtime: CodevalancheDesktopLocalAiRuntimeState): ManagedLocalInstanceBinding | null {
  if (runtime.statusRead !== "answered" || !runtime.modelReady || !runtime.engineReachable
    || (runtime.status !== "ready" && runtime.status !== "busy")) return null
  const values = [runtime.generation, runtime.modelGeneration, runtime.contextWindowTokens]
  if (values.some(value => !Number.isSafeInteger(value) || (value as number) <= 0)
    || typeof runtime.planVersion !== "string" || !/^[a-f0-9]{64}$/u.test(runtime.planVersion)) return null
  return Object.freeze({ engineGeneration: runtime.generation, modelGeneration: runtime.modelGeneration!,
    planVersion: runtime.planVersion, contextWindowTokens: runtime.contextWindowTokens! })
}

export function managedLocalInstanceMatches(expected: ManagedLocalInstanceBinding, runtime: CodevalancheDesktopLocalAiRuntimeState, modelTag: string): boolean {
  const current = readManagedLocalInstanceBinding(runtime)
  return runtime.tag === modelTag && current !== null && current.engineGeneration === expected.engineGeneration
    && current.modelGeneration === expected.modelGeneration && current.planVersion === expected.planVersion
    && current.contextWindowTokens === expected.contextWindowTokens
}
