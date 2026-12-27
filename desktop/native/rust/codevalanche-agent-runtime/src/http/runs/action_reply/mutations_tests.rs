//! Intercept individual calls to SerializeMap in the real response writers.
//! This module is test-only. Probes are scoped to one thread and one emission.
use super::{state_schema, Receipt};
use crate::http::{response::AgentResponse, runs::{approve, cancel, question}};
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
    Status(usize),
    State(usize),
    Source(Source),
    Swap,
    RenameRequest,
    CrossId,
    Reordered,
}

#[derive(Default)]
struct Probe {
    change: Option<Change>,
    shapes: Vec<Value>,
    replacement: Option<Value>,
    members: Vec<(usize, &'static str)>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn begin<T: Receipt>(status: u16) -> u16 {
    ACTIVE.with_borrow_mut(|probe| {
        let Some(p) = probe else { return status };
        let index = p.shapes.len();
        p.shapes.push(T::schema());
        if matches!(p.change, Some(Change::Status(i)) if i == index) {
            if status == 503 { 200 } else { 503 }
        } else {
            status
        }
    })
}

pub(super) fn include_state() -> bool {
    ACTIVE.with_borrow(|probe| {
        let Some(p) = probe else { return true };
        !matches!(p.change, Some(Change::State(i)) if i + 1 == p.shapes.len())
    })
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let index = p.members.len();
        p.members.push((p.shapes.len() - 1, key));
        match p.change {
            Some(Change::Member(i, fault)) if i == index => Some(fault),
            _ => None,
        }
    })
}

type Writer = fn() -> Vec<AgentResponse>;

fn emit(writer: Writer, change: Option<Change>) -> (Vec<AgentResponse>, Probe) {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            ACTIVE.take();
        }
    }
    let replacement = matches!(change, Some(Change::Swap)).then(|| {
        serde_json::from_slice(&cancel::emission_samples()[1].body).unwrap()
    });
    assert!(ACTIVE.replace(Some(Probe { change, replacement, ..Default::default() })).is_none());
    let _reset = Clear;
    let replies = writer();
    let probe = ACTIVE.take().unwrap();
    assert_eq!(probe.shapes.len(), replies.len(), "untyped HTTP reply");
    (replies, probe)
}

// A historical reader can omit fields that the current producer must supply.
// The scenario selects its optional fields independently of the schema.
type Case = (u16, bool, &'static [&'static str], Option<&'static str>);

fn accepts(response: &AgentResponse, shape: &Value, case: Case) -> bool {
    let (status, with_state, supplied, request) = case;
    if response.status != status { return false; }
    let Ok(mut body) = serde_json::from_slice::<Value>(&response.body) else { return false };
    let Some(fields) = body.as_object_mut() else { return false };
    let state = fields.remove("state");
    if state.as_ref().is_some_and(|s| s["runId"] != "run_1") { return false; }
    if fields.get("requestId").and_then(Value::as_str) != request { return false; }
    for (name, id) in [("runId", "run_1"), ("nextRunId", "run_2"), ("stoppedRunId", "run_1")] {
        if fields.get(name).is_some_and(|actual| actual != id) { return false; }
    }
    if state.is_some() != with_state || state.is_some_and(|s| parse_schema(&state_schema(), &s).is_err()) {
        return false;
    }
    let required = shape["required"].as_array().unwrap();
    if fields.len() != required.len() + supplied.len() ||
        !supplied.iter().all(|key| fields.contains_key(*key)) {
        return false;
    }
    // A parser that silently drops an unrecognized member cannot certify it.
    parse_schema(shape, &body).is_ok_and(|validated| validated == body)
}

fn sample(name: &str, index: usize, mutation: &str, key: Option<&str>, response: &AgentResponse) {
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    let row = json!({
        "id":format!("runs.{name}"),"index":index,"mutation":mutation,
        "key":key,"status":response.status,"body":body
    });
    let marker = if name == "preflight" { "CV_PRESS_SAMPLE" } else { "CV_REPLY_SAMPLE" };
    println!("\n{marker} {row}");
}

