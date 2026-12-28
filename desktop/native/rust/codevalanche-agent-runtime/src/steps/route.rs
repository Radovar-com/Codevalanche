//! `app/api/codevalanche-desktop/agent/runs/[runId]/steps/route.ts` after the
//! run authorization (which the runs service applies first).
use super::{js, wire};
use super::state::fold_steps;
use super::transcripts::{StepsFor, TranscriptFold};
use crate::http::runs::edge;
use serde_json::{json, Map, Value};

const CHILD_KEY: &str = "subagent";
const CHILDREN_KEY: &str = "subagents";
const SUMMARY: &str = "summary";
const SUCCESS: u16 = 200;
const NOT_FOUND: u16 = 404;
const SUBAGENT_ID_UTF16: usize = 200;

/// `foldCodevalancheAgentRunSteps(events)`.
pub fn fold_run_steps(events: &[Value]) -> Result<Value, String> {
    fold_steps(events, None)
}
/// `foldCodevalancheAgentSubagentTranscript(events, childId)`.
pub fn fold_subagent_transcript(events: &[Value], child_id: &str) -> Result<Option<Value>, String> {
    transcript(events, child_id).map(|row| row.map(|item| json!(item)))
}
fn transcript(events: &[Value], child_id: &str) -> Result<Option<wire::Transcript>, String> {
    let mut fold = TranscriptFold::new(StepsFor::Only(child_id.to_string()));
    for event in super::by_seq(events) {
        fold.accept(event)?;
    }
    fold.get(child_id)
}
/// `foldCodevalancheAgentSubagentSummaries(events)`.
pub fn fold_subagent_summaries(events: &[Value]) -> Result<Vec<Value>, String> {
    summaries(events).map(|rows| rows.into_iter().map(|item| json!(item)).collect())
}
fn summaries(events: &[Value]) -> Result<Vec<wire::Summary>, String> {
    let mut fold = TranscriptFold::new(StepsFor::None);
    for event in super::by_seq(events) {
        fold.accept(event)?;
    }
    fold.summaries()
}

/// The route's answer over the run's journal: status and the exact JSON body.
pub fn answer(events: &[Value], run_id: &str, pairs: &[(String, String)]) -> (u16, String) {
    answer_history(events, run_id, pairs, false)
}

fn answer_history(events: &[Value], run_id: &str, pairs: &[(String, String)], details_expired: bool) -> (u16, String) {
    let encode = |status: u16, body: Value| (status, js::encode_lone_surrogates(js::stringify(&body)));
    if events.is_empty() {
        return encode(NOT_FOUND, json!(wire::Reply::Refused { ok: false, error: "run_not_found" }));
    }
    // `searchParamsInput`: the first value of every key.
    let mut input = Map::new();
    for (key, value) in pairs {
        if !input.contains_key(key) {
            input.insert(key.clone(), json!(value));
        }
    }
    let parsed = edge::schema("StepsQuerySchema", &Value::Object(input.clone()), "steps_query_invalid", None, &[]);
    if parsed["ok"] != true {
        return encode(400, parsed["body"].clone());
    }
    let result = (|| -> Result<(u16, Value), String> {
        let subagent = input
            .get(CHILD_KEY)
            .and_then(Value::as_str)
            .map(|s| js::uprefix(js::trim(s), SUBAGENT_ID_UTF16))
            .unwrap_or_default();
        if !subagent.is_empty() {
            return Ok(match transcript(events, &subagent)? {
                Some(transcript) => (SUCCESS, json!(wire::Reply::Transcript { ok: true, run_id, transcript })),
                None => (NOT_FOUND, json!(wire::Reply::Refused { ok: false, error: "subagent_not_found" })),
            });
        }
        if input.get(CHILDREN_KEY).and_then(Value::as_str) == Some(SUMMARY) {
            let subagents = summaries(events)?;
            return Ok((SUCCESS, json!(wire::Reply::Children { ok: true, run_id, subagents })));
        }
        let mut steps = super::state::fold_snapshot(events, None)?;
        if details_expired {
            steps.expired = Some(true);
        }
        Ok((SUCCESS, json!(wire::Reply::Steps { ok: true, run_id, steps })))
    })();
    match result {
        Ok((status, body)) => encode(status, body),
        Err(message) => encode(500, json!(wire::Reply::Refused { ok: false, error: &message })),
    }
}

/// Exact UTF-16 journal strings (a lone surrogate the journal kept) carried
/// into the fold as the steps owners' own lone-surrogate characters.
fn carried(value: &Value, map: &crate::projection_legacy_strings::ShadowStrings) -> Value {
    use crate::projection_legacy_strings::{contains_handle, resolve_units};
    let text = |s: &str| {
        if contains_handle(s, map) {
            js::from_units(&resolve_units(s, map))
        } else {
            s.to_string()
        }
    };
    match value {
        Value::String(s) => Value::String(text(s)),
        Value::Array(a) => Value::Array(a.iter().map(|v| carried(v, map)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (text(k), carried(v, map))).collect()),
        other => other.clone(),
    }
}

#[cfg(test)]
#[path = "archive_expiry_tests.rs"]
mod archive_expiry_tests;

