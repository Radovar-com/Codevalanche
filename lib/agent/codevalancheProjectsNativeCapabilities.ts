export type NativeCapabilityFingerprint = Readonly<{
  harnessId: string
  credentialRoute: string
  driverId: string
  binarySha256: string
  version: string
  protocolRevision: string
  modelId: string
  profileRevision: string
  executorRef: string
  toolOfferRevision: string
}>
type NativePrimitive =
  | "workerExecution"
  | "freshToolOffer"
  | "resumeToolOffer"
  | "passiveSend"
  | "passiveRead"
  | "internalLiveSend"
  | "wait"
  | "outcomeDelivery"
  | "queuedContinuation"
  | "parkedContinuation"
  | "coldRecovery"
  | "nativeResume"
  | "nativeOutcome"
  | "nativeSessionReadback"
  | "deliveryReadback"
type NativeSourceEvidence = Readonly<{ path: string; anchor: string }>
type NativePrimitiveSupport = Readonly<{
  status: "supported" | "unqualified" | "unsupported"
  sourceSupport: "source_declared" | "unsupported"
  evidence: readonly NativeSourceEvidence[]
  reason: string
}>
export type NativeCapabilityMatrixRow = Readonly<{
  matrixRevision: string
  fingerprint: NativeCapabilityFingerprint
  knownRoute: boolean
  qualificationValid: boolean
  qualificationId?: string
  /** C7 first-slice eligibility, independent of actual wiring or qualification. */
  coordinatorEligibility: boolean
  canCoordinate: false
  canDelegate: false
  canWork: false
  primitives: Readonly<Record<NativePrimitive, NativePrimitiveSupport>>
}>