fn exercise(name: &str, writer: Writer, cases: &[Case], policy: Value, count: usize, report: bool) -> usize {
    let (baseline, trace) = emit(writer, None);
    assert_eq!(baseline.len(), cases.len(), "{name}");
    assert_eq!(trace.members.len(), count, "{name} member writes");
    let mut changes = vec![];
    for (i, response) in baseline.iter().enumerate() {
        assert!(accepts(response, &trace.shapes[i], cases[i]), "{name} original {i}");
        if report { sample(name, i, "baseline", None, response); }
        let wire: Value = serde_json::from_slice(&response.body).unwrap();
        assert!(semantics(name, i, &wire), "{name} {i} meaning");
        for field in policy["required"].as_array().unwrap() {
            assert!(wire.get(field.as_str().unwrap()).is_some(), "{name} {i} required {field}");
        }
        if let Some(alternatives) = policy["oneOf"].as_array() {
            let matching = alternatives.iter().filter(|branch| parse_schema(branch, &wire).is_ok()).count();
            assert_eq!(matching, 1, "{name} {i} ambiguous");
        }
        assert!(parse_schema(&policy, &wire).is_ok(), "{name} reader {i}");
        for key in wire.as_object().unwrap().keys() {
            assert!(policy["properties"].get(key).is_some(), "{name} {i} missing {key}");
            assert!(parse_schema(&policy["properties"][key], &wire[key]).is_ok(),
                "{name} {i} property {key}");
        }
        changes.push((i, Change::Status(i)));
        if cases[i].1 { changes.push((i, Change::State(i))); }
    }
    for (index, &(i, _)) in trace.members.iter().enumerate() {
        for fault in [Fault::Rename, Fault::Omit, Fault::WrongType] {
            changes.push((i, Change::Member(index, fault)));
        }
    }
    for &(i, change) in &changes {
        let (actual, probe) = emit(writer, Some(change));
        assert_eq!(probe.shapes, trace.shapes, "{name} declaration changed");
        unchanged_elsewhere(&baseline, &actual, i);
        let before = &baseline[i];
        let after = &actual[i];
        assert!(before.status != after.status || before.body != after.body,
            "{name} {i} inactive {change:?}");
        assert!(!accepts(after, &trace.shapes[i], cases[i]), "{name} {i} survived {change:?}");
        if report {
            let (mutation, key) = match change {
                Change::Member(n, kind) => (match kind {
                    Fault::WrongType => "type", Fault::Omit => "omit", Fault::Rename => "rename",
                }, Some(trace.members[n].1)),
                Change::Status(_) => ("status", None),
                Change::State(_) => ("state", Some("state")),
                _ => unreachable!("dedicated fault"),
            };
            sample(name, i, mutation, key, after);
        }
    }
    changes.len()
}

pub(in crate::http::runs) fn verify(report: bool) -> [usize; 4] {
    targeted(report);
    let approve = exercise("approve", approve::emission_samples, &[
        (200, true, &[], Some("req_1")), (200, false, &[], None), (400, false, &[], None),
        (409, false, &[], Some("req_1")), (409, false, &[], None), (409, false, &[], None),
    ], approve::operation_contract().policy.response, 22, report);
    let question = exercise("question", question::emission_samples, &[
        (200, true, &[], Some("req_1")), (200, false, &[], None), (200, false, &[], Some("req_1")),
        (409, false, &["details"], Some("req_1")), (400, false, &["details"], Some("req_1")),
    ], question::operation_contract().policy.response, 24, report);
    let cancel = exercise("cancel", cancel::emission_samples, &[
        (200, true, &[], Some("req_1")), (200, true, &["stoppedRunId", "answerKept"], Some("req_1")),
        (200, false, &["error"], Some("req_1")),
    ], cancel::operation_contract().policy.response, 24, report);
    let preflight = exercise("preflight", cancel::preflight_samples, &[
        (400, false, &[], None), (400, false, &["issues"], None), (400, false, &["issues"], None),
        (200, false, &[], Some("press_1")), (200, false, &[], Some("req_1")),
    ], cancel::operation_contract().policy.response, 22, report);
    [approve, question, cancel, preflight]
}

#[test]
fn rejects_mutations_in_live_action_writers() {
    assert_eq!(verify(true), [73, 78, 77, 71]);
}

