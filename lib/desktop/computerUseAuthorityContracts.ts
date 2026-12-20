/** Canonical policy projection: saving Off is distinct from confirming native Stop. */
export type ComputerUseAppliedState = "starting" | "active" | "yielded" | "stopping" | "stopped" | "unknown"

export type ComputerUseAuthoritySnapshot = Readonly<{
  /** This runtime instance (one per sidecar boot): epoch/seq restart at 0 and only order within it. */
  instanceId: string
  authorityEpoch: number
  seq: number
  preferenceEnabled: boolean | null
  appliedState: ComputerUseAppliedState
  pendingAdmissions: number
  pendingApprovals: number
  inFlightEffects: number
  stopError: string | null
}>

/** Captured before any await; a retired request cannot adopt a newer owner. */
export type ComputerUseOwnerAdmission = Readonly<{
  runId: string
  workspaceId: string
  generation: number
}>
