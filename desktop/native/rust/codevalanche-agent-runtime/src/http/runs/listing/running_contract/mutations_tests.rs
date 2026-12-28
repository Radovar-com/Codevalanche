//! Emission-time mutation probes, 200/304/ETag controls, shadow-string checks,
//! and single-source contract verification for `runs.running`.
use super::{
    operation_contract, respond_running, respond_running_failure, response_schema, running_payload,
    wire_response_parts, RunningFailure, RunningReply, UNCHANGED,
};
use super::super::{history, stringify_running, NO_STORE, RUNNING_PATH};
use crate::{
    http::{response::AgentResponse, runs::action_reply::Field},
    projection_legacy_strings::ShadowStrings,
};
use codevalanche_projects::studio::history::parse_schema;
use serde_json::{json, Value};
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    WrongType,
}

#[derive(Clone, Copy, Debug)]
enum Change {
    Member(usize, Fault),
    Status(u16),
    DropHeader(&'static str),
    CorruptHeader(&'static str, &'static str),
    AddContentTypeOn304,
    InjectBodyOn304,
}

#[derive(Default)]
struct Probe {
    change: Option<Change>,
    shapes: Vec<Value>,
    members: Vec<&'static str>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn record_shape<T: Field>() {
    ACTIVE.with_borrow_mut(|probe| {
        if let Some(p) = probe {
            p.shapes.push(T::schema());
        }
    });
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let index = p.members.len();
        p.members.push(key);
        match p.change {
            Some(Change::Member(i, fault)) if i == index => Some(fault),
            _ => None,
        }
    })
}

pub(super) fn after_respond(mut response: AgentResponse, unchanged: bool) -> AgentResponse {
    ACTIVE.with_borrow(|probe| {
        let Some(p) = probe else { return response };
        match p.change {
            Some(Change::Status(status)) => response.status = status,
            Some(Change::DropHeader(key)) => {
                response.headers.remove(key);
            }
            Some(Change::CorruptHeader(key, value)) => {
                response.headers.insert(key.to_owned(), value.to_owned());
            }
            Some(Change::AddContentTypeOn304) if unchanged => {
                response
                    .headers
                    .insert("content-type".to_owned(), "application/json".to_owned());
            }
            Some(Change::InjectBodyOn304) if unchanged => {
                response.body = b"{}".to_vec();
            }
            _ => {}
        }
        response
    })
}

pub(super) fn after_failure(mut response: AgentResponse) -> AgentResponse {
    ACTIVE.with_borrow(|probe| {
        let Some(p) = probe else { return response };
        match p.change {
            Some(Change::Status(status)) => response.status = status,
            Some(Change::DropHeader(key)) => {
                response.headers.remove(key);
            }
            Some(Change::CorruptHeader(key, value)) => {
                response.headers.insert(key.to_owned(), value.to_owned());
            }
            _ => {}
        }
        response
    })
}

fn emit<T>(change: Option<Change>, run: impl FnOnce() -> T) -> (T, Probe) {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            ACTIVE.take();
        }
    }
    assert!(
        ACTIVE
            .replace(Some(Probe {
                change,
                ..Default::default()
            }))
            .is_none(),
        "nested running probe"
    );
    let _reset = Clear;
    let output = run();
    let probe = ACTIVE.take().unwrap();
    (output, probe)
}

fn sample_row(elapsed_ms: i64, last_event_age_ms: i64, summary: &str) -> Value {
    json!({
        "runId": "run_1",
        "status": "running",
        "summary": summary,
        "activeChildCount": 0,
        "childCount": 0,
        "lastSeq": 4,
        "elapsedMs": elapsed_ms,
        "lastEventAgeMs": last_event_age_ms,
        "liveness": "live",
        "origin": "conversation",
        "needsAttention": null,
        "cancelRequested": false,
        "lastTs": "2026-12-26T08:00:00.000Z",
        "rescuedByWorkerLease": false,
    })
}

