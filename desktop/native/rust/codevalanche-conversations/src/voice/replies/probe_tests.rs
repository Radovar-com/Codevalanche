//! Synthetic wire values only. Faults are scoped to one serialization.
use super::*;
use codevalanche_projects::studio::history::parse_schema;
use std::cell::Cell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    Type,
}
thread_local! {
    static POS: Cell<usize> = const { Cell::new(0) };
    static CHANGE: Cell<Option<(usize, Fault)>> = const { Cell::new(None) };
    static STATUS: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn writing() -> Option<Fault> {
    let n = POS.get();
    POS.set(n + 1);
    CHANGE.get().filter(|(i, _)| *i == n).map(|(_, f)| f)
}
pub(super) fn status(actual: u16) -> u16 {
    if !STATUS.get() {
        actual
    } else if actual == 503 {
        200
    } else {
        503
    }
}
pub(super) fn accepts(shape: &Value, body: &Value) -> bool {
    parse_schema(shape, body).is_ok()
}

#[derive(Debug, PartialEq)]
struct Output {
    body: Value,
    status: Option<u16>,
}
fn http(response: crate::Result<Response>, cache: &str) -> Output {
    let response = response.unwrap();
    assert_eq!(response.headers.len(), 2);
    assert_eq!(response.headers["content-type"], "application/json");
    assert_eq!(response.headers["cache-control"], cache);
    Output {
        body: serde_json::from_slice(&response.body).unwrap(),
        status: Some(response.status),
    }
}

fn verify_message<T: Field>(
    expected: Value,
    code: Option<u16>,
    writer: impl Fn() -> Output,
) -> usize {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            CHANGE.set(None);
            STATUS.set(false);
        }
    }
    let _reset = Clear;
    let shape = T::schema();
    POS.set(0);
    let original = writer();
    let count = POS.get();
    assert!(count > 0);
    assert_eq!(original.body, expected);
    assert_eq!(original.status, code);
    assert!(
        accepts(&shape, &original.body),
        "{:?}",
        parse_schema(&shape, &original.body)
    );
    for n in 0..count {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            POS.set(0);
            CHANGE.set(Some((n, fault)));
            let changed = writer();
            assert_eq!(original.status, changed.status);
            assert_ne!(original.body, changed.body, "inactive {n} {fault:?}");
            // An optional field can be omitted on another branch. This case
            // supplied it, so the exact member set must survive as well.
            assert!(
                !accepts(&shape, &changed.body)
                    || matches!(fault, Fault::Omit) && keys(&changed.body) != keys(&original.body),
                "accepted {n} {fault:?} {changed:?}"
            );
            assert_eq!(shape, T::schema());
        }
    }
    CHANGE.set(None);
    if code.is_some() {
        STATUS.set(true);
        let changed = writer();
        assert_ne!(original.status, changed.status);
        assert_eq!(original.body, changed.body);
    }
    count * 3 + usize::from(code.is_some())
}

fn keys(v: &Value) -> Vec<&str> {
    match v {
        Value::Object(o) => o
            .iter()
            .flat_map(|(k, v)| std::iter::once(k.as_str()).chain(keys(v)))
            .collect(),
        Value::Array(a) => a.iter().flat_map(keys).collect(),
        _ => vec![],
    }
}

const SHORT: &str = "no-store";
const LONG: &str = "no-store, max-age=0";

macro_rules! check {
    ($owner:ident::$case:ident, $code:expr, $cache:expr, $body:expr) => {{
        let body = $body;
        verify_message::<$owner>(body.clone(), Some($code), || {
            http(
                $owner::$case(serde_json::from_value(body.clone()).unwrap()).send($code),
                $cache,
            )
        })
    }};
    ($owner:ident::$case:ident, $body:expr) => {{
        let body = $body;
        verify_message::<$owner>(body.clone(), None, || Output {
            body: $owner::$case(serde_json::from_value(body.clone()).unwrap()).wire(),
            status: None,
        })
    }};
}