// Bind faults to the source expressions, before conversion into receipt
// types. Both candidate values have the same Rust type.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(in crate::http::runs) enum Source {
    CurrentAsNext,
    MessageAsCode,
    LostPauseError,
}

pub(in crate::http::runs) fn choose<T>(source: Source, actual: T, alternate: T) -> T {
    ACTIVE.with_borrow(|p| {
        let target = match source {
            Source::CurrentAsNext => 1,
            Source::MessageAsCode => 4,
            Source::LostPauseError => 2,
        };
        if p.as_ref().is_some_and(|p| p.shapes.len() == target &&
            matches!(p.change, Some(Change::Source(mode)) if mode == source)) {
            alternate
        } else {
            actual
        }
    })
}

// Exercise downstream envelope edits as well as SerializeMap itself.
pub(super) fn after_map(mut body: Value) -> Value {
    ACTIVE.with_borrow_mut(|probe| {
        let Some(p) = probe else { return body };
        let slot = if matches!(p.change, Some(Change::Swap)) { 2 } else { 1 };
        if p.shapes.len() != slot { return body; }
        match p.change {
            Some(Change::Swap) => p.replacement.take().unwrap(),
            Some(Change::Reordered) => {
                let mut fields: Vec<_> = body.as_object_mut().unwrap().iter()
                    .map(|(key, value)| (key.clone(), value.clone())).collect();
                fields.reverse();
                let reordered = Value::Object(fields.into_iter().collect());
                assert_ne!(serde_json::to_vec(&body).unwrap(), serde_json::to_vec(&reordered).unwrap());
                reordered
            }
            Some(Change::RenameRequest) => {
                let request = body.as_object_mut().unwrap().remove("requestId").unwrap();
                body["request"] = request;
                body
            }
            Some(Change::CrossId) => {
                body["runId"] = body["requestId"].clone();
                body
            }
            _ => body,
        }
    })
}

fn semantics(name: &str, index: usize, body: &Value) -> bool {
    match (name, index) {
        ("approve", 0) | ("question", 0) => {
            body["requestId"] == "req_1" && body["runId"] == "run_1" &&
                body["state"]["runId"] == body["runId"]
        }
        ("approve", 1) | ("question", 1) => {
            body["runId"] == "run_1" && body["nextRunId"] == "run_2" &&
                body["nextRunId"] != body["runId"]
        }
        ("preflight", 3) => body["requestId"] == "press_1",
        ("preflight", 4) => body["requestId"] == "req_1",
        ("question", 4) => body["error"] == "elicitation_content_invalid",
        ("cancel", 2) => body["queuePause"]["error"] == "queue failed" && body["error"] == "refused",
        _ => true,
    }
}

fn unchanged_elsewhere(before: &[AgentResponse], after: &[AgentResponse], selected: usize) {
    assert_eq!(before.len(), after.len());
    for (index, (a, b)) in before.iter().zip(after).enumerate() {
        assert_eq!(a.headers, b.headers);
        if index != selected {
            assert_eq!(a.status, b.status);
            assert_eq!(a.body, b.body, "unrelated response changed at {index}");
        }
    }
}