fn sample_running_response(
    server_now_ms: i64,
    stale_after_ms: i64,
    rows: &[Value],
    live: usize,
    stale: usize,
    scanned_runs: u64,
    scanned_replayed: u64,
    if_none_match: Option<&str>,
    shadows: Option<&ShadowStrings>,
) -> (AgentResponse, String) {
    let payload = running_payload(
        server_now_ms,
        stale_after_ms,
        rows,
        live,
        stale,
        scanned_runs,
        scanned_replayed,
    );
    let stringify = |value: &Value| stringify_running(value, shadows);
    let etag = history::running_etag(&payload, &stringify);
    let response = respond_running(&payload, &etag, if_none_match, stringify);
    (response, etag)
}

fn is_valid_etag(etag: &str) -> bool {
    let Some(hex) = etag.strip_prefix("\"cvrw-").and_then(|s| s.strip_suffix('"')) else {
        return false;
    };
    hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn accepts_200(response: &AgentResponse, shape: &Value, expected_etag: &str) -> bool {
    if response.status != 200 {
        return false;
    }
    if response.headers.len() != 3
        || response.headers.get("content-type").map(String::as_str) != Some("application/json")
        || response.headers.get("cache-control").map(String::as_str) != Some(NO_STORE)
        || response.headers.get("etag").map(String::as_str) != Some(expected_etag)
    {
        return false;
    }
    let Ok(body) = serde_json::from_slice::<Value>(&response.body) else {
        return false;
    };
    parse_schema(shape, &body).is_ok_and(|validated| validated == body)
}

fn accepts_304(response: &AgentResponse, expected_etag: &str) -> bool {
    response.status == UNCHANGED
        && response.body.is_empty()
        && response.headers.len() == 2
        && !response.headers.contains_key("content-type")
        && response.headers.get("cache-control").map(String::as_str) == Some(NO_STORE)
        && response.headers.get("etag").map(String::as_str) == Some(expected_etag)
}

fn accepts_500(response: &AgentResponse, shape: &Value) -> bool {
    if response.status != 500 {
        return false;
    }
    if response.headers.len() != 2
        || response.headers.get("content-type").map(String::as_str) != Some("application/json")
        || response.headers.get("cache-control").map(String::as_str) != Some(NO_STORE)
    {
        return false;
    }
    let Ok(body) = serde_json::from_slice::<Value>(&response.body) else {
        return false;
    };
    parse_schema(shape, &body).is_ok_and(|validated| validated == body)
}

fn verify_member_mutations() -> (usize, usize) {
    let rows = vec![sample_row(500, 100, "active work")];
    let union = response_schema();
    let branches = union["oneOf"].as_array().expect("response oneOf branches");
    assert_eq!(branches.len(), 2);

    // 200 RunningReply: 6 top-level fields + 2 counts + 2 scanned = 10 member writes.
    let ((baseline_200, baseline_etag), trace_200) = emit(None, || {
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, None, None)
    });
    assert_eq!(trace_200.shapes, vec![RunningReply::schema()]);
    assert_eq!(
        trace_200.members,
        vec![
            "ok",
            "serverNowMs",
            "staleAfterMs",
            "runs",
            "counts",
            "live",
            "stale",
            "scanned",
            "runs",
            "replayed",
        ]
    );
    assert!(is_valid_etag(&baseline_etag));
    assert!(accepts_200(&baseline_200, &trace_200.shapes[0], &baseline_etag));
    let baseline_wire: Value = serde_json::from_slice(&baseline_200.body).unwrap();
    assert_eq!(
        branches
            .iter()
            .filter(|branch| parse_schema(branch, &baseline_wire).is_ok_and(|v| v == baseline_wire))
            .count(),
        1,
        "200 payload must match exactly one response branch"
    );

    let mut reply_mutations = 0;
    for (index, key) in trace_200.members.iter().enumerate() {
        for fault in [Fault::Omit, Fault::Rename, Fault::WrongType] {
            let ((mutated, mutated_etag), probe) = emit(Some(Change::Member(index, fault)), || {
                sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, None, None)
            });
            assert_eq!(probe.shapes, trace_200.shapes, "declaration changed on {key} {fault:?}");
            assert_ne!(
                mutated.body, baseline_200.body,
                "inactive mutation on running reply {index}:{key} {fault:?}"
            );
            assert!(
                !accepts_200(&mutated, &trace_200.shapes[0], &mutated_etag),
                "running reply mutation survived variant schema: {index}:{key} {fault:?}"
            );
            let wire: Value = serde_json::from_slice(&mutated.body).unwrap();
            assert!(
                !parse_schema(&union, &wire).is_ok_and(|v| v == wire),
                "running reply mutation survived union schema: {index}:{key} {fault:?}"
            );
            reply_mutations += 1;
        }
    }

    // 500 RunningFailure: ok, error, runs = 3 member writes.
    let (baseline_500, trace_500) = emit(None, || respond_running_failure("store unavailable"));
    assert_eq!(trace_500.shapes, vec![RunningFailure::schema()]);
    assert_eq!(trace_500.members, vec!["ok", "error", "runs"]);
    assert!(accepts_500(&baseline_500, &trace_500.shapes[0]));
    let failure_wire: Value = serde_json::from_slice(&baseline_500.body).unwrap();
    assert_eq!(
        branches
            .iter()
            .filter(|branch| parse_schema(branch, &failure_wire).is_ok_and(|v| v == failure_wire))
            .count(),
        1,
        "500 payload must match exactly one response branch"
    );

    let mut failure_mutations = 0;
    for (index, key) in trace_500.members.iter().enumerate() {
        for fault in [Fault::Omit, Fault::Rename, Fault::WrongType] {
            let (mutated, probe) = emit(Some(Change::Member(index, fault)), || {
                respond_running_failure("store unavailable")
            });
            assert_eq!(probe.shapes, trace_500.shapes, "declaration changed on failure {key} {fault:?}");
            assert_ne!(
                mutated.body, baseline_500.body,
                "inactive mutation on running failure {index}:{key} {fault:?}"
            );
            assert!(
                !accepts_500(&mutated, &trace_500.shapes[0]),
                "running failure mutation survived variant schema: {index}:{key} {fault:?}"
            );
            let wire: Value = serde_json::from_slice(&mutated.body).unwrap();
            assert!(
                !parse_schema(&union, &wire).is_ok_and(|v| v == wire),
                "running failure mutation survived union schema: {index}:{key} {fault:?}"
            );
            failure_mutations += 1;
        }
    }

    assert_eq!((reply_mutations, failure_mutations), (30, 9));
    (reply_mutations, failure_mutations)
}