#[test]
fn shell_writers() {
    let mut total = check!(
        ListVoices::Listed,
        json!({"ok":true,"voices":[
        {"id":"a","displayName":"A","language":"en","gender":"female"},
        {"id":"b","displayName":"B","language":"de","gender":"male"},
        {"id":"c","displayName":"C","language":"fr","gender":"unknown"}
    ],"defaultVoiceId":"b"})
    );
    total += check!(
        ListVoices::Listed,
        json!({"ok":true,"voices":[],"defaultVoiceId":""})
    );
    total += check!(
        Speak::Spoken,
        json!({"ok":true,"voiceId":"fallback","bytes":2,"wavBase64":"AQI="})
    );
    total += check!(
        Speak::Invalid,
        json!({"ok":false,"error":"voice_synthesis_request_invalid"})
    );
    for code in [
        "unauthorized_sender",
        "voice_synthesis_worker_failed",
        "voice_synthesis_unsupported_platform",
    ] {
        let failed = json!({"ok":false,"error":code});
        total += check!(ListVoices::Failed, failed.clone());
        total += check!(Speak::Failed, failed);
    }
    let refused = json!({"ok":false,"error":"voice_synthesis_unavailable","detail":"fixture"});
    total += check!(ListVoices::Unavailable, refused.clone());
    total += check!(Speak::Unavailable, refused);
    assert_eq!(total, 42 * 3);
}

#[test]
fn activity_writers() {
    let mut total = check!(Activity::Close, 200, LONG, json!({"ok":true}));
    total += check!(
        Activity::Focus,
        200,
        LONG,
        json!({"ok":true,"supported":false})
    );
    for p in [json!(null), json!(0.0), json!(1.0)] {
        total += check!(
            Activity::Analyze,
            200,
            LONG,
            json!({"ok":true,"sequence":17,"probability":p})
        );
    }
    total += check!(
        Activity::Silent,
        200,
        LONG,
        json!({"ok":true,"speechMs":0,"embedding":null})
    );
    let mut unit = vec![0.0_f32; codevalanche_voice::speaker::SPEAKER_DIMENSIONS];
    unit[0] = 1.0;
    total += check!(
        Activity::Print,
        200,
        LONG,
        json!({"ok":true,"speechMs":500,"level":0.5,"embedding":unit})
    );
    for status in [400, 403, 404, 409, 413, 429, 503] {
        total += check!(
            Activity::Failed,
            status,
            LONG,
            json!({"ok":false,"error":"fixture"})
        );
    }
    assert_eq!(total, 33 * 3 + 14);
}

#[test]
fn natural_writers() {
    let mut total = check!(
        SynthesisGet::Status,
        200,
        SHORT,
        json!({
            "ok":true,"state":"ready","downloadedBytes":8,"totalBytes":8,"error":null,
            "voices":crate::voice::catalog::voices()
        })
    );
    total += check!(
        SynthesisGet::Failed,
        503,
        SHORT,
        json!({"ok":false,"error":"fixture"})
    );
    for (state, code, bytes, error) in [
        ("missing", 200, 0, None),
        ("downloading", 202, 3, None),
        ("failed", 200, 2, Some("fixture")),
    ] {
        total += check!(
            SynthesisPost::Status,
            code,
            SHORT,
            json!({
                "ok":true,"state":state,"downloadedBytes":bytes,"totalBytes":8,"error":error,"voices":[]
            })
        );
    }
    total += check!(SynthesisPost::Warm, 200, SHORT, json!({"ok":true}));
    for status in [400, 409, 413, 429, 499, 503] {
        total += check!(
            SynthesisPost::Failed,
            status,
            SHORT,
            json!({"ok":false,"error":"fixture"})
        );
    }
    assert_eq!(total, 45 * 3 + 12);
    let wav = SynthesisPost::wav(vec![0, 255, 1]);
    assert_eq!(wav.status, 200);
    assert_eq!(wav.body, [0, 255, 1]);
    assert_eq!(wav.headers.len(), 3);
    assert_eq!(wav.headers["content-type"], "audio/wav");
    assert_eq!(wav.headers["content-length"], "3");
    assert_eq!(wav.headers["cache-control"], SHORT);
    STATUS.set(true);
    let changed = SynthesisPost::wav(wav.body.clone());
    STATUS.set(false);
    assert_eq!(changed.status, 503);
    assert_eq!(changed.headers, wav.headers);
    assert_eq!(changed.body, wav.body);
}

