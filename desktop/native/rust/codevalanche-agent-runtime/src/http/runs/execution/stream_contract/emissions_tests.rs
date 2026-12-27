use super::{operation_contract, AgentResponse, FinalResponse};
use crate::http::runs::{
    execution::{error_frame, stream_headers},
    listing::{live_contract, RunningWorkFrame},
    probe_plain,
};
use codevalanche_projects::studio::history::parse_schema;
use serde_json::{json, Value};

// Adapt a complete data frame to the HTTP probe without rewriting any bytes.
// A frame has no independent status. Only mutate the payload member writes.
fn samples() -> Vec<AgentResponse> {
    let a = json!({"runId":"a","origin":"conversation","status":"running","liveness":"live"});
    let b = json!({"runId":"b","origin":"automation","status":"running","liveness":"live"});
    let hint = json!({"tenantId":"t","userId":"u","revision":"one"});
    let frames = [
        RunningWorkFrame::snapshot_sse("boot", 4, &500.into(), &[a], Some(&hint)),
        RunningWorkFrame::delta_sse("boot", 5, &501.into(), &[&b], &["a"], Some(&["b"]), Some(&Value::Null)),
        error_frame("bad\nmessage"),
    ];
    frames.into_iter().map(|body| AgentResponse {
        status: RunningWorkFrame::STREAM_STATUS,
        headers: stream_headers(),
        body,
    }).collect()
}

fn split(frame: &AgentResponse) -> (&str, Value) {
    let raw = std::str::from_utf8(&frame.body).unwrap();
    let (name, data) = raw.strip_prefix("event: ").unwrap().strip_suffix("\n\n").unwrap()
        .split_once("\ndata: ").unwrap();
    assert!(!data.contains(['\n', '\r']));
    (name, serde_json::from_str(data).unwrap())
}

pub(super) fn verify() {
    let live = (live_contract::operation_contract().export)();
    let drive = (operation_contract().export)();
    let (original, shapes, keys) = probe_plain(samples, None);
    assert_eq!(live["policy"]["values"]["status"], 200);
    assert_eq!(original.len(), 3);
    assert_eq!(keys.len(), 6 + 8 + 1);
    let declarations = [&live["sse"], &live["sse"], &drive["sse"]];
    for (i, label) in ["snapshot", "delta", "error"].into_iter().enumerate() {
        let (name, body) = split(&original[i]);
        assert_eq!(name, label);
        let mut shape = shapes[i].clone();
        if name == "error" {
            shape.as_object_mut().unwrap().remove("additionalProperties");
        }
        assert_eq!(declarations[i][name], shape);
        assert!(parse_schema(&shape, &body).is_ok(), "{name}");
        assert_eq!(body.as_object().unwrap().len(), [6, 8, 1][i]);
        assert_eq!(keys.iter().filter(|(row, _)| *row == i).count(), [6, 8, 1][i]);
    }

    let mut total = 0;
    for (index, &(row, key)) in keys.iter().enumerate() {
        let (name, before) = split(&original[row]);
        for mode in 0..=2 {
            let (changed, probe, _) = probe_plain(samples, Some((index, mode)));
            assert_eq!(probe, shapes);
            for (i, other) in changed.iter().enumerate() {
                if i != row {
                    assert_eq!(other.body, original[i].body);
                }
            }
            let (event, after) = split(&changed[row]);
            assert_eq!(name, event);
            assert_ne!(before.get(key), after.get(key), "{name} {key} {mode} did not fire");
            // Optional members can be absent on other frames. Here the clock,
            // order and hint change (including a clear) must all reach the peer.
            let supplied = after.get(key);
            let accepted = parse_schema(&declarations[row][name], &after).is_ok()
                && supplied.is_some()
                && (key != "coordinatorSummaryHint" || supplied == before.get(key));
            assert!(!accepted, "{name} {key} {mode} survived");
            total += 1;
        }
    }
    assert_eq!(total, 45);
}

#[test]
fn rejects_live_and_execution_frame_mutations() {
    verify();
}

#[test]
fn preserves_legacy_final_bytes_and_falls_back_on_invalid_utf8() {
    let response = |body: Vec<u8>| FinalResponse(AgentResponse {
        status: 200, headers: Default::default(), body,
    }).encode();
    let wire = r#"{"requestId":"req","ok":true,"runId":"r","state":{"text":"\ud800"}}"#;
    assert_eq!(response(wire.as_bytes().to_vec()), format!("event: final_response\ndata: {wire}\n\n").into_bytes());
    assert_eq!(response(vec![0xff]), error_frame("agent_response_invalid"));
    assert_eq!(error_frame("bad\nmessage").as_slice(), b"event: error\ndata: {\"message\":\"bad\\nmessage\"}\n\n");
}

#[test]
fn studio_reads_native_sse_writes_and_detects_member_faults() {
    use std::{io::Write, path::Path, process::{Command, Stdio}};

    let (baseline, _, keys) = probe_plain(samples, None);
    let mut cases = Vec::new();
    for (index, &(row, key)) in keys.iter().enumerate() {
        for mode in 0..=2 {
            let (changed, _, _) = probe_plain(samples, Some((index, mode)));
            cases.push(json!([row, key, mode, std::str::from_utf8(&changed[row].body).unwrap()]));
        }
    }
    let frames: Vec<_> = baseline.iter().map(|r| std::str::from_utf8(&r.body).unwrap()).collect();
    let done = FinalResponse(AgentResponse::json(200, &json!({"requestId":"req","ok":true,"runId":"r"}))).encode();
    let done = std::str::from_utf8(&done).unwrap();
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/contracts/agent-sse-emission-peer.mts");
    let mut child = Command::new("node").arg(peer)
        .stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(json!([frames, cases, done]).to_string().as_bytes()).unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
}