fn targeted(report: bool) {
    for writer in [approve::emission_samples as Writer, question::emission_samples, cancel::emission_samples] {
        let (original, trace) = emit(writer, None);
        let (mut reordered, probe) = emit(writer, Some(Change::Reordered));
        assert_eq!(trace.shapes, probe.shapes);
        let normalize = |row: &AgentResponse| serde_json::from_slice::<Value>(&row.body).unwrap();
        assert_eq!(normalize(&original[0]), normalize(&reordered[0]));
        let control: Case = (200, true, &[], Some("req_1"));
        assert!(accepts(&reordered[0], &trace.shapes[0], control));
        let pretty = serde_json::to_vec_pretty(&normalize(&reordered[0])).unwrap();
        assert_ne!(reordered[0].body, pretty);
        reordered[0].body = pretty;
        assert!(accepts(&reordered[0], &trace.shapes[0], control));
    }
    for (name, writer, index, change) in [
        ("approve", approve::emission_samples as Writer, 1, Change::Source(Source::CurrentAsNext)),
        ("question", question::emission_samples, 4, Change::Source(Source::MessageAsCode)),
        ("cancel", cancel::emission_samples, 2, Change::Source(Source::LostPauseError)),
        ("approve", approve::emission_samples, 0, Change::RenameRequest),
        ("approve", approve::emission_samples, 0, Change::CrossId),
        ("approve", approve::emission_samples, 1, Change::Swap),
    ] {
        let (original, trace) = emit(writer, None);
        let (changed, probe) = emit(writer, Some(change));
        assert_eq!(trace.shapes, probe.shapes, "{change:?}: declaration changed");
        unchanged_elsewhere(&original, &changed, index);
        assert_eq!(original[index].status, changed[index].status);
        let before: Value = serde_json::from_slice(&original[index].body).unwrap();
        let after: Value = serde_json::from_slice(&changed[index].body).unwrap();
        if report {
            let item = json!({
                "id":format!("runs.{name}"),"index":index,"mutation":format!("{change:?}"),
                "status":changed[index].status,"body":after
            });
            println!("\nCV_ALIAS_SAMPLE {item}");
        }
        assert_ne!(before, after, "{change:?}: not exercised");
        assert!(semantics(name, index, &before));
        if matches!(change, Change::Swap) {
            let stop: Value = serde_json::from_slice(&cancel::emission_samples()[1].body).unwrap();
            assert_eq!(after, stop);
            assert!(!accepts(&changed[index], &trace.shapes[index], (200, false, &[], None)));
        } else {
            assert!(!semantics(name, index, &after), "{change:?}: survived");
        }
    }
}

