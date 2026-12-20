// Receipt types shared by the retained Claude turn and persistence ports.
export type ProjectsNativeTurnIdentity = Readonly<{ observationRef: string; anchorRef: string; processIncarnationRef: string; turnIncarnationRef: string
  drivingPredecessorRunId: string; handoffSessionFingerprint: string; projectsSessionKeyRef: string }>
export type ProjectsNativeTurnDiagnostic = Readonly<{ diagnosticRef: string; observationRef: string; processIncarnationRef: string; turnIncarnationRef: string
  reason: "host_unavailable" | "caller_unavailable" | "message_waiting" | "host_not_committed" | "host_failed" | "child_exited" | "owned_closed"; exitCode?: number | null }>
export type ProjectsNativeTurnRecordedReceipt = Readonly<{ obligationRef: string; observationRef: string; processIncarnationRef: string; turnIncarnationRef: string; receiptRef: string }>
