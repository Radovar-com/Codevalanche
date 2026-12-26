use super::{diagnostic_structure, redact_structure, Answer, Collector, CONTROL_REDACTION};
use serde_json::{json, Value};

#[test]
fn frames_borrow_the_suffix_and_merge_interleaved_answers_once() {
    let mut answer = Answer::default();
    let first = "Țară";
    let next = "Țară 🌱";
    assert_eq!(answer.framed("a", first), first);
    answer.streamed("b", "Beta");
    let delta = answer.framed("a", next);
    assert_eq!(delta, " 🌱");
    assert_eq!(delta.as_ptr(), next[first.len()..].as_ptr());
    assert_eq!(answer.framed("a", next), "");
    assert_eq!(answer.framed("b", "Beta!"), "");
    assert_eq!(answer.framed("a", " +"), " +");
    assert_eq!(answer.framed("a", first), first);
    assert_eq!(answer.text(), "Țară 🌱 +Țară\n\nBeta!");
    answer.close(Some("Țară 🌱"));
    answer.streamed("a", "Alt text");
    assert_eq!(answer.framed("a", "conflict"), "");
    answer.close(Some("Ultimul"));
    assert_eq!(answer.text(), "Țară 🌱 +Țară\n\nBeta!\n\nAlt text\n\nUltimul");
}

#[test]
fn partial_or_combined_utf8_lines_with_unterminated_tail_keep_the_same_events() {
    let bytes = concat!(
        "\n \r\n",
        "{\"type\":\"system\",\"subtype\":\"init\",\"model\":\"m\"}\r\n",
        "{\"type\":\"assistant\",\"message\":{\"id\":\"a\",\"content\":[{\"type\":\"text\",\"text\":\"Țară 🌱\"}]}}\n",
        "{\"type\":\"assistant\",\"message\":{\"id\":\"a\",\"content\":[{\"type\":\"text\",\"text\":\"Țară 🌱!\"}]}}",
        "{\"type\":\"assistant\",\"message\":{\"id\":\"b\",\"content\":[{\"type\":\"text\",\"text\":\"Beta\"}]}}\n",
        "invalid\n{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"Beta\"}"
    );
    let run = |chunks: Vec<&str>| {
        let mut reader = Collector::with_clock(json!({}), || 42);
        for chunk in chunks {
            reader.ingest_stdout(chunk);
        }
        reader.finalize();
        assert_eq!(reader.answer.text(), "Țară 🌱!\n\nBeta");
        assert!(reader.malformed);
        (reader.snapshot(), reader.events)
    };
    let expected = run(vec![bytes]);
    assert_eq!(run(bytes.split_inclusive('\n').collect()), expected);
    let chars = bytes.char_indices().map(|(i, c)| &bytes[i..i + c.len_utf8()]).collect();
    assert_eq!(run(chars), expected);
    assert_eq!(run(vec![&bytes[..5], "", &bytes[5..]]), expected);
}

#[test]
fn nested_metadata_masks_secrets_and_keeps_non_secret_values() {
    let data = json!({"session_id":"abc","items":[{"x.Api-Key":"secret1","tokenX":"ordinary",
        "mixed_TOKEN":"secret2","credential":["ordinary"],"password":3,"cwd":{"name":"path"}},
        {"APIKEY":"abc","_password":"s","unicode_ș":"ordinary","Token":null}]});
    let masked = json!({"session_id":"abc","items":[{"x.Api-Key":"[REDACTED]","tokenX":"ordinary",
        "mixed_TOKEN":"[REDACTED]","credential":["ordinary"],"password":3,"cwd":{"name":"path"}},
        {"APIKEY":"[REDACTED]","_password":"[REDACTED]","unicode_ș":"ordinary","Token":null}]});
    assert_eq!(diagnostic_structure(&data), masked);
    assert_eq!(redact_structure(&data, false), masked);
    let mut control = masked;
    control["session_id"] = json!(CONTROL_REDACTION);
    control["items"][0]["cwd"] = json!(CONTROL_REDACTION);
    assert_eq!(redact_structure(&data, true), control);
}

#[test]
fn repeated_metadata_projection_is_stable() {
    let rows = Value::Array((0..32)
        .map(|id| json!({"id":id,"data":["safe",{"an_api_key":"private"}],"token":"secret"}))
        .collect());
    let expected = Value::Array((0..32)
        .map(|id| json!({"id":id,"data":["safe",{"an_api_key":"[REDACTED]"}],"token":"[REDACTED]"}))
        .collect());
    let start = std::time::Instant::now();
    for _ in 0..3 {
        assert_eq!(redact_structure(&rows, true), expected);
        assert_eq!(diagnostic_structure(&rows), expected);
    }
    eprintln!("metadata: 3 x 32 rows, 2 projections: {:?}", start.elapsed());
}

#[test]
fn separate_text_blocks_do_not_repeat_the_previous_answer() {
    let chunks: Vec<_> = (0..1024).map(|id| format!("/segment-{id:04}-țară/")).collect();
    let expected = chunks.concat();
    let start = std::time::Instant::now();
    for _ in 0..8 {
        let mut answer = Answer::default();
        for piece in &chunks {
            assert_eq!(answer.framed("a", piece), piece.as_str());
        }
        assert_eq!(answer.text(), expected);
    }
    eprintln!("8 x 1024 separate text blocks: {:?}", start.elapsed());
}

#[test]
fn managed_body_refusal_never_advertises_a_retry() {
    let mut collector = Collector::new(json!({"localEngine":{}}));
    collector.ingest_stdout(&format!("{}\n", json!({
        "type":"system","subtype":"api_retry","error_status":413,"attempt":1,"willRetry":true
    })));
    let frames = collector.take_transport_frames();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["permanent"], true);
    assert_eq!(frames[0]["code"], "request_too_large");
    assert!(collector.snapshot()["events"].as_array().unwrap().iter().any(|e|
        e["content"]["format"] == "codevalanche.harness_transport_error.v1"
        && e["content"]["retryable"] == false));
    let mut terminal = Collector::new(json!({"localEngine":{}}));
    terminal.ingest_stdout(&format!("{}\n", json!({
        "type":"result","subtype":"error_during_execution","is_error":true,
        "error":{"status":413,"code":"request_too_large","message":"Body too large"}
    })));
    assert_eq!(terminal.snapshot()["failure"], "request_too_large");
}
