use super::*;
use crate::{http::runs::{action_reply::mutations::{probe_plain, verify_message}, service}, projection_legacy_strings::StringTable};

fn samples() -> Vec<AgentResponse> {
    let state = WireProjection::empty();
    let truth = json!({"truthMode":"durable"});
    let bundle = json!({"receipts":[]});
    let page = || Fragment::Page(r#"{"v":1,"events":[]}"#.into());
    let events = || Fragment::Events(r#"[{"seq":1}]"#.into());
    vec![
        refused(reads::BAD_CURSOR),
        refused(VERSION_ERROR),
        failed("q", "r", "after_seq_beyond_head"),
        success("q","r",&truth, Head::Partial,page(),None).unwrap(),
        success("q","r",&truth, Head::Control(json!({"lastSeq":1})),page(),Some(RunStatus::Finished)).unwrap(),
        success("q","r",&truth, Head::State(&state),events(),Some(RunStatus::Cancelled)).unwrap(),
        success("q","r",&truth, Head::Full(&state,&bundle),events(),Some(RunStatus::Failed)).unwrap(),
        success("q","r",&truth, Head::State(&state),page(),None).unwrap(),
    ]
}

#[test]
fn event_envelopes_keep_bytes_and_reject_writer_mutations() {
    let (actual, shapes, keys) = probe_plain(samples, None);
    let operation = (reads::contract::operation_contract().export)();
    let policy = &operation["policy"]["response"]["envelope"];
    let state = WireProjection::empty();
    let truth = json!({"truthMode":"durable"});
    let expected = [
        service::reply(400,json!({"ok":false,"error":"after_seq_invalid"}),true),
        service::reply(400,json!({"ok":false,"error":"page_version_unsupported","supportedPageVersions":[1]}),true),
        service::reply(200,json!({"requestId":"q","ok":false,"runId":"r","error":"after_seq_beyond_head"}),true),
        service::reply(200,json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":truth,"page":{"v":1,"events":[]}}),true),
        service::reply(200,json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":truth,"nativeTerminalOutcome":"succeeded","control":{"lastSeq":1},"page":{"v":1,"events":[]}}),true),
        encoded(200,json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":truth,"nativeTerminalOutcome":"stopped"}),Some(&state),&[("events",r#"[{"seq":1}]"#.into())],true).unwrap(),
        encoded(200,json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":truth,"codevalancheRun":{"receipts":[]},"nativeTerminalOutcome":"failed"}),Some(&state),&[("events",r#"[{"seq":1}]"#.into())],true).unwrap(),
        encoded(200,json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":truth}),Some(&state),&[("page",r#"{"v":1,"events":[]}"#.into())],true).unwrap(),
    ];
    assert_eq!(actual.len(), expected.len());
    for (i,(emitted,old)) in actual.iter().zip(expected).enumerate() {
        let branch = &policy[match i { 0|1 => "refused", 2 => "failed", _ => "success" }];
        assert_eq!(branch["body"], shapes[i]);
        assert_eq!(branch["status"], old.status);
        assert_eq!(emitted.status,old.status);
        assert_eq!(emitted.headers,old.headers);
        assert_eq!(emitted.body,old.body);
    }
    assert_eq!(keys.len(),34);
    assert_eq!(verify_message("runs.events",samples,34),110);
}

#[test]
fn unpaired_event_text_is_not_decoded_and_reencoded() {
    let raw = r#"[{"text":"\ud83d","id":"__fn3_http_fragment_0_0__"}]"#;
    let state = WireProjection::empty();
    let response = success("q","r",&json!({}),Head::State(&state),Fragment::Events(raw.into()),None).unwrap();
    let body = std::str::from_utf8(&response.body).unwrap();
    assert!(body.contains(raw));
    assert!(!body.contains('\u{fffd}'));
    assert!(StringTable::default().decode(body).is_ok());
}