fn verify_controls_and_transport_mutations() {
    let shape = RunningReply::schema();
    let empty: Vec<Value> = vec![];
    let (res_empty, etag_empty) =
        sample_running_response(1_700_000_000_000, 600_000, &empty, 0, 0, 0, 0, None, None);
    assert!(is_valid_etag(&etag_empty));
    assert!(accepts_200(&res_empty, &shape, &etag_empty));

    let rows = vec![sample_row(500, 100, "active work")];
    let (res_200, etag) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, None, None);
    assert!(is_valid_etag(&etag));
    assert_ne!(etag, etag_empty);
    assert!(accepts_200(&res_200, &shape, &etag));

    // Exact and whitespace-trimmed If-None-Match return 304 without body or content-type.
    let (res_304, etag_304) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, Some(&etag), None);
    assert_eq!(etag_304, etag);
    assert!(accepts_304(&res_304, &etag));

    let padded = format!("  {etag}\t");
    let (res_padded, _) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, Some(&padded), None);
    assert!(accepts_304(&res_padded, &etag));

    // Weak, mismatched, and blank validators never return 304.
    for candidate in [format!("W/{etag}"), "\"cvrw-00000000000000000000000000000000\"".into(), "   ".into()] {
        let (res, _) = sample_running_response(
            1_700_000_000_000,
            600_000,
            &rows,
            1,
            0,
            7,
            1,
            Some(&candidate),
            None,
        );
        assert!(accepts_200(&res, &shape, &etag), "validator {candidate} should yield 200");
    }

    // Clock-derived fields (serverNowMs, elapsedMs, lastEventAgeMs) do not change ETag.
    let later_rows = vec![sample_row(9_500, 9_100, "active work")];
    let (res_later_304, etag_later) = sample_running_response(
        1_700_000_009_000,
        600_000,
        &later_rows,
        1,
        0,
        7,
        1,
        Some(&etag),
        None,
    );
    assert_eq!(etag_later, etag);
    assert!(accepts_304(&res_later_304, &etag));

    // Non-clock changes (staleAfterMs, counts, scanned, row summary) must change ETag.
    let (_, etag_stale) =
        sample_running_response(1_700_000_000_000, 300_000, &rows, 1, 0, 7, 1, None, None);
    let (_, etag_counts) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 0, 1, 7, 1, None, None);
    let (_, etag_scanned) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 8, 1, None, None);
    let changed_rows = vec![sample_row(500, 100, "updated summary")];
    let (_, etag_summary) =
        sample_running_response(1_700_000_000_000, 600_000, &changed_rows, 1, 0, 7, 1, None, None);
    for other in [etag_stale, etag_counts, etag_scanned, etag_summary] {
        assert_ne!(other, etag);
    }

    // 200 transport mutations are detected.
    for change in [
        Change::Status(503),
        Change::DropHeader("cache-control"),
        Change::CorruptHeader("cache-control", "public, max-age=60"),
        Change::DropHeader("etag"),
        Change::CorruptHeader("etag", "\"wrong\""),
        Change::DropHeader("content-type"),
        Change::CorruptHeader("content-type", "text/plain"),
    ] {
        let ((mutated, _), _) = emit(Some(change), || {
            sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, None, None)
        });
        assert!(!accepts_200(&mutated, &shape, &etag), "200 transport fault survived: {change:?}");
    }

    // 304 transport mutations are detected.
    for change in [
        Change::Status(200),
        Change::DropHeader("cache-control"),
        Change::CorruptHeader("cache-control", "public"),
        Change::DropHeader("etag"),
        Change::CorruptHeader("etag", "\"wrong\""),
        Change::AddContentTypeOn304,
        Change::InjectBodyOn304,
    ] {
        let ((mutated, _), _) = emit(Some(change), || {
            sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, Some(&etag), None)
        });
        assert!(!accepts_304(&mutated, &etag), "304 transport fault survived: {change:?}");
    }

    // 500 transport mutations are detected.
    let fail_shape = RunningFailure::schema();
    for change in [
        Change::Status(200),
        Change::DropHeader("cache-control"),
        Change::CorruptHeader("cache-control", "public"),
        Change::DropHeader("content-type"),
    ] {
        let (mutated, _) = emit(Some(change), || respond_running_failure("boom"));
        assert!(!accepts_500(&mutated, &fail_shape), "500 transport fault survived: {change:?}");
    }
}

