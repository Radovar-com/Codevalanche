import type { Interval, Montage, MixVariant } from "./model.ts"

type MixEncoderPath = "worker" | "compatibility" | "native"
export type MixExportStats = {
  path: MixEncoderPath
  codec: string
  preference: HardwareAcceleration
  frames: number
  disk?: boolean
  elapsedMs: number
  fallback?: string
}
export type MixRender = {
  version: 1
  file: File
  proxyParts?: Interval[]
  montage: Montage
  variant: MixVariant
  channels?: Float32Array[]
  spoolId?: string
}
export type MixWorkerMessage =
  | { type:"progress", ms:number }
  | { type:"done", result:Blob, stats:MixExportStats }
  | { type:"error", reason:"unsupported-media"|"codec-failure"|"invalid-render" }
