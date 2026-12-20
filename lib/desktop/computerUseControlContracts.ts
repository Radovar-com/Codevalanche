/** CU-C02 logical request. The process client maps it to the negotiated boot
 * and native epoch; the JS projection epoch must never be guessed natively. */
export type ComputerUseControlScope = Readonly<{ kind: "host" }> | Readonly<{
  kind: "run"
  runId: string
  workspaceId: string
  generation: number
  sessionId?: string
}>

export type ComputerUseControlRequest = Readonly<{
  controlSeq: number
  scope: ComputerUseControlScope
  authorityEpoch: number
  reason: "user_requested" | "run_cancelled" | "owner_exited"
  deadline: number
}>

/** Returned only after the client has checked the native boot/epoch/owner.
 * Correlation fields echo the logical request; nativeAuthorityEpoch preserves
 * the distinct native domain rather than rewriting it as a JS epoch. */
export type ComputerUseStopAck = Readonly<{
  hostEpoch: string
  nativeAuthorityEpoch: number
  controlSeq: number
  scope: ComputerUseControlScope
  authorityEpoch: number
  reason: ComputerUseControlRequest["reason"]
  acceptedAt: number
  fenceInstalledAt: number
  ownedInputCleanup: "complete" | "pending" | "unavailable"
  completedEffects: readonly number[]
  unknownEffects: readonly number[]
  appliedState: "stopping" | "stopped" | "unknown"
}>

export function matchesComputerUseStopAck(request: ComputerUseControlRequest, candidate: unknown): candidate is ComputerUseStopAck {
  if (!candidate || typeof candidate !== "object") return false
  const ack = candidate as Partial<ComputerUseStopAck>
  if (ack.controlSeq !== request.controlSeq || ack.authorityEpoch !== request.authorityEpoch || ack.reason !== request.reason
    || typeof ack.hostEpoch !== "string" || !ack.hostEpoch
    || !Number.isSafeInteger(ack.nativeAuthorityEpoch) || Number(ack.nativeAuthorityEpoch) < 0
    || !Number.isFinite(ack.acceptedAt) || !Number.isFinite(ack.fenceInstalledAt)
    || Number(ack.fenceInstalledAt) < Number(ack.acceptedAt)
    || !["complete", "pending", "unavailable"].includes(String(ack.ownedInputCleanup))
    || !["stopping", "stopped", "unknown"].includes(String(ack.appliedState))
    || !Array.isArray(ack.completedEffects) || !Array.isArray(ack.unknownEffects)
    || ![...ack.completedEffects, ...ack.unknownEffects].every(value => Number.isSafeInteger(value) && value > 0)) return false
  const scope = ack.scope
  if (!scope || scope.kind !== request.scope.kind) return false
  if (scope.kind === "host") return true
  const wanted = request.scope
  return wanted.kind === "run" && scope.runId === wanted.runId && scope.workspaceId === wanted.workspaceId
    && scope.generation === wanted.generation && scope.sessionId === wanted.sessionId
}