#[cfg(test)]
#[test]
fn conversation_steps_restore_archived_command_after_restart() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let at = "2026-01-01T12:00:00Z";
    let open = || crate::RuntimeStore::open(crate::JournalConfig {
        root_dir: dir.path().join("journal"), owner_id: "steps-test".into(), external_key: None, created_at: at.into()
    }).unwrap();
    let store = open();
    store.append("old", "run.started", &json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w","rootRef":"local:C:/repo"},"permissionSnapshot":[]}), at).unwrap();
    let tool = json!({"capabilityId":"external_agent.run","providerId":"cli","toolCallId":"call"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"test"});
    request["cancelPolicy"] = json!("reversible");
    store.append("old", "tool.requested", &request, at).unwrap();
    store.append("old", "tool.started", &tool, at).unwrap();
    for raw in [
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"test","name":"Bash","input":{"command":"npm test"}}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"test","content":"42 tests passed"}]}}),
    ] {
        store.append("old","evidence.added",&json!({"kind":"stream_json","toolCallId":"call","capabilityId":"external_agent.run","providerId":"cli","content":raw.to_string()}),at).unwrap();
    }
    let mut answer = tool;
    answer["output"] = json!({"assistantMessage":"done"});
    store.append("old","tool.resolved",&answer,at).unwrap();
    store.append("old","run.finished",&json!({"summary":"done"}),at).unwrap();
    let before = respond(&store, "old", &[]).unwrap();
    assert!(String::from_utf8_lossy(&before.body).contains("42 tests passed"));
    // COR-S: the search index reads the same rows the route answers.
    let for_search = run_steps_for_search(&store, "old").unwrap().unwrap();
    let route_body: Value = serde_json::from_slice(&before.body).unwrap();
    let texts = codevalanche_conversations::search::step_texts_from_fold(&for_search);
    assert_eq!(texts, codevalanche_conversations::search::step_texts_from_fold(&route_body["steps"]));
    assert!(texts.settled && texts.steps[0].text.contains("42 tests passed"), "{texts:?}");
    assert!(run_steps_for_search(&store, "absent").unwrap().is_none());
    let options = crate::journal_compaction::CompactionOptions {
        threshold_bytes: crate::journal_compaction::journal_bytes(store.journal_root()).unwrap(),
        now_ms: Some(1_790_000_000_000), ..Default::default()
    };
    assert_eq!(store.compact_journal(options).unwrap().outcome, "committed");
    drop(store);
    let reopened = open();
    let after = respond(&reopened, "old", &[]).unwrap();
    assert_eq!(after.status, 200);
    assert_eq!(after.body, before.body);
}

/// COR-S (5 Dec 2026): the rows the steps route answers for this run (the
/// same history, archived commands included), for the conversation search
/// index; None when the journal has no such run. The caller authorizes.
pub fn run_steps_for_search(store: &crate::RuntimeStore, run_id: &str) -> crate::AgentResult<Option<Value>> {
    use crate::projection_legacy_strings::contains_shadows;
    let (history, _) = store.read_run_history_with_expiry(run_id)?;
    if history.is_empty() {
        return Ok(None);
    }
    let events: Vec<Value> = history
        .iter()
        .map(|e| if contains_shadows(&e.value, &e.shadows) { carried(&e.value, &e.shadows) } else { e.value.clone() })
        .collect();
    fold_run_steps(&events)
        .map(Some)
        .map_err(|message| crate::AgentError::new(500, "run_steps_fold_failed", message))
}

/// The runs service's `GET …/steps` after the run id check and authorization.
pub(crate) fn respond(
    store: &crate::RuntimeStore,
    run_id: &str,
    pairs: &[(String, String)],
) -> crate::AgentResult<crate::http::response::AgentResponse> {
    use crate::projection_legacy_strings::contains_shadows;
    let (history, details_expired) = store.read_run_history_with_expiry(run_id)?;
    let events: Vec<Value> = history
        .iter()
        .map(|e| {
            if contains_shadows(&e.value, &e.shadows) {
                carried(&e.value, &e.shadows)
            } else {
                e.value.clone()
            }
        })
        .collect();
    let (status, body) = answer_history(&events, run_id, pairs, details_expired);
    Ok(crate::http::response::AgentResponse {
        status,
        headers: std::collections::BTreeMap::from([
            ("cache-control".into(), "no-store, max-age=0".into()),
            ("content-type".into(), "application/json".into()),
        ]),
        body: body.into_bytes(),
    })
}

#[cfg(test)]
pub(crate) fn contract() -> Value {
    use wire::Shape;
    let route = crate::http::routes::ROUTES.iter().find(|r| r.path.ends_with("/steps")).unwrap();
    json!({
        "request": {
            "method":route.methods[0].0, "path":route.path.replace("[runId]",":param"),
            "timeoutMs":15000, "status":SUCCESS, "notFound":NOT_FOUND,
            "child":CHILD_KEY, "children":CHILDREN_KEY, "summary":SUMMARY,
        },
        "snapshot":wire::Snapshot::shape(), "summary":wire::Summary::shape()
    })
}
