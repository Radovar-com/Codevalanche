// Values from old snapshots may carry extra members. Preserve them on the wire.
projection!(RecoveryCall {
    "toolCallId": Option<String>, "capabilityId": Option<String>, "providerId": Option<String>,
    "startedAt": Option<String>, "errorCode": Option<String>,
});
projection!(SkippedCall { "toolCallId": Option<String>, "reason": String, });
projection!(RecoverySteps {
    "execute": Vec<RecoveryCall>, "skip": Vec<SkippedCall>, "requiresDecision": Vec<RecoveryCall>,
});
projection!(RecoveryRun {
    "runId": Option<String>, "disposition": String, "availableActions": Vec<String>,
} optional {
    "conversationId": Option<String>, "status": String, "liveness": String,
    "finished": Vec<RecoveryCall>, "failed": Vec<RecoveryCall>, "inFlight": Vec<RecoveryCall>,
    "unverified": Vec<RecoveryCall>, "changedFiles": Object, "hasReviewableChanges": bool,
});
projection!(RecoveryPlan { "run": RecoveryRun, } optional {
    "session": Object, "runPointerMatchesReport": bool, "availableActions": Vec<String>,
});
projection!(RecoveryLoad { "state": String, } optional {
    "source": String, "snapshot": Object, "degraded": Vec<String>,
    "reason": String, "previousReason": String,
});

record!(RecoveryRead {
    ok: Yes => "ok", configured: Yes => "configured", load: RecoveryLoad => "load",
    plan: RecoveryPlan => "plan", resume: RecoverySteps => "resume",
});

record!(SnapshotSaved {
    ok: Yes => "ok", state: String => "state",
    revision: Existing<u64> => "revision", saved_at: Existing<String> => "savedAt",
});

record!(SnapshotHeld {
    ok: Yes => "ok", state: String => "state", stored: Object => "stored",
} optional { earlier_run: bool => "earlierRun", });

record!(SnapshotError { ok: No => "ok", error: String => "error", });

record!(ResumeDone {
    ok: Yes => "ok", state: String => "state", result: Existing<Option<Object>> => "result",
});

record!(ResumeUncertain {
    ok: Yes => "ok", state: String => "state", claimed_at: Existing<String> => "claimedAt",
});

impl Field for crate::recovery::InventoryScope {
    fn emit(self) -> Value { serde_json::json!(self) }
    #[cfg(test)]
    fn schema() -> Value {
        use crate::recovery::InventoryScope::*;
        json!({"type":"string","enum":[WorkerAndDescendants,WorkerLeaseOnly,None]})
    }
}
impl Field for crate::recovery::RunStopOutcome {
    fn emit(self) -> Value { serde_json::json!(self) }
    #[cfg(test)]
    fn schema() -> Value { Object::schema() }
}

record!(RecoveryEnded {
    ok: Yes => "ok", outcome: crate::recovery::RunStopOutcome => "outcome",
    scope: Option<crate::recovery::InventoryScope> => "inventoryScope",
    unavailable: Option<String> => "inventoryUnavailableReason",
});
