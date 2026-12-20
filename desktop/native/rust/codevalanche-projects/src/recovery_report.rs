use serde_json::{json, Value};

pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    static COLLATOR: std::sync::OnceLock<icu_collator::CollatorBorrowed<'static>> =
        std::sync::OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            icu_collator::Collator::try_new(Default::default(), Default::default())
                .expect("compiled ICU collation data")
        })
        .compare(a, b)
}
fn operation(call: &Value) -> Value {
    json!({"toolCallId":call["toolCallId"],"capabilityId":call["capabilityId"],"providerId":call["providerId"],"startedAt":call["startedAt"],"errorCode":call["error"]["code"]})
}
/// A status the log ended on: nothing of the run is outstanding.
pub fn status_at_rest(status: &str) -> bool {
    matches!(
        status,
        "idle" | "finished" | "completed" | "failed" | "cancelled" | "external_diff_decided"
    )
}
pub fn build_report(state: Option<&Value>, liveness: &str, changed: &Value) -> Value {
    let empty = Value::Null;
    let state = state.unwrap_or(&empty);
    let status = state["status"].as_str().unwrap_or("idle");
    let at_rest = status_at_rest(status);
    let disposition = if liveness == "worker_live" {
        if at_rest {
            "clean"
        } else {
            "still_running"
        }
    } else if at_rest {
        "clean"
    } else if status == "interrupted" || liveness == "worker_dead" {
        "interrupted"
    } else {
        // ui-1141 (9 Nov 2026): a run the log never ended, with no live worker
        // behind it and no sign it was cut, offers nothing. It used to be
        // "unknown" and open a large "we could not tell whether this run is
        // still going" panel with End run on every start, over runs that had
        // long finished. A run cut by a restart is marked `interrupted` by the
        // runtime and is still offered.
        "clean"
    };
    let actions: Vec<&str> = match disposition {
        "clean" => vec![],
        "interrupted" => vec!["continue_safely", "review_changes", "end_run"],
        _ => vec!["review_changes", "end_run"],
    };
    let mut changed = changed.clone();
    if let Some(files) = changed["files"].as_array_mut() {
        files.sort_by(|a, b| {
            locale_compare(
                a["path"].as_str().unwrap_or(""),
                b["path"].as_str().unwrap_or(""),
            )
        });
    }
    let has_changes = changed["state"] == "available"
        && changed["files"].as_array().is_some_and(|a| !a.is_empty());
    let calls = state["toolCalls"].as_array().cloned().unwrap_or_default();
    let collect = |statuses: &[&str]| {
        calls
            .iter()
            .filter(|c| statuses.contains(&c["status"].as_str().unwrap_or("")))
            .map(operation)
            .collect::<Vec<_>>()
    };
    json!({"runId":state["runId"],"conversationId":state["workspace"]["conversationId"].as_str().or_else(||state["goal"]["conversationId"].as_str()),"workspaceRootRef":state["workspace"]["rootRef"],"status":status,"liveness":liveness,"disposition":disposition,"interruptedAt":state["recovery"]["interruptedAt"],"finished":collect(&["resolved"]),"failed":collect(&["failed"]),"inFlight":collect(&["requested","running"]),"unverified":collect(&["needs_verification"]),"changedFiles":changed,"hasReviewableChanges":has_changes,"availableActions":actions})
}
pub fn resume_plan(state: Option<&Value>) -> Value {
    let mut execute = vec![];
    let mut skip = vec![];
    let mut decisions = vec![];
    if let Some(calls) = state.and_then(|s| s["toolCalls"].as_array()) {
        for call in calls {
            match call["status"].as_str().unwrap_or("") {
                "resolved" => {
                    skip.push(json!({"toolCallId":call["toolCallId"],"reason":"already_resolved"}))
                }
                "failed" => {
                    skip.push(json!({"toolCallId":call["toolCallId"],"reason":"already_failed"}))
                }
                "requested" => execute.push(operation(call)),
                _ => decisions.push(operation(call)),
            }
        }
    }
    json!({"execute":execute,"skip":skip,"requiresDecision":decisions})
}
pub fn build_plan(snapshot: Option<&Value>, report: &Value) -> Value {
    let empty = Value::Null;
    let snapshot = snapshot.unwrap_or(&empty);
    let pointer = &snapshot["run"]["runId"];
    json!({"session":{"project":snapshot["project"],"conversationId":snapshot["conversationId"],"draft":snapshot["draft"],"savedAt":snapshot["savedAt"]},"run":report,"runPointerMatchesReport":pointer.is_null()||pointer==&report["runId"],"availableActions":report["availableActions"]})
}