#[test]
fn dictation_writers() {
    let mut total = 0;
    for probe in [
        json!({"ok":true,"available":true,"engine":"provider","providerId":"groq","label":"A","destination":"groq","startsOnDemand":false}),
        json!({"ok":true,"available":true,"engine":"local","providerId":null,"label":"B","destination":"local","startsOnDemand":true}),
        json!({"ok":true,"available":false,"engine":null,"label":null,"destination":null,"reason":"fixture","reasonCode":null}),
    ] {
        let read = || {
            if probe["available"] == true {
                Availability::Yes(serde_json::from_value(probe.clone()).unwrap())
            } else {
                Availability::No(serde_json::from_value(probe.clone()).unwrap())
            }
        };
        total += verify_message::<TranscribeGet>(probe.clone(), Some(200), || {
            http(TranscribeGet::Probe(read()).send(200), LONG)
        });
        total += verify_message::<TranscribePost>(probe.clone(), Some(200), || {
            http(TranscribePost::Probe(read()).send(200), LONG)
        });
    }
    total += check!(
        TranscribePost::Warm,
        200,
        LONG,
        json!({"ok":true,"warm":true,"engine":"local"})
    );
    total += check!(
        TranscribePost::Cold,
        503,
        LONG,
        json!({"ok":false,"warm":false,"error":"fixture","reason":"no-engine"})
    );
    total += check!(
        TranscribePost::Words,
        200,
        LONG,
        json!({"ok":true,"text":"sample","detectedLanguage":null,"engine":"local"})
    );
    total += check!(
        TranscribePost::Words,
        200,
        LONG,
        json!({"ok":true,"text":"","detectedLanguage":null,"engine":"local","processingMs":0})
    );
    total += check!(
        TranscribePost::Words,
        200,
        LONG,
        json!({
            "ok":true,"text":"sample","detectedLanguage":"en","engine":"local",
            "detectedLanguageConfidence":0.5,"noSpeechProbability":0.25,"avgLogprob":-0.5,"processingMs":17
        })
    );
    for (status, reason) in [
        (400, "invalid-metadata"),
        (409, "interim-not-offered"),
        (429, "at-capacity"),
        (499, "cancelled"),
        (502, "empty"),
        (503, "no-engine"),
    ] {
        total += check!(
            TranscribePost::Failed,
            status,
            LONG,
            json!({"ok":false,"error":"fixture","reason":reason})
        );
    }
    total += check!(
        TranscribePost::Failed,
        413,
        LONG,
        json!({"ok":false,"error":"fixture"})
    );
    assert_eq!(total, 86 * 3 + 18);
}

