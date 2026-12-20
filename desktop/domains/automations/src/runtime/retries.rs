use super::*;

// The first attempt is the root. Later attempts retain that same parent,
// so the attempt number must match as well. A manual retry is independent.
fn predecessor(row: &Value, root: &str, run: &str, next: u16) -> bool {
    row["nativeRoot"]["rootOccurrenceId"] == root
        && if next == 2 {
            row["runId"] == run
        } else {
            row["retryOfRunId"] == run
                && row["attempt"].as_u64() == u64::from(next).checked_sub(1)
                && row["manualRetry"] != true
        }
}

/// A claim removes its queue entry. The same proof must still authorize
/// dispatch if the process exited between that transaction and start.
fn previous_receipt<'a>(
    evidence: &'a [Value],
    id: &AuthorityIdV1,
    root: &str,
    run: &str,
    delivery: &str,
    attempt: u16,
    retry_canceled: bool,
) -> Option<&'a Value> {
    let mut matching = evidence.iter().filter(|row| predecessor(row, root, run, attempt));
    let previous = matching.next()?;
    if matching.next().is_some()
        || previous["nativeAuthority"]["authorityId"] != id.as_str()
        || (attempt == 2 && previous["nativeDelivery"]["deliveryId"] != delivery)
    {
        return None;
    }
    let proof = previous["effectProofId"].as_str()?;
    (!proof.trim().is_empty()
        && proof.len() <= 256
        && !suppress_automatic_retry(previous)
        && (previous["outcome"] == "failed"
            || (previous["outcome"] == "canceled" && retry_canceled)))
        .then_some(previous)
}

pub(super) fn recoverable(lease: &DeliveryLeaseV1, evidence: &[Value], now: i64) -> bool {
    let DeliveryIdentityV1::Retry {
        source_run_id,
        source_delivery_id,
        attempt,
        ..
    } = &lease.identity
    else {
        return false;
    };
    previous_receipt(
        evidence,
        &lease.authority_id,
        &lease.root_occurrence_id,
        source_run_id,
        source_delivery_id,
        *attempt,
        lease.retry_policy.retry_canceled,
    )
    .and_then(|row| row["finishedAt"].as_str())
    .and_then(|at| millis(at).ok())
    .is_some_and(|at| at <= lease.claimed_at_ms && now <= at.saturating_add(RETRY_SOURCE_TTL_MS))
}

/// A previous version could enqueue a failure purely from lease expiry.
/// The durable witness is retained for every outstanding retry chain, even
/// when its UI rows have aged out. Missing proof cannot authorize effects.
pub(super) fn unverified(
    g: &WorkspaceGuard,
    snapshot: &AuthorityStateV1,
    id: &AuthorityIdV1,
    runs: &[Value],
) -> Result<Vec<RetrySourceV1>> {
    let Some(record) = snapshot.authorities.get(id.as_str()) else {
        return Ok(Vec::new());
    };
    if record.retry_sources.is_empty() {
        return Ok(Vec::new());
    }
    let evidence: Vec<Value> = g.read("native-success-evidence.json")?;
    let mut rejected = Vec::new();
    for source in &record.retry_sources {
        if previous_receipt(
            &evidence,
            id,
            &source.root_occurrence_id,
            &source.source_run_id,
            &source.source_delivery_id,
            source.next_attempt,
            source.retry_policy.retry_canceled,
        )
        .is_some()
        {
            continue;
        }
        // Clear the visible deadline first. A crash here leaves the same
        // source to be checked again before the scheduler may claim it.
        let previous = runs.iter().find(|row| {
            predecessor(row, &source.root_occurrence_id, &source.source_run_id, source.next_attempt)
        });
        if let Some(mut row) = previous.cloned() {
            if let Some(fields) = row.as_object_mut() {
                fields.remove("retryScheduledFor");
            }
            row["retryAttemptsExhausted"] = json!(false);
            row["recoveryUnconfirmed"] = json!(true);
            g.upsert_run(row)?;
        }
        rejected.push(source.clone());
    }
    Ok(rejected)
}

/// Under the workspace lock, apply up to one entire outbox with a single
/// history replacement. A crash before receipt publication replays the same
/// ids. Expired deadlines cannot resurrect runs trimmed from the history.
pub(super) fn project_expired(
    g: &WorkspaceGuard,
    events: &[&AuthorityProjectionEventV1],
) -> Result<()> {
    let mut runs = g.runs()?;
    let mut changed = false;
    for event in events {
        let run_id = event
            .run_id
            .as_deref()
            .ok_or_else(|| DomainError::new(503, "automation_projection_context_missing"))?;
        let Some(row) = runs.iter_mut().find(|r| r["runId"] == run_id) else {
            continue;
        };
        let mut ids = row["nativeProjections"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if ids.iter().any(|p| p["projectionId"] == event.projection_id) {
            continue;
        }
        ids.push(json!({"projectionId":event.projection_id}));
        row["nativeAuthority"] = json!({"authorityId":event.authority_id});
        row["nativeDelivery"] = json!({"deliveryId":event.delivery_id});
        row["nativeProjections"] = json!(ids);
        row["retryAttemptsExhausted"] = json!(true);
        if let Some(fields) = row.as_object_mut() {
            fields.remove("retryScheduledFor");
        }
        changed = true;
    }
    if changed {
        g.write("runs.json", &runs)?;
    }
    Ok(())
}

/// NativeExecution::project_settled stores the stable failure code first,
/// optionally followed by ": " and redacted detail. Only classify the code.
/// A disconnected executor can leave effects even when its turn is failed.
/// The same rule applies to live results and receipts replayed after a crash.
pub(super) fn suppress_automatic_retry(row: &Value) -> bool {
    if row.get("changeCheck").is_some() || row.get("changeReviewId").is_some() {
        return true;
    }
    if row.get("cancelRequestedAt").is_some() || row["interruptedByRestart"] == true {
        return true;
    }
    if row["outcome"] != "failed" {
        return false;
    }
    let code = row["error"].as_str().unwrap_or_default().split(':').next();
    matches!(
        code,
        Some(
            "automation_hosted_run_unsettled"
                | "external_agent_interrupted_by_runtime_restart"
                | "claude_cli_connection_lost"
                | "claude_cli_turn_cancelled_or_timed_out"
                | "opencode_event_stream_disconnected"
                | "gemini_cli_stdio_drain_timeout"
                | "pi_request_timeout"
                | "provider_timeout"
                | "timeout"
        )
    )
}
