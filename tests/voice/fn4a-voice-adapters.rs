use codevalanche_voice::transcription::{
    prepare, transcribe, Decoding, HttpResponse, PreparedRequest, Request, Target, Transport,
    TransportFailure,
};
use serde_json::json;
use serde_json::Value;
use std::sync::atomic::AtomicBool;
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}
fn oracle(request: Value) -> Value {
    let mut child =
        Command::new(std::env::var_os("FN4A_NODE_EXE").map_or_else(
            || root().join("scratchpad/fn4a-tools/node-v24.18.1-win-x64/node.exe"),
            PathBuf::from,
        ))
            .arg("tests/voice/fn4a-voice-adapter-oracle.mts")
            .current_dir(root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

struct FixtureTransport {
    status: u16,
    body: Vec<u8>,
    captured: Option<PreparedRequest>,
}
impl Transport for FixtureTransport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        _cancelled: &AtomicBool,
    ) -> Result<HttpResponse, TransportFailure> {
        self.captured = Some(request.clone());
        Ok(HttpResponse {
            status: self.status,
            body: self.body.clone(),
        })
    }
}
fn target(base: &str) -> Target {
    Target {
        base_url: base.into(),
        model: "whisper-test".into(),
        api_key: None,
        label: "Fixture".into(),
        timeout_ms: None,
    }
}
fn input() -> Request {
    Request {
        wav: vec![82, 73, 70, 70],
        language_tag: None,
        vocabulary_hint: None,
        decoding: None,
    }
}

#[test]
fn loopback_language_detection_and_provider_decoding_fields_are_distinct() {
    let mut input = input();
    input.decoding = Some(Decoding {
        response_format: Some("verbose_json".into()),
        audio_ctx: Some(400.),
        temperature_increment: Some(0.),
    });
    let local = prepare(&target("http://127.1:12345/v1"), &input);
    assert_eq!(local.field("language"), Some("auto"));
    assert_eq!(local.field("audio_ctx"), Some("400"));
    assert_eq!(local.field("response_format"), Some("verbose_json"));
    let cloud = prepare(&target("https://speech.example.test/v1"), &input);
    assert_eq!(cloud.field("language"), None);
    assert_eq!(cloud.field("audio_ctx"), None);
    assert_eq!(cloud.field("response_format"), Some("json"));
}

#[test]
fn transcriber_preserves_unicode_text_language_order_and_error_categories() {
    let mut input = input();
    input.language_tag = Some("ro-RO".into());
    input.decoding = Some(Decoding {
        response_format: Some("verbose_json".into()),
        audio_ctx: None,
        temperature_increment: None,
    });
    let mut transport=FixtureTransport{status:200,body:serde_json::to_vec(&json!({"text":"  Știință și încredere.  ","language":"romanian","language_probabilities":{"ro":0.9,"en":0.9}})).unwrap(),captured:None};
    let result = transcribe(
        &mut transport,
        &target("http://localhost:12345/v1"),
        &input,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(result.text, "Știință și încredere.");
    assert_eq!(result.detected_language.as_deref(), Some("ro"));
    for (status, kind) in [
        (401, "unauthorized"),
        (403, "unauthorized"),
        (429, "rate-limited"),
        (503, "unavailable"),
        (400, "rejected"),
    ] {
        transport.status = status;
        let error = transcribe(
            &mut transport,
            &target("http://localhost/v1"),
            &input,
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert_eq!(error.kind, kind);
        assert_eq!(error.status, Some(status));
    }
    transport.status = 200;
    transport.body = b"{}".to_vec();
    assert_eq!(
        transcribe(
            &mut transport,
            &target("http://localhost/v1"),
            &input,
            &AtomicBool::new(false)
        )
        .unwrap_err()
        .kind,
        "empty"
    );
}

#[test]
fn actual_ts_multipart_bytes_and_transcripts_match_through_injected_transport() {
    for base in [
        "http://127.1:12345/v1",
        "http://[0:0:0:0:0:0:0:1]:12345/v1",
        "https://speech.example.test/v1",
    ] {
        for (status, body) in [
            (
                200,
                r#"{"text":"  Știință și încredere.  ","language":"romanian","language_probabilities":{"ro":0.9,"en":0.9}}"#,
            ),
            (401, "{}"),
            (429, "{}"),
            (503, "{}"),
            (400, "{}"),
            (200, "broken json"),
            (
                200,
                r#"{"text":"Keep valid text","language":"ro","language_probabilities":{"en":1e999,"ro":0.8}}"#,
            ),
            (200, "\u{feff}{\"text\":\"BOM text\",\"language\":\"en\"}"),
        ] {
            let mut target = target(base);
            target.api_key = Some("fixture-key".into());
            let mut input = input();
            input.vocabulary_hint = Some("Ștefan\nline2\rline3\r\nline4".into());
            input.decoding = Some(Decoding {
                response_format: Some("verbose_json".into()),
                audio_ctx: Some(400.),
                temperature_increment: Some(1e-7),
            });
            let want = oracle(
                json!({"op":"transcribe","target":target,"input":input,"status":status,"responseBody":body}),
            );
            let prepared = prepare(&target, &input);
            let boundary = want["captured"]["boundary"].as_str().unwrap();
            assert_eq!(
                json!(prepared.encode_multipart(boundary).unwrap()),
                want["captured"]["body"],
                "multipart encoding {base}"
            );
            let mut transport = FixtureTransport {
                status,
                body: body.as_bytes().to_vec(),
                captured: None,
            };
            let actual = transcribe(&mut transport, &target, &input, &AtomicBool::new(false));
            match actual {
                Ok(value) => {
                    assert_eq!(want["ok"], true);
                    assert_eq!(json!(value), want["result"])
                }
                Err(error) => {
                    assert_eq!(want["ok"], false);
                    assert_eq!(json!(error), want["error"])
                }
            }
        }
    }
}

#[test]
fn ignored_response_metadata_with_lone_surrogate_does_not_discard_a_valid_transcript() {
    let target = target("http://localhost:12345/v1");
    let input = input();
    let body = r#"{"text":"Keep valid text","language":"en","metadata":"\ud800"}"#;
    let expected = oracle(
        json!({"op":"transcribe","target":target,"input":input,"status":200,"responseBody":body}),
    );
    assert_eq!(expected["ok"], true);
    let mut transport = FixtureTransport {
        status: 200,
        body: body.as_bytes().to_vec(),
        captured: None,
    };
    let transcript = transcribe(&mut transport, &target, &input, &AtomicBool::new(false)).unwrap();
    assert_eq!(json!(transcript), expected["result"]);
}

#[test]
fn ignored_low_surrogate_and_deep_metadata_match_fetch_json_without_materialization() {
    let target = target("http://localhost:12345/v1");
    let input = input();
    let bodies = [
        r#"{"text":"Keep valid text","language":"en","metadata":"\udc00"}"#.to_owned(),
        format!(
            "{{\"text\":\"Keep valid text\",\"language\":\"en\",\"metadata\":{}0{}}}",
            "[".repeat(130),
            "]".repeat(130)
        ),
    ];
    for body in bodies {
        let expected = oracle(
            json!({"op":"transcribe","target":target,"input":input,"status":200,"responseBody":body}),
        );
        assert_eq!(expected["ok"], true);
        let mut transport = FixtureTransport {
            status: 200,
            body: body.as_bytes().to_vec(),
            captured: None,
        };
        assert_eq!(
            json!(transcribe(&mut transport, &target, &input, &AtomicBool::new(false)).unwrap()),
            expected["result"]
        );
    }
}
