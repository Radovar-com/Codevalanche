const ADMISSION_PREFIX = "admission_usage_limit_continuation_"

/** The durable admission identity carries the stricter transfer requirement. */
export function continuationAdmissionRequestId(admissionKey: string, ordinaryId: string): string {
  return admissionKey.startsWith("usage-limit-continuation-") ? `${ADMISSION_PREFIX}${ordinaryId}` : ordinaryId
}

export function continuationPolicyContext(runId: string, events: readonly {
  runId: string; kind: string; payload: unknown
}[]): { requireFullConversationContext?: true } {
  const start = events.find(event => event.runId === runId && event.kind === "run.started")?.payload as
    { admissionRequestId?: unknown } | undefined
  return typeof start?.admissionRequestId === "string" && start.admissionRequestId.startsWith(ADMISSION_PREFIX)
    ? { requireFullConversationContext: true } : {}
}