// Message probes use the same test-only interception as the three actions.
// The member index is the ordinal SerializeMap call, including nested fields.
// Status faults use the response index instead.
type Observed = (Vec<AgentResponse>, Vec<Value>, Vec<(usize, &'static str)>);

pub(in crate::http) fn probe_plain(writer: Writer, fault: Option<(usize, u8)>) -> Observed {
    let change = fault.map(|(index, mode)| match mode {
        0 => Change::Member(index, Fault::Rename),
        1 => Change::Member(index, Fault::Omit),
        2 => Change::Member(index, Fault::WrongType),
        3 => Change::Status(index),
        _ => panic!("unknown message fault {mode}"),
    });
    let (responses, trace) = emit(writer, change);
    (responses, trace.shapes, trace.members)
}

// Feed the TypeScript readers the bytes produced by the real serializers.
// Only synthetic fixtures call this helper. The regular declaration export
// must stay a single record, independent of this separate test selection.
pub(in crate::http) fn export_samples(id: &str, writers: &[Writer], expected: usize) {
    let mut offset = 0;
    let mut mutations = 0;
    for &writer in writers {
        let (original, shapes, keys) = probe_plain(writer, None);
        let print = |index: usize, fault: &str, member: usize, key: &str, row: &AgentResponse| {
            let item = json!({
                "id": id, "index": offset + index, "fault": fault,
                "member": member, "key": key, "status": row.status,
                "bodyText": std::str::from_utf8(&row.body).unwrap(),
            });
            println!("\nCV_MESSAGE_SAMPLE {item}");
        };
        for (index, row) in original.iter().enumerate() {
            print(index, "original", index, "", row);
        }
        // The event fragment has no status of its own.
        for (mode, fault) in ["rename", "omit", "type", "status"].iter().enumerate() {
            if mode == 3 && id == "runs.events" {
                continue;
            }
            let count = if mode == 3 { original.len() } else { keys.len() };
            for member in 0..count {
                let (index, key) = if mode == 3 { (member, "") } else { keys[member] };
                let (rows, declarations, _) = probe_plain(writer, Some((member, mode as u8)));
                assert_eq!(declarations, shapes);
                unchanged_elsewhere(&original, &rows, index);
                let changed = &rows[index];
                assert_ne!((changed.status, &changed.body), (original[index].status, &original[index].body));
                print(index, fault, member, key, changed);
                mutations += 1;
            }
        }
        offset += original.len();
    }
    assert!(offset > 0);
    assert_eq!(mutations, expected);
}

fn same_keys(before: &Value, after: &Value) -> bool {
    match (before, after) {
        (Value::Object(a), Value::Object(b)) => a.len() == b.len()
            && a.iter().all(|(k, v)| b.get(k).is_some_and(|other| same_keys(v, other))),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len()
            && a.iter().zip(b).all(|(x, y)| same_keys(x, y)),
        (Value::Object(_) | Value::Array(_), _) => false,
        _ => true,
    }
}

// Coverage of a supplied optional field is a property of the fixture.
// The schema still accepts its absence in other legitimate replies.
pub(in crate::http) fn verify_message(name: &str, writer: Writer, members: usize) -> usize {
    let (original, shapes, keys) = probe_plain(writer, None);
    assert!(!original.is_empty() && members > 0, "{name} missing emissions");
    assert_eq!(keys.len(), members, "{name} member count");
    let decode = |row: &AgentResponse| serde_json::from_slice::<Value>(&row.body).unwrap();
    let bodies: Vec<_> = original.iter().map(decode).collect();
    for (i, body) in bodies.iter().enumerate() {
        assert!(keys.iter().any(|&(row, _)| row == i), "{name} {i} unobserved");
        assert!(parse_schema(&shapes[i], body).is_ok(), "{name} {i} invalid original");
    }
    let mut total = 0;
    for mode in 0..=3 {
        let count = if mode == 3 { original.len() } else { members };
        for index in 0..count {
            let (changed, probe, _) = probe_plain(writer, Some((index, mode)));
            assert_eq!(shapes, probe, "{name} declaration changed");
            let i = if mode == 3 { index } else { keys[index].0 };
            unchanged_elsewhere(&original, &changed, i);
            let body = decode(&changed[i]);
            if mode == 3 {
                assert_ne!(original[i].status, changed[i].status, "{name} {i} status survived");
                assert_eq!(bodies[i], body, "{name} {i} body changed with status");
            } else {
                assert_eq!(original[i].status, changed[i].status);
                assert_ne!(bodies[i], body, "{name} {i} inactive member {index}/{mode}");
                let typed = parse_schema(&shapes[i], &body).is_ok();
                assert!(!typed || (mode != 2 && !same_keys(&bodies[i], &body)),
                    "{name} {i} member {index}/{mode} survived");
            }
            total += 1;
        }
    }
    total
}

mod integer_control {
    use super::{verify_message, AgentResponse, Receipt};
    use super::super::{receipt, Plain};
    receipt! {
        Count {
            rows: usize => "rows",
            total: u64 => "total",
        }
    }
    pub(in crate::http) enum Route {}
    impl Receipt for Count { type Route = Route; }
    impl Plain for Count {}
    type Output = super::super::Writer<Route>;
    fn samples() -> Vec<AgentResponse> {
        vec![
            Output::send_no_store(200, Count { rows: 17, total: 17 }),
            Output::send_cached(503, Count { rows: 0, total: 0 }),
        ]
    }

    #[test]
    fn integer_writer_distinguishes_503_and_cache_variants() {
        let responses = samples();
        assert_eq!(responses[0].headers["cache-control"], "no-store");
        assert_eq!(responses[1].headers["cache-control"], "no-store, max-age=0");
        assert_eq!(verify_message("integer", samples, 4), 14);
    }
}

// Negative compile check without reparsing Rust. If the wrong route also
// admits a receipt, the second impl makes the inferred marker ambiguous.
macro_rules! rejects {
    ($receipt:ty, $other:ty) => {{
        trait Candidate<Marker> { fn check() {} }
        impl<T> Candidate<()> for T {}
        impl<T: Receipt<Route = $other>> Candidate<u8> for T {}
        let _ = <$receipt as Candidate<_>>::check;
    }};
}

#[test]
fn action_receipts_do_not_cross_routes() {
    use super::{Approval, Question, Stop};
    rejects!(approve::Recorded<'static>, Question);
    rejects!(approve::Recorded<'static>, Stop);
    rejects!(question::QuestionSample, Approval);
    rejects!(question::QuestionSample, Stop);
    rejects!(cancel::CancelReceipt<'static>, Approval);
    rejects!(cancel::CancelReceipt<'static>, Question);
}