fn verify_compatibility_shadows_and_opacity() {
    // 1. Exact serialized key order matches the legacy json!({...}) wire layout byte-for-byte.
    let rows = vec![sample_row(500, 100, "active work")];
    let payload = running_payload(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1);
    let legacy = json!({
        "ok": true,
        "serverNowMs": 1_700_000_000_000_i64,
        "staleAfterMs": 600_000_i64,
        "runs": rows,
        "counts": {"live": 1, "stale": 0},
        "scanned": {"runs": 7, "replayed": 1},
    });
    let typed_wire = stringify_running(&payload, None);
    let legacy_wire = stringify_running(&legacy, None);
    assert_eq!(typed_wire, legacy_wire);
    assert_eq!(
        history::running_etag(&payload, &|v| stringify_running(v, None)),
        history::running_etag(&legacy, &|v| stringify_running(v, None))
    );

    // 2. Shadow strings survive typed payload construction, 200 encoding, and ETag/304.
    let handle = "\u{001f}fn3-opaque-running01".to_owned();
    let mut shadows = ShadowStrings::new();
    shadows.insert(handle.clone(), vec![0xD83D]);
    let shadow_rows = vec![sample_row(500, 100, &handle)];
    let (res_200, shadow_etag) = sample_running_response(
        1_700_000_000_000,
        600_000,
        &shadow_rows,
        1,
        0,
        1,
        1,
        None,
        Some(&shadows),
    );
    let body_text = String::from_utf8(res_200.body.clone()).unwrap();
    assert!(body_text.contains("\\ud83d"), "lone surrogate escape must be preserved");
    assert!(!body_text.contains("fn3-opaque-"), "shadow handle must never leak on the wire");
    assert_eq!(res_200.status, 200);
    assert_eq!(res_200.headers.get("cache-control").map(String::as_str), Some(NO_STORE));
    assert_eq!(res_200.headers.get("etag").map(String::as_str), Some(shadow_etag.as_str()));
    let (res_304, _) = sample_running_response(
        1_700_000_000_000,
        600_000,
        &shadow_rows,
        1,
        0,
        1,
        1,
        Some(&shadow_etag),
        Some(&shadows),
    );
    assert!(accepts_304(&res_304, &shadow_etag));

    // 3. Explicit opaque `runs` boundary: `runs` is an array of opaque `{}` items.
    let shape = RunningReply::schema();
    assert_eq!(shape["properties"]["runs"], json!({"type": "array", "items": {}}));
    let opaque_rows = vec![json!({"opaqueRow": true, "nested": [1, "x"]})];
    let (res_opaque, etag_opaque) = sample_running_response(
        1_700_000_000_000,
        600_000,
        &opaque_rows,
        0,
        0,
        1,
        1,
        None,
        None,
    );
    assert!(accepts_200(&res_opaque, &shape, &etag_opaque));
    let parsed: Value = serde_json::from_slice(&res_opaque.body).unwrap();
    assert_eq!(parsed["runs"], json!(opaque_rows));

    // 4. Observation compatibility: stripping `scanned` preserves the exact remaining payload and ETag.
    let mut observed = payload.clone();
    assert!(observed.as_object_mut().unwrap().shift_remove("scanned").is_some());
    let mut legacy_observed = legacy.clone();
    assert!(legacy_observed.as_object_mut().unwrap().shift_remove("scanned").is_some());
    assert_eq!(
        stringify_running(&observed, None),
        stringify_running(&legacy_observed, None)
    );
    assert_eq!(
        history::running_etag(&observed, &|v| stringify_running(v, None)),
        history::running_etag(&legacy_observed, &|v| stringify_running(v, None))
    );
}

