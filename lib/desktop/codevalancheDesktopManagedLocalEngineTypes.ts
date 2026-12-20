import type { ChildProcess } from "node:child_process"

export type CodevalancheManagedEnginePaths = {
  readonly userDataRoot: string
  readonly engineRoot: string
  readonly modelStoreRoot: string
}

export type CodevalancheManagedEngineGpuRequest = "auto" | "metal" | "cuda" | "vulkan" | false

export type CodevalancheManagedEngineGpuLayersRequest =
  | "auto"
  | "max"
  | number
  | { readonly min?: number; readonly max?: number; readonly fitContext?: { readonly contextSize?: number } }

export type CodevalancheManagedEngineRuntimeDiagnostics = {
  readonly modelTag: string | null
  readonly modelPath: string | null
  readonly contextSize: number | null
  readonly requestedGpu: CodevalancheManagedEngineGpuRequest
  readonly actualGpu: string | false | null
  readonly supportsGpuOffloading: boolean | null
  readonly buildType: string | null
  readonly requestedGpuLayers: CodevalancheManagedEngineGpuLayersRequest | null
  readonly gpuLayers: number | null
  readonly totalLayers: number | null
  readonly devices: readonly string[]
  readonly vramBeforeLoad: unknown
  readonly vramAfterLoad: unknown
  readonly llamaMemoryUsage: unknown
}

/**
 * What a lock claims and /api/health repeats verbatim, so a caller can prove
 * the process answering on the port is the one that wrote the lock.
 */
type CodevalancheManagedEngineProcessIdentity = {
  readonly pid: number
  readonly processStartedAtMs: number
  readonly executable: string
  readonly executableIdentity: string
}

export type CodevalancheManagedEngineHealthDocument = CodevalancheManagedEngineProcessIdentity & {
  readonly ok: true
  readonly engineName: string
  readonly generation: number
}

export type CodevalancheManagedEngineLockRecord = CodevalancheManagedEngineProcessIdentity & {
  readonly port: number
  readonly token: string
  readonly startedAt: string
  readonly engineName: string
  readonly script: string
  readonly generation: number
}

export type CodevalancheManagedEngineState = {
  port: number
  externalServerAvailable: boolean
  startPromise: Promise<CodevalancheManagedEngineStatus> | null
  /**
   * Single-flight for the stop-then-start refresh (RC-1). Separate from
   * `startPromise` because a restart must NOT be satisfied by an in-flight
   * plain start: that start already composed the child environment, and the
   * whole point of the restart is to compose a new one.
   */
  restartPromise: Promise<CodevalancheManagedEngineStatus> | null
  sidecar: ChildProcess | null
}

export type CodevalancheManagedEngineGlobal = typeof globalThis & {
  __codevalancheManagedLocalEngine?: CodevalancheManagedEngineState
}

export type CodevalancheManagedEngineRemoteModelInfo = {
  readonly modelTag: string
  readonly modelId: string
  readonly available: boolean
  readonly sizeBytes: number
  readonly resumable: boolean
  readonly reason: string | null
}

export type CodevalancheManagedEngineStatus = {
  readonly available: boolean
  readonly port: number
  readonly baseUrl: string
  readonly engineName: string
  readonly engineVersion: string
  readonly paths: CodevalancheManagedEnginePaths
  readonly error: string | null
}

export type CodevalancheManagedEngineModelMetadata = {
  readonly tag: string
  readonly modelId: string
  readonly label: string
  readonly repo: string
  readonly file: string
  readonly quant: string
  readonly sizeBytes: number
  readonly downloadedAt: string
  readonly sha256: string
}
