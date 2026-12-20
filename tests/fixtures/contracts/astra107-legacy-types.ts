// Compatibility snapshot from main 6237a81be; no runtime code.
export type CodevalancheDesktopAutomationDeliveryIdentity =
  | {
      readonly type: "schedule"
      readonly authorityId: string
      readonly scheduledForMs: number
    }
  | {
      readonly type: "retry"
      readonly authorityId: string
      readonly rootOccurrenceId: string
      readonly sourceDeliveryId: string
      readonly sourceRunId: string
      readonly attempt: number
    }
  | {
      readonly type: "manual"
      readonly authorityId: string
      readonly invocationSequence: number
      readonly manualOfRunId: string | null
    }

export interface CodevalancheDesktopAutomationDeliveryLease {
  readonly authorityId: string
  readonly claimId: string
  readonly leaseOwnerId: string
  readonly deliveryId: string
  readonly runId: string
  readonly deliveryKind: "scheduled" | "catch_up" | "retry" | "manual"
  readonly identity: CodevalancheDesktopAutomationDeliveryIdentity
  readonly rootOccurrenceId: string
  readonly definitionFingerprint: string
  readonly retryPolicy: CodevalancheDesktopAutomationDeliveryRetryPolicy
  readonly claimedAtMs: number
  readonly heartbeatAtMs: number
  readonly leaseExpiresAtMs: number
}

export interface CodevalancheDesktopAutomationDeliveryRetryPolicy {
  readonly strategy: "none" | "fixed" | "exponential"
  readonly maxAttempts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly retryCanceled: boolean
}

export interface CodevalancheDesktopAutomationDeliveryScheduleProjection {
  readonly preset: "hourly" | "daily" | "weekdays" | "weekly"
  readonly hour: number
  readonly minute: number
  readonly weekday: number | null
}

export interface CodevalancheDesktopAutomationDeliveryAuthorityProjection {
  readonly authorityId: string
  readonly automationId: string
  readonly workspaceRootDigest: string
  readonly revision: number
  readonly fingerprint: string
  readonly createdAtMs: number
  readonly enabled: boolean
  readonly timeZone: string
  readonly schedule: CodevalancheDesktopAutomationDeliveryScheduleProjection | null
  readonly misfirePolicy: "skip" | "run_once"
  readonly retryPolicy: CodevalancheDesktopAutomationDeliveryRetryPolicy
  readonly cooldownUntilMs: number | null
  readonly definitionFingerprint: string
}