#[test]
fn engine_writers() {
    let status = json!({
        "ok":true,"variants":[{"id":"a","label":"A","summary":"","repo":"","file":"","sizeBytes":8,
            "approximateSizeLabel":"8","sha256":null,"digestStatus":"uncaptured","languageNotes":"","speedNote":"","recommended":false}],
        "installed":[{"modelId":"a","sizeBytes":8,"installedAt":"2000-01-01T00:00:00Z"}],
        "jobs":[{"modelId":"b","phase":"absent","receivedBytes":2,"totalBytes":8,"percent":25,
            "bytesPerSecond":null,"etaSeconds":null,"error":null,"resumable":true}],
        "providerRouteAvailable":false,"localEngineResidency":"installed-stopped","selectedModelId":"a",
        "available":true,"engineLabel":"A","engineKind":"local","unavailableReason":null,"activeModelId":null,
        "unavailableCode":null,"destination":"local","localEngine":{"available":true,"label":"A","reason":null},
        "cloudKeys":{"groq":false,"openai":false}
    });
    let mut total = check!(EngineGet::Status, 200, LONG, status.clone());
    total += check!(EnginePost::Status, 200, LONG, status);
    total += check!(
        EnginePost::Method,
        405,
        LONG,
        json!({"ok":false,"error":"Method not allowed."})
    );
    for (code, reason) in [
        (400, "invalid-request"),
        (404, "not-installed"),
        (409, "engine-busy"),
        (503, "engine-unavailable"),
        (507, "insufficient-disk-space"),
        (500, "action-failed"),
    ] {
        total += check!(
            EnginePost::Failed,
            code,
            LONG,
            json!({"ok":false,"error":"fixture","reason":reason})
        );
    }
    assert_eq!(total, 110 * 3 + 9);
}

#[test]
fn dialogue_writers() {
    let mut total = 0;
    for body in [
        json!({"ok":true}),
        json!({"ok":true,"sessionId":"s","workspaceId":"w","parentConversationId":"p","conversationId":"c",
            "workspaceRoot":null,"selectedModelId":"m","modelChoice":{"connectionId":"a","driverId":"d",
                "modelId":"m","harnessId":"h","options":{"fixture":true}},"utteranceId":"u","prompt":"x","displayPrompt":"x"}),
        json!({"ok":true,"sessionId":"s","utteranceId":"u","replyId":null,"text":null}),
        json!({"ok":true,"sessionId":"s","utteranceId":"u","replyId":"r","text":"x","followUp":{"kind":"submit","text":"x"}}),
    ] {
        total += verify_message::<Dialogue>(body.clone(), Some(200), || {
            http(Dialogue::success(body.clone()).unwrap().send(200), SHORT)
        });
    }
    total += check!(
        Dialogue::Invalid,
        400,
        SHORT,
        json!({"ok":false,"error":"Invalid request body",
        "issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]})
    );
    total += check!(
        Dialogue::Failed,
        409,
        SHORT,
        json!({"ok":false,"error":"fixture"})
    );
    assert_eq!(total, 38 * 3 + 6);
}

#[test]
fn export_voice_replies() {
    use crate::routes::{RouteId, DEFINITIONS};
    macro_rules! route {
        ($id:ident, $method:literal, $owner:ident) => {{
            let route = DEFINITIONS.iter().find(|r| r.id == RouteId::$id).unwrap();
            assert!(route.methods.contains(&$method));
            json!({"method":$method,"path":route.path,"cache":$owner::CACHE,"response":$owner::schema()})
        }};
    }
    let mut export = json!({
        "voice_synthesis_list_voices":{"response":ListVoices::schema()},
        "voice_synthesis_speak":{"response":Speak::schema()},
        "Activity":route!(VoiceActivity,"POST",Activity),
        "Dialogue":route!(VoiceDialogue,"POST",Dialogue),
        "EngineGet":route!(VoiceEngine,"GET",EngineGet),
        "EnginePost":route!(VoiceEngine,"POST",EnginePost),
        "SynthesisGet":route!(VoiceSynthesis,"GET",SynthesisGet),
        "SynthesisPost":route!(VoiceSynthesis,"POST",SynthesisPost),
        "TranscribeGet":route!(VoiceTranscribe,"GET",TranscribeGet),
        "TranscribePost":route!(VoiceTranscribe,"POST",TranscribePost),
    });
    export["SynthesisPost"]["audio"] = json!(SynthesisPost::AUDIO);
    println!("\nCV_VOICE_REPLIES {export}");
}
