use codevalanche_conversations::{
    http::{Request, Response},
    voice::{self, VoiceAuthorization, VoiceConfig, VoiceHost, VoiceOwners},
    Context, Error, ProjectsContext, Result,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};
#[test]
fn media_focus_accepts_only_a_session_and_its_lifetime() {
    let id = "39b51a64-0946-483b-89a8-88e0b3e44969";
    for active in [true, false] {
        let input = json!({"action":"mediaFocus","sessionId":id,"active":active});
        assert_eq!(voice::parse_activity(&input), input);
        for extra in ["level", "pid", "player", "command", "audioBase64"] {
            let mut bad = input.clone();
            bad[extra] = json!(1);
            assert!(voice::parse_activity(&bad).is_null());
        }
    }
    assert!(voice::parse_activity(&json!({"action":"mediaFocus","sessionId":id,"active":1})).is_null());
    assert!(voice::parse_activity(&json!({"action":"mediaFocus","sessionId":"x","active":true})).is_null());
}

fn fixture() -> (tempfile::TempDir, Context, VoiceConfig) {
    let parent = PathBuf::from(
        std::env::var_os("FN4_TEST_ROOT").expect("set FN4_TEST_ROOT to generated FN4 profiles"),
    );
    assert!(parent.is_absolute());
    fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = Context {
        projects: ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "voice-tenant".into(),
            owner_id: "voice-user".into(),
            now: "2026-10-29T04:00:00.000Z".into(),
            authorization: None,
        },
        ids: Arc::new(|| "00000000-0000-4000-8000-000000000001".into()),
    };
    let config = VoiceConfig::for_profile(
        temp.path().join("voice-profile"),
        temp.path().join("missing-ort.dll"),
    );
    (temp, ctx, config)
}
struct Authorizer {
    allow: bool,
    calls: AtomicUsize,
}
impl VoiceAuthorization for Authorizer {
    fn authorize(&self, _ctx: &Context, _action: &str) -> Result<()> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.allow {
            Ok(())
        } else {
            Err(Error::new(403, "", "Voice access denied."))
        }
    }
}
fn call(
    host: &VoiceHost,
    ctx: &Context,
    method: &str,
    path: &str,
    body: &[u8],
    auth: &dyn VoiceAuthorization,
) -> Result<Response> {
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    host.handle(
        ctx,
        &Request {
            method,
            path,
            query: &query,
            headers: &headers,
            body,
        },
        &AtomicBool::new(false),
        &VoiceOwners {
            authorization: auth,
            cloud: None,
            dialogue: None,
        },
    )
}
#[test]
fn status_never_creates_profile_loads_models_or_bypasses_authorization() {
    let (_temp, ctx, config) = fixture();
    let profile = config.profile_root.clone();
    let host = VoiceHost::new(config).unwrap();
    assert!(!profile.exists());
    let denied = Authorizer {
        allow: false,
        calls: AtomicUsize::new(0),
    };
    assert_eq!(
        call(
            &host,
            &ctx,
            "GET",
            "/api/codevalanche-desktop/voice/engine",
            b"",
            &denied
        )
        .unwrap_err()
        .status,
        403
    );
    assert!(!profile.exists());
    let allowed = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let response = call(
        &host,
        &ctx,
        "GET",
        "/api/codevalanche-desktop/voice/engine",
        b"",
        &allowed,
    )
    .unwrap();
    assert_eq!(response.status, 200);
    let status: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(status["localEngineResidency"], "not-installed");
    assert_eq!(status["activeModelId"], Value::Null);
    assert!(!profile.exists());
    assert_eq!(host.resident_sessions(), 0);
    assert_eq!(allowed.calls.load(Ordering::SeqCst), 1);
}
fn stalled_endpoint() -> (
    String,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Receiver<bool>,
    std::thread::JoinHandle<()>,
) {
    use std::io::{BufRead, Read, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (started_tx, started) = std::sync::mpsc::channel();
    let (closed_tx, closed) = std::sync::mpsc::channel();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(3)))
            .unwrap();
        let mut reader = std::io::BufReader::new(socket);
        let mut length = 0;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse::<usize>().unwrap();
                }
            }
        }
        assert!(length < 2 * 1024 * 1024);
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        let mut socket = reader.into_inner();
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n{").unwrap();
        socket.flush().unwrap();
        started_tx.send(()).unwrap();
        let mut byte = [0];
        // A client that leaves with part of the answer unread closes with a reset. A wait that runs out is not a close.
        let closed = match socket.read(&mut byte) {
            Ok(read) => read == 0,
            Err(error) => matches!(error.kind(), std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted),
        };
        let _ = closed_tx.send(closed);
    });
    (format!("http://{address}/v1"), started, closed, server)
}
/// The route admits two transcriptions at a time, process-wide: the tests that reach a speech engine take turns, so
/// that none is answered "at capacity" because of another.
static TRANSCRIBING: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// A speech engine on this computer that answers `reply` to each of `count` requests and hands over what it was sent.
fn answering_endpoint(reply: &'static str, count: usize) -> (String, std::sync::mpsc::Receiver<String>, std::thread::JoinHandle<()>) {
    use std::io::{BufRead, Read, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (sent_tx, sent) = std::sync::mpsc::channel();
    let server = std::thread::spawn(move || {
        for _ in 0..count {
            let (socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            let mut reader = std::io::BufReader::new(socket);
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse::<usize>().unwrap();
                    }
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            sent_tx.send(String::from_utf8_lossy(&body).into_owned()).unwrap();
            let mut socket = reader.into_inner();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).as_bytes()).unwrap();
            socket.flush().unwrap();
        }
    });
    (format!("http://{address}/v1"), sent, server)
}
// THE OPTIONS THE PAGE SENDS REACH THE ENGINE, AND THE LANGUAGE COMES BACK WITH ITS SCORE (11 Nov 2026). Since
// transcription moved here, every request was built with no decoding options and a fixed vocabulary, and the reply
// carried no language at all: live dictation's fast previews, its context and its one language question were
// silently dropped, and "how sure" was never said, which the page read as "sure".
#[test]
fn the_pages_transcription_options_reach_the_engine_and_the_language_returns_with_its_score() {
    use base64::Engine;
    let _turn = TRANSCRIBING.lock().unwrap_or_else(|poison| poison.into_inner());
    let (_temp, ctx, mut config) = fixture();
    let (url, sent, server) = answering_endpoint(
        r#"{"text":" bun\u0103 ziua ","language":"romanian","language_probabilities":{"en":0.2,"ro":0.7,"it":0.1}}"#,
        3,
    );
    config.operator_target = Some(codevalanche_voice::transcription::Target {
        base_url: url,
        model: "whisper-1".into(),
        api_key: None,
        label: "Fixture".into(),
        timeout_ms: Some(5000),
    });
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let mut wav = vec![0u8; 684];
    wav[..4].copy_from_slice(b"RIFF");
    wav[8..12].copy_from_slice(b"WAVE");
    let content = base64::engine::general_purpose::STANDARD.encode(wav);
    let ask = |extra: Value| -> (u16, Value) {
        let mut body = json!({"action":"transcribe","route":"local","fallback":false,"modelId":"fixture-model","durationMs":5000,"contentBase64":content});
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        let reply = call(&host, &ctx, "POST", "/api/codevalanche-desktop/voice/transcribe", &serde_json::to_vec(&body).unwrap(), &auth).unwrap();
        (reply.status, serde_json::from_slice(&reply.body).unwrap())
    };
    let field = |sent: &str, name: &str| -> Option<String> {
        let marker = format!("name=\"{name}\"\r\n\r\n");
        sent.find(&marker).map(|at| sent[at + marker.len()..].split("\r\n").next().unwrap().to_owned())
    };
    const VOCABULARY: &str = "Codevalanche, commit, pull request, merge, deploy, staging, endpoint, repository, branch, TypeScript, API, workspace, refactor";

    // The one request of a live dictation that asks which language was heard: a settled phrase, with the words
    // said before it as context.
    let (status, reply) = ask(json!({"purpose":"final","detectLanguage":"1","decode":"full","contextPrompt":"  am spus\ndeja  "}));
    let upstream = sent.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    assert_eq!(status, 200, "{reply}");
    assert_eq!(field(&upstream, "response_format").as_deref(), Some("verbose_json"));
    assert_eq!(field(&upstream, "language").as_deref(), Some("auto"));
    assert_eq!(field(&upstream, "prompt"), Some(format!("{VOCABULARY}. am spus deja")));
    assert_eq!(field(&upstream, "audio_ctx"), None, "a settled phrase gets the full encoder");
    assert_eq!(field(&upstream, "temperature_inc"), None, "and whisper's own fallback");
    assert_eq!(reply["text"], "bun\u{103} ziua");
    assert_eq!(reply["detectedLanguage"], "ro");
    assert_eq!(reply["detectedLanguageConfidence"], 0.7);
    assert!(reply["processingMs"].is_u64());

    // A fast preview: the clip-sized encoder, no silent re-decodes, the plain reply; so no language, and no score.
    let (status, reply) = ask(json!({"purpose":"interim","reducedContext":"1","languageTag":"ro-RO"}));
    let upstream = sent.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    assert_eq!(status, 200, "{reply}");
    assert_eq!(field(&upstream, "response_format").as_deref(), Some("json"));
    assert_eq!(field(&upstream, "audio_ctx").as_deref(), Some("500"));
    assert_eq!((field(&upstream, "temperature").as_deref(), field(&upstream, "temperature_inc").as_deref()), (Some("0"), Some("0")));
    assert_eq!(field(&upstream, "language").as_deref(), Some("ro"));
    assert_eq!(field(&upstream, "prompt"), Some(format!("{VOCABULARY}.")));
    assert!(reply.get("detectedLanguageConfidence").is_none(), "an engine that did not say how sure it is has said nothing: {reply}");

    // A batch clip (hands-free, the phone) sends none of these fields and is asked for exactly as before.
    let (status, reply) = ask(json!({}));
    let upstream = sent.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    assert_eq!(status, 200, "{reply}");
    assert_eq!(field(&upstream, "response_format").as_deref(), Some("json"));
    assert_eq!((field(&upstream, "audio_ctx"), field(&upstream, "temperature_inc")), (None, None));
    assert_eq!(field(&upstream, "prompt"), Some(format!("{VOCABULARY}.")));
    assert_eq!(reply.as_object().unwrap().keys().map(String::as_str).collect::<std::collections::BTreeSet<_>>(), ["detectedLanguage", "engine", "ok", "text"].into());
    server.join().unwrap();
    host.dispose().unwrap();
}
fn clip() -> Vec<u8> {
    use base64::Engine;
    let mut wav = vec![0u8; 684];
    wav[..4].copy_from_slice(b"RIFF");
    wav[8..12].copy_from_slice(b"WAVE");
    serde_json::to_vec(&json!({"action":"transcribe","route":"local","fallback":false,"modelId":"fixture-model","durationMs":600,"contentBase64":base64::engine::general_purpose::STANDARD.encode(wav)})).unwrap()
}
#[test]
fn caller_cancellation_closes_a_partial_upstream_body_before_returning_499() {
    let _turn = TRANSCRIBING.lock().unwrap_or_else(|poison| poison.into_inner());
    let (_temp, ctx, mut config) = fixture();
    let (url, started, closed, server) = stalled_endpoint();
    config.operator_target = Some(codevalanche_voice::transcription::Target {
        base_url: url,
        model: "whisper-1".into(),
        api_key: None,
        label: "Fixture".into(),
        timeout_ms: Some(5000),
    });
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let signal = AtomicBool::new(false);
    let body = clip();
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    std::thread::scope(|scope| {
        let work = scope.spawn(|| {
            host.handle(
                &ctx,
                &Request {
                    method: "POST",
                    path: "/api/codevalanche-desktop/voice/transcribe",
                    query: &query,
                    headers: &headers,
                    body: &body,
                },
                &signal,
                &VoiceOwners {
                    authorization: &auth,
                    cloud: None,
                    dialogue: None,
                },
            )
        });
        started
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let now = std::time::Instant::now();
        signal.store(true, Ordering::Release);
        let response = work.join().unwrap().unwrap();
        assert_eq!(response.status, 499);
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap()["reason"],
            "cancelled"
        );
        assert!(
            closed
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap(),
            "upstream socket must close"
        );
        assert!(now.elapsed() < std::time::Duration::from_secs(2));
    });
    server.join().unwrap();
}
#[test]
fn upstream_deadline_covers_the_entire_response_body_lifetime() {
    let _turn = TRANSCRIBING.lock().unwrap_or_else(|poison| poison.into_inner());
    let (_temp, ctx, mut config) = fixture();
    let (url, started, closed, server) = stalled_endpoint();
    config.operator_target = Some(codevalanche_voice::transcription::Target {
        base_url: url,
        model: "whisper-1".into(),
        api_key: None,
        label: "Fixture".into(),
        // Long enough for a busy machine to send the whole request before it ends.
        timeout_ms: Some(500),
    });
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let body = clip();
    let now = std::time::Instant::now();
    let response = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/transcribe",
        &body,
        &auth,
    )
    .unwrap();
    started
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap();
    assert_eq!(response.status, 502);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["error"],
        "Transcription timed out."
    );
    assert!(closed
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap());
    assert!(now.elapsed() < std::time::Duration::from_secs(2));
    server.join().unwrap();
}
fn real_models(config: &mut VoiceConfig) {
    config.natural_root = PathBuf::from(
        std::env::var_os("FN4_VOICE_ASSETS")
            .expect("set FN4_VOICE_ASSETS to the generated pinned ONNX fixture"),
    );
    config.ort_library = PathBuf::from(
        std::env::var_os("FN4_ORT_LIBRARY")
            .expect("set FN4_ORT_LIBRARY to the official native runtime"),
    );
    assert!(config.natural_root.is_absolute() && config.ort_library.is_absolute());
    // The folder may be the voice the installer carries instead of the downloaded one.
    let installer = voice::catalog::bundled_assets();
    let is_installer = installer.iter().all(|asset| {
        fs::metadata(config.natural_root.join(&asset.relative_path)).is_ok_and(|file| file.len() == asset.bytes)
    });
    if is_installer {
        config.natural_assets = installer;
    }
}
/// The level of the speech itself (20 ms pieces above -45 dBFS) and the highest peak, in dBFS.
fn speech_and_peak_level(wav: &[u8]) -> (f64, f64) {
    let samples: Vec<f64> = wav[44..].chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]]) as f64 / 32768.).collect();
    let power = |piece: &[f64]| piece.iter().map(|v| v * v).sum::<f64>() / piece.len() as f64;
    let spoken: Vec<f64> = samples.chunks_exact(882).map(power).filter(|p| 10. * p.log10() > -45.).collect();
    assert!(!spoken.is_empty(), "the sentence is silent");
    let peak = samples.iter().fold(0f64, |peak, v| peak.max(v.abs()));
    (10. * (spoken.iter().sum::<f64>() / spoken.len() as f64).log10(), 20. * peak.log10())
}
#[test]
fn the_real_natural_voice_speaks_as_loud_as_the_voices_of_windows() {
    use codevalanche_voice::{
        runtime::OrtRuntime,
        synthesis::{SynthesisRuntime, VoiceId},
    };
    let (_temp, _ctx, mut config) = fixture();
    real_models(&mut config);
    let ort = OrtRuntime::load(&config.ort_library).unwrap();
    let mut voice = SynthesisRuntime::load(&ort, &config.natural_root, 4).unwrap();
    for who in [VoiceId::Female, VoiceId::Male] {
        let levels: Vec<(f64, f64)> = [
            "The build is finished and every test passed.",
            "I noticed the app starts slowly, especially in the morning.",
            "Before you change anything, check whether a test already exists.",
        ]
        .iter()
        .map(|text| speech_and_peak_level(&voice.synthesize(text, who, 1., &AtomicBool::new(false)).unwrap()))
        .collect();
        for &(speech, peak) in &levels {
            assert!((-21. ..=-15.).contains(&speech) && peak <= -0.9, "{who:?}: {levels:?}");
        }
    }
}
#[test]
fn real_neural_streams_enforce_actor_limit_sequence_close_and_thirty_second_idle() {
    use base64::Engine;
    use std::sync::atomic::AtomicI64;
    let (_temp, ctx, mut config) = fixture();
    real_models(&mut config);
    let now = Arc::new(AtomicI64::new(0));
    let clock = now.clone();
    config.clock = Arc::new(move || clock.load(Ordering::Acquire));
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let analyze = |id: usize, sequence: u64, actor: &Context| {
        call(&host,actor,"POST","/api/codevalanche-desktop/voice/activity",&serde_json::to_vec(&json!({"action":"analyze","sessionId":format!("00000000-0000-4000-8000-{id:012}"),"sequence":sequence,"audioBase64":base64::engine::general_purpose::STANDARD.encode([0u8;640])})).unwrap(),&auth).unwrap()
    };
    for id in 1..=4 {
        let reply = analyze(id, 0, &ctx);
        assert_eq!(reply.status, 200);
        assert!(serde_json::from_slice::<Value>(&reply.body).unwrap()["probability"].is_null());
    }
    assert_eq!(host.resident_sessions(), 4);
    assert_eq!(analyze(5, 0, &ctx).status, 429);
    let mut other = ctx.clone();
    other.projects.owner_id = "other-actor".into();
    assert_eq!(analyze(1, 1, &other).status, 403);
    assert_eq!(analyze(1, 2, &ctx).status, 409);
    assert_eq!(analyze(1, 1, &ctx).status, 200);
    let close = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/activity",
        br#"{"action":"close","sessionId":"00000000-0000-4000-8000-000000000001"}"#,
        &auth,
    )
    .unwrap();
    assert_eq!(close.status, 200);
    assert_eq!(host.resident_sessions(), 3);
    assert_eq!(analyze(1, 1, &ctx).status, 409);
    now.store(30001, Ordering::Release);
    host.sweep_idle();
    assert_eq!(host.resident_sessions(), 0);
    assert_eq!(analyze(1, 0, &ctx).status, 200);
    host.dispose().unwrap();
    assert_eq!(host.resident_sessions(), 0);
}
// Owner, 11 Nov 2026: "if there is music in the background, the voices in the music should be ignored; if other
// people are talking in the background, they should not get mixed in". The stream keeps what it heard and says whose
// voice the last seconds were. Proven on the real engine with the app's own two voices: the woman across two
// sentences stays one voice, the man is another, and asking never disturbs the listening.
#[test]
fn real_voiceprints_tell_the_voice_that_spoke_from_another_one() {
    use base64::Engine;
    use codevalanche_voice::{
        audio::{encode_pcm16, resample},
        runtime::OrtRuntime,
        synthesis::{SynthesisRuntime, VoiceId},
    };
    let (temp, ctx, mut config) = fixture();
    real_models(&mut config);
    let (assets, library) = (config.natural_root.clone(), config.ort_library.clone());
    let bare = config.clone();
    // The voice folder as the installer lays it out, as far as the listener reads it: the speech detector and the
    // speaker model (which only ever ships, so the downloaded fixture has none).
    let speaker = PathBuf::from(
        std::env::var_os("FN4_SPEAKER_MODEL")
            .expect("set FN4_SPEAKER_MODEL to the bundle's speaker/campplus.onnx"),
    );
    config.natural_root = temp.path().join("shipped-voice");
    for (from, to) in [
        (assets.join("vad/silero_vad.onnx"), "vad/silero_vad.onnx"),
        (speaker, voice::catalog::bundled_assets().iter().find(|a| a.relative_path.starts_with("speaker/")).unwrap().relative_path.as_str()),
    ] {
        let to = config.natural_root.join(to);
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        fs::copy(from, to).unwrap();
    }
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let post = |host: &VoiceHost, actor: &Context, body: Value| {
        let reply = call(host, actor, "POST", "/api/codevalanche-desktop/voice/activity", &serde_json::to_vec(&body).unwrap(), &auth).unwrap();
        (reply.status, serde_json::from_slice::<Value>(&reply.body).unwrap())
    };
    const STREAM: &str = "00000000-0000-4000-8000-000000000042";
    let sequence = std::cell::Cell::new(0u64);
    // The microphone's path: 100 ms at a time, in order.
    let hear = |host: &VoiceHost, pcm: &[i16]| {
        for batch in pcm.chunks(1600) {
            let bytes: Vec<u8> = batch.iter().flat_map(|s| s.to_le_bytes()).collect();
            let (status, _) = post(host, &ctx, json!({"action":"analyze","sessionId":STREAM,"sequence":sequence.get(),"audioBase64":base64::engine::general_purpose::STANDARD.encode(bytes)}));
            assert_eq!(status, 200);
            sequence.set(sequence.get() + 1);
        }
    };
    let ort = OrtRuntime::load(&library).unwrap();
    let mut voice = SynthesisRuntime::load(&ort, &assets, 4).unwrap();
    let mut say = |text: &str, who: VoiceId| -> Vec<i16> {
        let wav = voice.synthesize_in(text, "en", who, 1., &AtomicBool::new(false)).unwrap();
        let rate = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]) as f64;
        let samples: Vec<f32> = wav[44..].chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.).collect();
        encode_pcm16(&resample(&samples, rate, 16_000.).unwrap())
    };
    let print = |host: &VoiceHost, actor: &Context, milliseconds: usize| post(host, actor, json!({"action":"voiceprint","sessionId":STREAM,"milliseconds":milliseconds}));
    let numbers = |reply: &Value| -> Vec<f64> { reply["embedding"].as_array().expect("an embedding").iter().map(|v| v.as_f64().unwrap()).collect() };
    let alike = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();

    // A stream that has heard nothing, and one that heard only a quiet room: nobody's voice.
    assert_eq!(print(&host, &ctx, 2000), (200, json!({"ok":true,"speechMs":0,"embedding":null})));
    hear(&host, &[0; 16_000]);
    assert_eq!(print(&host, &ctx, 1000), (200, json!({"ok":true,"speechMs":0,"embedding":null})));

    let woman_first = say("Open the configuration file, then tell me which version we have.", VoiceId::Female);
    hear(&host, &woman_first);
    let first = print(&host, &ctx, woman_first.len() / 16).1;
    assert!(first["speechMs"].as_u64().unwrap() >= 1500, "{}", first["speechMs"]);
    // How loud the speech was, for "who is nearer the microphone": the voice at full scale, well above a quiet room.
    let level = first["level"].as_f64().unwrap();
    assert!(level > 0.01 && level < 1., "{level}");
    let first = numbers(&first);
    assert_eq!(first.len(), 512);
    assert!((alike(&first, &first) - 1.).abs() < 1e-3, "unit length, so two voices compare by a dot product");

    let woman_second = say("Before you change anything, check whether a test already exists.", VoiceId::Female);
    hear(&host, &woman_second);
    let second = numbers(&print(&host, &ctx, woman_second.len() / 16).1);
    let man = say("I noticed the app starts slowly, especially in the morning.", VoiceId::Male);
    hear(&host, &man);
    let other = numbers(&print(&host, &ctx, man.len() / 16).1);
    let (same, different) = (alike(&first, &second), alike(&first, &other));
    assert!(same > 0.5, "the same voice, another sentence: {same}");
    assert!(different < 0.3, "another voice: {different}");

    // Another person's stream is not readable, and the listening went on undisturbed through every question.
    let mut stranger = ctx.clone();
    stranger.projects.owner_id = "other-actor".into();
    assert_eq!(print(&host, &stranger, 2000).0, 403);
    hear(&host, &[0; 1600]);
    host.dispose().unwrap();

    // A voice folder without the speaker model (downloaded by an older version): the answer is "not here", once
    // and for all, and the stream keeps listening.
    let mut older = bare;
    older.natural_root = temp.path().join("older-voice");
    fs::create_dir_all(older.natural_root.join("vad")).unwrap();
    fs::copy(assets.join("vad/silero_vad.onnx"), older.natural_root.join("vad/silero_vad.onnx")).unwrap();
    let host = VoiceHost::new(older).unwrap();
    sequence.set(0);
    hear(&host, &woman_first[..16_000]);
    let (status, body) = print(&host, &ctx, 1000);
    assert_eq!((status, body["error"].as_str()), (404, Some("voiceprint_unavailable")));
    hear(&host, &woman_first[16_000..32_000]);
    host.dispose().unwrap();
}
#[test]
fn real_natural_voice_allows_one_active_four_waiting_and_unloads_after_sixty_seconds() {
    use std::sync::atomic::AtomicI64;
    let (_temp, ctx, mut config) = fixture();
    real_models(&mut config);
    let now = Arc::new(AtomicI64::new(0));
    let clock = now.clone();
    config.clock = Arc::new(move || clock.load(Ordering::Acquire));
    let receipt = json!({"revision":voice::catalog::REVISION,"files":config.natural_assets.iter().map(|a|json!({"relativePath":a.relative_path,"sha256":a.sha256,"bytes":a.bytes})).collect::<Vec<_>>()});
    let receipt_file = config.natural_root.join("receipt.json");
    fs::write(&receipt_file, serde_json::to_vec(&receipt).unwrap()).unwrap();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let barrier = std::sync::Barrier::new(6);
    let body = serde_json::to_vec(
        &json!({"action":"speak","text":"Hello.","voiceId":"local:F1","rate":1}),
    )
    .unwrap();
    let responses = std::thread::scope(|scope| {
        let handles = (0..6)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    call(
                        &host,
                        &ctx,
                        "POST",
                        "/api/codevalanche-desktop/voice/synthesis",
                        &body,
                        &auth,
                    )
                    .unwrap()
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(
        responses.iter().filter(|r| r.status == 200).count(),
        5,
        "one active and four waiting are admitted"
    );
    assert_eq!(
        responses.iter().filter(|r| r.status == 429).count(),
        1,
        "the sixth request is refused"
    );
    for reply in responses.iter().filter(|r| r.status == 200) {
        assert!(reply.body.starts_with(b"RIFF"));
        assert_eq!(reply.headers["content-type"], "audio/wav");
        assert_eq!(
            reply.headers["content-length"],
            reply.body.len().to_string()
        );
    }
    assert_eq!(host.resident_sessions(), 4);
    now.store(60001, Ordering::Release);
    host.sweep_idle();
    assert_eq!(host.resident_sessions(), 0);
    host.dispose().unwrap();
}
#[test]
fn dialogue_persists_atomic_profile_sessions_and_native_hidden_children_across_reopen() {
    use codevalanche_conversations::conversations;
    use codevalanche_projects::registry;
    let (_temp, ctx, config) = fixture();
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Generated voice dialogue"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let parent = conversations::create(&ctx, &wid, &json!({"title":"Parent conversation"}))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let host = VoiceHost::new(config.clone()).unwrap();
    let session = "11111111-1111-4111-8111-111111111111";
    let prepare = json!({"action":"prepare","sessionId":session,"workspaceId":wid,"parentConversationId":parent,"utteranceId":"utterance-1","text":"What should we do next?","selectedModelId":"anthropic-cli:claude-sonnet-5","modelChoice":{"connectionId":"fixture-connection","driverId":"anthropic-cli","modelId":"claude-sonnet-5","harnessId":"claude-code"}});
    let reply = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&prepare).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let prepared: Value = serde_json::from_slice(&reply.body).unwrap();
    let child = prepared["conversationId"].as_str().unwrap();
    let summary = conversations::get(&ctx, &wid, child).unwrap().unwrap();
    assert_eq!(summary["modelId"], prepare["selectedModelId"]);
    assert_eq!(summary["internalVoiceParentConversationId"], parent);
    assert_eq!(conversations::list(&ctx, &wid, "include").unwrap().len(), 1);
    let session_file = config
        .profile_root
        .join("voice-dialogue")
        .join(format!("{session}.json"));
    let persisted: Value = serde_json::from_slice(&fs::read(&session_file).unwrap()).unwrap();
    assert_eq!(persisted["turns"].as_array().unwrap().len(), 1);
    drop(host);
    let reopened = VoiceHost::new(config.clone()).unwrap();
    let retry = call(
        &reopened,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&prepare).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(retry.body, reply.body);
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&session_file).unwrap()).unwrap(),
        persisted
    );
    let complete = json!({"action":"complete","sessionId":session,"utteranceId":"utterance-1","runId":"voice-run-missing"});
    let refused = call(
        &reopened,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&complete).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(refused.status, 503);
    assert_eq!(
        serde_json::from_slice::<Value>(&refused.body).unwrap()["error"],
        "fn3_voice_dialogue_owner_required"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&session_file).unwrap()).unwrap(),
        persisted
    );
    let close = call(
        &reopened,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&json!({"action":"close","sessionId":session})).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(close.status, 200);
    let closed = call(
        &reopened,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&prepare).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(closed.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&closed.body).unwrap()["error"],
        "voice_dialogue_session_closed"
    );
}
fn asset_origin(
    payload: Vec<u8>,
) -> (
    String,
    Arc<std::sync::Mutex<String>>,
    std::thread::JoinHandle<()>,
) {
    use std::io::{BufRead, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/model", listener.local_addr().unwrap());
    let request = Arc::new(std::sync::Mutex::new(String::new()));
    let captured = request.clone();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(3)))
            .unwrap();
        let mut reader = std::io::BufReader::new(socket);
        let mut raw = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            raw.push_str(&line);
            if line == "\r\n" {
                break;
            }
        }
        let start = raw
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case("range"))
            .and_then(|(_, v)| v.trim().strip_prefix("bytes="))
            .and_then(|s| s.split('-').next())
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        *captured.lock().unwrap() = raw;
        let mut socket = reader.into_inner();
        let range = if start > 0 {
            format!(
                "Content-Range: bytes {start}-{}/{}\r\n",
                payload.len() - 1,
                payload.len()
            )
        } else {
            String::new()
        };
        write!(
            socket,
            "HTTP/1.1 {}\r\nContent-Length: {}\r\n{range}Connection: close\r\n\r\n",
            if start > 0 {
                "206 Partial Content"
            } else {
                "200 OK"
            },
            payload.len() - start
        )
        .unwrap();
        socket.write_all(&payload[start..]).unwrap();
    });
    (url, request, server)
}
fn wait_natural(
    host: &VoiceHost,
    ctx: &Context,
    auth: &dyn VoiceAuthorization,
    phase: &str,
) -> Value {
    let started = std::time::Instant::now();
    loop {
        let reply = call(
            host,
            ctx,
            "GET",
            "/api/codevalanche-desktop/voice/synthesis",
            b"",
            auth,
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&reply.body).unwrap();
        if value["state"] == phase {
            return value;
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "natural state {phase} never arrived: {value}"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
#[test]
fn natural_install_resumes_through_native_downloader_and_publishes_exact_receipt_only_after_hash() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx, mut config) = fixture();
    let payload = b"native small asset".to_vec();
    let (url, captured, server) = asset_origin(payload.clone());
    let asset = voice::catalog::Asset {
        relative_path: "onnx/tts.json".into(),
        url,
        bytes: payload.len() as u64,
        sha256: format!("{:x}", Sha256::digest(&payload)),
    };
    let staged = config.natural_root.join(".staging/onnx");
    fs::create_dir_all(&staged).unwrap();
    fs::write(staged.join(format!("{}.part", asset.sha256)), &payload[..4]).unwrap();
    config.natural_assets = vec![asset.clone()];
    let root = config.natural_root.clone();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let install = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/synthesis",
        br#"{"action":"install","confirmationToken":"download-natural-voices"}"#,
        &auth,
    )
    .unwrap();
    assert_eq!(install.status, 202);
    let ready = wait_natural(&host, &ctx, &auth, "ready");
    assert_eq!(ready["downloadedBytes"], payload.len());
    assert!(captured
        .lock()
        .unwrap()
        .to_lowercase()
        .contains("range: bytes=4-"));
    assert_eq!(fs::read(root.join("onnx/tts.json")).unwrap(), payload);
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(root.join("receipt.json")).unwrap()).unwrap(),
        json!({"revision":voice::catalog::REVISION,"files":[{"relativePath":asset.relative_path,"sha256":asset.sha256,"bytes":asset.bytes}]})
    );
    assert_eq!(host.resident_sessions(), 0);
    host.dispose().unwrap();
    server.join().unwrap();
}
#[test]
fn natural_bad_digest_and_cancel_never_publish_a_ready_receipt() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx, mut config) = fixture();
    let (url, _, server) = asset_origin(b"wrong bytes".to_vec());
    config.natural_assets = vec![voice::catalog::Asset {
        relative_path: "onnx/tts.json".into(),
        url,
        bytes: 11,
        sha256: format!("{:x}", Sha256::digest(b"right bytes")),
    }];
    let root = config.natural_root.clone();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/synthesis",
        br#"{"action":"install","confirmationToken":"download-natural-voices"}"#,
        &auth,
    )
    .unwrap();
    let failed = wait_natural(&host, &ctx, &auth, "failed");
    assert_eq!(
        failed["error"],
        "Natural voice asset integrity check failed"
    );
    assert!(!root.join("receipt.json").exists());
    assert!(!root.join("onnx/tts.json").exists());
    host.dispose().unwrap();
    server.join().unwrap();
    let (_temp, ctx, mut config) = fixture();
    let (url, started, closed, server) = stalled_endpoint();
    config.natural_assets = vec![voice::catalog::Asset {
        relative_path: "onnx/tts.json".into(),
        url,
        bytes: 1000,
        sha256: format!("{:x}", Sha256::digest([b'{'; 1000])),
    }];
    let root = config.natural_root.clone();
    let host = VoiceHost::new(config).unwrap();
    let install = br#"{"action":"install","confirmationToken":"download-natural-voices"}"#;
    assert_eq!(
        call(
            &host,
            &ctx,
            "POST",
            "/api/codevalanche-desktop/voice/synthesis",
            install,
            &auth
        )
        .unwrap()
        .status,
        202
    );
    started
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    assert_eq!(
        call(
            &host,
            &ctx,
            "POST",
            "/api/codevalanche-desktop/voice/synthesis",
            install,
            &auth
        )
        .unwrap()
        .status,
        202
    );
    call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/synthesis",
        br#"{"action":"cancel"}"#,
        &auth,
    )
    .unwrap();
    wait_natural(&host, &ctx, &auth, "missing");
    assert!(closed
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap());
    assert!(!root.join("receipt.json").exists());
    host.dispose().unwrap();
    server.join().unwrap();
}
#[test]
fn synthesis_runtime_load_failure_is_retained_in_natural_status() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx, mut config) = fixture();
    let payload = b"fixture";
    let asset = voice::catalog::Asset {
        relative_path: "onnx/tts.json".into(),
        url: "https://example.invalid/model".into(),
        bytes: payload.len() as u64,
        sha256: format!("{:x}", Sha256::digest(payload)),
    };
    config.natural_assets = vec![asset.clone()];
    fs::create_dir_all(config.natural_root.join("onnx")).unwrap();
    fs::write(config.natural_root.join("onnx/tts.json"), payload).unwrap();
    fs::write(config.natural_root.join("receipt.json"),serde_json::to_vec(&json!({"revision":voice::catalog::REVISION,"files":[{"relativePath":asset.relative_path,"sha256":asset.sha256,"bytes":asset.bytes}]})).unwrap()).unwrap();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let speech = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/synthesis",
        br#"{"action":"speak","text":"Hello.","voiceId":"local:F1","rate":1}"#,
        &auth,
    )
    .unwrap();
    assert_eq!(speech.status, 503);
    let state = wait_natural(&host, &ctx, &auth, "failed");
    assert_eq!(state["error"], "Natural voice model could not load");
    host.dispose().unwrap();
}
#[test]
fn dialogue_can_branch_from_imported_parent_titles_with_isolated_utf16() {
    use codevalanche_conversations::conversations;
    use codevalanche_projects::registry;
    let (_temp, ctx, config) = fixture();
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Generated imported voice parent"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    #[derive(serde::Deserialize)]
    struct Id {
        id: String,
    }
    let parent: Id = serde_json::from_str(
        &conversations::create_raw(&ctx, &wid, r#"{"title":"Imported \ud800"}"#).unwrap(),
    )
    .unwrap();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let body = json!({"action":"prepare","sessionId":"11111111-1111-4111-8111-111111111111","workspaceId":wid,"parentConversationId":parent.id,"utteranceId":"utterance-imported","text":"What should we do next?","selectedModelId":"anthropic-cli:claude-sonnet-5","modelChoice":{"connectionId":"fixture-connection","driverId":"anthropic-cli","modelId":"claude-sonnet-5","harnessId":"claude-code"}});
    let reply = call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/dialogue",
        &serde_json::to_vec(&body).unwrap(),
        &auth,
    )
    .unwrap();
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
}
#[test]
fn native_downloader_size_refusal_closes_the_unfinished_origin_body() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx, mut config) = fixture();
    let (url, started, closed, server) = stalled_endpoint();
    config.natural_assets = vec![voice::catalog::Asset {
        relative_path: "onnx/tts.json".into(),
        url,
        bytes: 999,
        sha256: format!("{:x}", Sha256::digest([b'{'; 999])),
    }];
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    call(
        &host,
        &ctx,
        "POST",
        "/api/codevalanche-desktop/voice/synthesis",
        br#"{"action":"install","confirmationToken":"download-natural-voices"}"#,
        &auth,
    )
    .unwrap();
    started
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    let now = std::time::Instant::now();
    loop {
        let state = serde_json::from_slice::<Value>(
            &call(
                &host,
                &ctx,
                "GET",
                "/api/codevalanche-desktop/voice/synthesis",
                b"",
                &auth,
            )
            .unwrap()
            .body,
        )
        .unwrap();
        if state["state"] == "failed" {
            break;
        }
        assert!(
            now.elapsed() < std::time::Duration::from_secs(1),
            "origin kept running after the downloader refused its size"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(
        closed
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap(),
        "origin socket must close on downloader refusal"
    );
    host.dispose().unwrap();
    server.join().unwrap();
}
#[test]
fn transcribe_unknown_content_type_preserves_the_original_parse_refusal() {
    let (_temp, ctx, config) = fixture();
    let host = VoiceHost::new(config).unwrap();
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "text/plain".into())]);
    let reply = host
        .handle(
            &ctx,
            &Request {
                method: "POST",
                path: "/api/codevalanche-desktop/voice/transcribe",
                query: &query,
                headers: &headers,
                body: b"invalid",
            },
            &AtomicBool::new(false),
            &VoiceOwners {
                authorization: &auth,
                cloud: None,
                dialogue: None,
            },
        )
        .unwrap();
    assert_eq!(reply.status, 400);
    assert_eq!(
        serde_json::from_slice::<Value>(&reply.body).unwrap(),
        json!({"ok":false,"error":"Expected a multipart form with an audio part."})
    );
}
#[test]
fn canceling_the_first_speech_request_still_schedules_native_idle_release() {
    use std::sync::atomic::AtomicI64;
    let (_temp, ctx, mut config) = fixture();
    real_models(&mut config);
    let now = Arc::new(AtomicI64::new(0));
    let clock = now.clone();
    config.clock = Arc::new(move || clock.load(Ordering::Acquire));
    let receipt = json!({"revision":voice::catalog::REVISION,"files":config.natural_assets.iter().map(|a|json!({"relativePath":a.relative_path,"sha256":a.sha256,"bytes":a.bytes})).collect::<Vec<_>>()});
    fs::write(
        config.natural_root.join("receipt.json"),
        serde_json::to_vec(&receipt).unwrap(),
    )
    .unwrap();
    let host = VoiceHost::new(config).unwrap();
    let signal = AtomicBool::new(false);
    let auth = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    let body=serde_json::to_vec(&json!({"action":"speak","text":"This is a generated cancellation test. ".repeat(7),"voiceId":"local:F1","rate":1})).unwrap();
    std::thread::scope(|scope| {
        let work = scope.spawn(|| {
            host.handle(
                &ctx,
                &Request {
                    method: "POST",
                    path: "/api/codevalanche-desktop/voice/synthesis",
                    query: &query,
                    headers: &headers,
                    body: &body,
                },
                &signal,
                &VoiceOwners {
                    authorization: &auth,
                    cloud: None,
                    dialogue: None,
                },
            )
        });
        while auth.calls.load(Ordering::Acquire) == 0 {
            std::thread::yield_now();
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
        signal.store(true, Ordering::Release);
        let reply = work.join().unwrap().unwrap();
        assert_eq!(reply.status, 499);
    });
    now.store(60001, Ordering::Release);
    let started = std::time::Instant::now();
    while host.resident_sessions() != 0 {
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "canceled first speech left its models resident after idle"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    host.dispose().unwrap();
}

// Owner, 11 Nov 2026: "I want this voice to come in the package". The voice
// that ships inside the installer is read where it stands: the app answers
// "ready" on the first start, with the profile still empty and nothing
// downloaded or copied. Without a bundle, and with one that is incomplete,
// nothing changes: the voice is looked for in the profile, as before.
#[test]
fn the_voice_that_came_with_the_installer_is_ready_from_the_first_start_with_nothing_downloaded() {
    let (temp, ctx, config) = fixture();
    let resources = temp.path().join("resources");
    let root = voice::catalog::bundled_root(&resources);
    let profile_store = config.natural_root.clone();
    let allowed = Authorizer {
        allow: true,
        calls: AtomicUsize::new(0),
    };
    let status = |config: VoiceConfig| -> Value {
        let host = VoiceHost::new(config).unwrap();
        let response = call(
            &host,
            &ctx,
            "GET",
            "/api/codevalanche-desktop/voice/synthesis",
            b"",
            &allowed,
        )
        .unwrap();
        serde_json::from_slice(&response.body).unwrap()
    };

    // No bundle (a development run): the profile is where the voice is looked for, and it is not there.
    let without = config.clone().with_bundled_natural_voice(&resources);
    assert_eq!(without.natural_root, profile_store);
    assert_eq!(status(without)["state"], "missing");

    // The bundle as the build stages it: every file at its pinned size, and the receipt naming them.
    let assets = voice::catalog::bundled_assets();
    for asset in &assets {
        let path = root.join(&asset.relative_path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::File::create(&path).unwrap().set_len(asset.bytes).unwrap();
    }
    // Without its receipt the folder is not taken for a voice.
    let unreceipted = config.clone().with_bundled_natural_voice(&resources);
    assert_eq!(unreceipted.natural_root, profile_store);
    let receipt = json!({"revision":voice::catalog::REVISION,"files":assets.iter().map(|a|json!({"relativePath":a.relative_path,"sha256":a.sha256,"bytes":a.bytes})).collect::<Vec<_>>()});
    fs::write(root.join("receipt.json"), serde_json::to_vec(&receipt).unwrap()).unwrap();

    let bundled = config.clone().with_bundled_natural_voice(&resources);
    assert_eq!(bundled.natural_root, root);
    let ready = status(bundled);
    assert_eq!(ready["state"], "ready");
    assert_eq!(ready["totalBytes"], 218_090_375u64);
    assert_eq!(ready["voices"].as_array().unwrap().len(), 2);
    assert!(!profile_store.exists(), "nothing was copied or downloaded into the profile");

    // A file of the bundle cut short (a damaged install): not ready, and never reported as ready.
    let short = root.join("onnx/vocoder.onnx");
    fs::File::create(&short).unwrap().set_len(10).unwrap();
    let damaged = config.clone().with_bundled_natural_voice(&resources);
    assert_eq!(status(damaged)["state"], "missing");
}