fn verify_contract_derivation() {
    let op = (operation_contract().export)();
    let (kind, props, req) = wire_response_parts();
    assert_eq!(op["method"], "GET");
    assert_eq!(op["path"], RUNNING_PATH);
    assert_eq!(op["action"], "agent.run");
    assert_eq!(
        op["response"],
        json!({
            "type": kind,
            "properties": props,
            "required": req,
        })
    );
    assert_eq!(
        op["policy"],
        json!({
            "response": {"envelope": response_schema()},
            "unchanged": UNCHANGED,
            "errors": ["invalid_agent_protocol_response"],
            "limits": {"rows": {"value": null, "unit": "runs"}},
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "clientAttempt": {"value": 15000, "unit": "ms"}
            }
        })
    );
    // Both 200 and 500 bodies satisfy the public legacy wire response schema.
    let rows = vec![sample_row(500, 100, "active work")];
    let (res_200, _) =
        sample_running_response(1_700_000_000_000, 600_000, &rows, 1, 0, 7, 1, None, None);
    let body_200: Value = serde_json::from_slice(&res_200.body).unwrap();
    assert!(parse_schema(&op["response"], &body_200).is_ok());

    let res_500 = respond_running_failure("unavailable");
    let body_500: Value = serde_json::from_slice(&res_500.body).unwrap();
    assert!(parse_schema(&op["response"], &body_500).is_ok());
}

pub(super) fn verify() {
    verify_member_mutations();
    verify_controls_and_transport_mutations();
    verify_compatibility_shadows_and_opacity();
    verify_contract_derivation();
}

#[test]
fn rejects_omit_rename_and_type_mutations_for_every_running_field() {
    assert_eq!(verify_member_mutations(), (30, 9));
}

#[test]
fn control_200_304_etag_headers_and_transport_mutations() {
    verify_controls_and_transport_mutations();
}

#[test]
fn preserves_exact_key_order_shadow_strings_opaque_rows_and_observation() {
    verify_compatibility_shadows_and_opacity();
}

#[test]
fn operation_contract_derives_public_wire_schema_from_typed_replies() {
    verify_contract_derivation();
}
