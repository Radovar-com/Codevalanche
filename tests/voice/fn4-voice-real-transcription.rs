//! Explicit opt-in real whisper.cpp HTTP differential. No microphone capture.
//! The normal experiment reloads the identical model before each request to
//! compare the same decoder RNG state. FN4_REAL_TRANSCRIPTION_MODE=advancing-rng-baseline
//! reproduces the uncontrolled experiment into an ignored observation file.
#![cfg_attr(not(feature = "voice-measurements"), allow(dead_code, unused_imports))]
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_conversations::{
    http::Request,
    voice::{
        catalog,
        engine::{models::ModelStore, EngineHost, Residency},
        VoiceAuthorization, VoiceConfig, VoiceHost, VoiceOwners, WhisperPackage,
    },
    Context, ProjectsContext, Result,
};
use codevalanche_voice::transcription::Target;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};

/// As both sides send it: closed by a full stop, because whisper copies the punctuation of its prompt.
const VOCABULARY: &str = "Codevalanche, commit, pull request, merge, deploy, staging, endpoint, repository, branch, TypeScript, API, workspace, refactor.";
const PAIRS: usize = 4;

fn explicit(name: &str) -> PathBuf {
    let value =
        PathBuf::from(std::env::var_os(name).unwrap_or_else(|| {
            panic!("Set {name} explicitly for the FN4 real transcription test")
        }));
    assert!(value.is_absolute(), "{name} must be absolute");
    value
}
fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
}
fn owned(path: &Path) -> PathBuf {
    let root = repo().join(".fn4-tools").canonicalize().unwrap();
    let path = path
        .canonicalize()
        .expect("Explicit generated fixture must exist");
    assert!(
        path.starts_with(root),
        "Fixture must stay in this worktree's .fn4-tools"
    );
    path
}
fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn file_sha(path: &Path) -> String {
    let mut file = fs::File::open(path).unwrap();
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer).unwrap();
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    format!("{:x}", hash.finalize())
}
fn scalar_path(value: &Value, key: &str) -> PathBuf {
    let path = PathBuf::from(value[key].as_str().expect("Fixture receipt field missing"));
    assert!(path.is_absolute(), "Fixture receipt paths must be absolute");
    owned(&path)
}
fn median(values: &[f64]) -> f64 {
    let mut ordered = values.to_vec();
    ordered.sort_by(f64::total_cmp);
    ordered[ordered.len() / 2]
}

fn reload_identical_model(target: &Target, model: &Path) -> f64 {
    let body = format!("--fn4-identical-model\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{}\r\n--fn4-identical-model--\r\n",model.to_str().unwrap());
    let started = Instant::now();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap();
        let response = client
            .post(format!("{}/audio/load", target.base_url))
            .header(
                "content-type",
                "multipart/form-data; boundary=fn4-identical-model",
            )
            .body(body)
            .send()
            .await
            .expect("Owned Whisper model reload must reach the same private socket");
        assert_eq!(
            response.status().as_u16(),
            200,
            "Official identical-model reload must succeed"
        );
        assert_eq!(
            response.bytes().await.unwrap().as_ref(),
            b"Load was successful!"
        );
    });
    started.elapsed().as_secs_f64() * 1000.
}

struct Worker {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl Worker {
    fn new() -> Self {
        let mut child = Command::new(explicit("FN4_NODE_EXECUTABLE"))
            .arg("--experimental-strip-types")
            // Node's entrypoint loader rejects Rust's Windows \\?\ canonical prefix.
            .arg(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../../tests/voice/fn4-voice-real-transcription-oracle.mts"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("Pinned reference Node must start");
        Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
        }
    }
    fn call(&mut self, input: &Value) -> Value {
        writeln!(self.input, "{input}").unwrap();
        self.input.flush().unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let value: Value =
            serde_json::from_str(&line).expect("Reference oracle returned invalid JSON");
        assert_eq!(
            value["ok"], true,
            "Real reference transcriber failed outside its typed protocol"
        );
        value
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
struct OwnedEngine(EngineHost);
impl Drop for OwnedEngine {
    fn drop(&mut self) {
        let _ = self.0.stop(true);
    }
}
struct Authorizer;
impl VoiceAuthorization for Authorizer {
    fn authorize(&self, _: &Context, action: &str) -> Result<()> {
        assert_eq!(action, "agent.run");
        Ok(())
    }
}

fn wave_metrics(bytes: &[u8]) -> (f64, f64, f64) {
    assert!(bytes.len() >= 44 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE");
    let mut at = 12;
    let mut format = false;
    let mut data = None;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        let end = (at + 8).checked_add(size).unwrap();
        assert!(end <= bytes.len(), "Truncated corpus WAV");
        if &bytes[at..at + 4] == b"fmt " {
            let chunk = &bytes[at + 8..end];
            assert!(chunk.len() >= 16);
            assert_eq!(u16::from_le_bytes(chunk[0..2].try_into().unwrap()), 1);
            assert_eq!(u16::from_le_bytes(chunk[2..4].try_into().unwrap()), 1);
            assert_eq!(u32::from_le_bytes(chunk[4..8].try_into().unwrap()), 16000);
            assert_eq!(u16::from_le_bytes(chunk[14..16].try_into().unwrap()), 16);
            format = true;
        } else if &bytes[at..at + 4] == b"data" {
            data = Some(&bytes[at + 8..end]);
        }
        at = end + size % 2;
    }
    assert!(format);
    let pcm = data.expect("Corpus WAV must contain PCM data");
    assert!(!pcm.is_empty() && pcm.len() % 2 == 0);
    let (mut sum, mut peak) = (0.0, 0.0f64);
    for sample in pcm.chunks_exact(2) {
        let value = f64::from(i16::from_le_bytes(sample.try_into().unwrap())) / 32768.;
        sum += value * value;
        peak = peak.max(value.abs());
    }
    (
        pcm.len() as f64 / 32.,
        (sum / (pcm.len() / 2) as f64).sqrt(),
        peak,
    )
}

fn prepare_config(temp: &Path, receipt: &Value) -> (VoiceConfig, String) {
    let model = scalar_path(receipt, "model");
    let id = receipt["modelId"].as_str().expect("Receipt model ID");
    let mut cfg =
        VoiceConfig::for_profile(temp.join("native-profile"), temp.join("unused-ort.dll"));
    let variant = catalog::models()
        .into_iter()
        .find(|v| v.id == id)
        .expect("Pinned catalog model");
    assert_eq!(receipt["modelBytes"].as_u64(), Some(variant.size_bytes));
    assert_eq!(receipt["modelSha256"].as_str(), variant.sha256.as_deref());
    assert_eq!(fs::metadata(&model).unwrap().len(), variant.size_bytes);
    assert_eq!(file_sha(&model), variant.sha256.as_deref().unwrap());
    // An already prepared native store can be reused without another model copy.
    // The initial unprepared receipt takes the explicitly requested hard-link path,
    // exposing the native containment refusal rather than weakening the guard.
    cfg.model_root = if model
        .parent()
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        == Some(id)
    {
        model.parent().unwrap().parent().unwrap().to_path_buf()
    } else {
        temp.join("codevalanche-speech-models")
    };
    let store = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone());
    let paths = store.paths(id).unwrap();
    fs::create_dir_all(&paths.model_dir).unwrap();
    if model != paths.artifact_path {
        fs::hard_link(&model, &paths.artifact_path)
            .expect("Create requested zero-copy model fixture");
    }
    fs::write(
        &paths.receipt_path,
        serde_json::to_vec_pretty(&json!({
            "format":"codevalanche-voice-model-receipt/v1", "modelId":id,
            "repo":variant.repo, "file":variant.file, "sizeBytes":variant.size_bytes,
            "sha256":variant.sha256, "installedAt":"2026-10-29T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();
    let reopened = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone());
    assert!(reopened.artifact(id).unwrap().is_some(),
        "Native ModelStore refused the zero-copy fixture: hard links are denied by containment; prepare a single-link native model store before running ASR");
    cfg.whisper_package = Some(WhisperPackage {
        executable: scalar_path(receipt, "exe"),
        manifest: scalar_path(receipt, "manifest"),
    });
    cfg.engine_options.base_environment.insert(
        "SystemRoot".into(),
        std::env::var("SystemRoot").expect("Windows SystemRoot required for WinSock"),
    );
    cfg.engine_options.readiness_timeout_ms = 90_000;
    (cfg, id.into())
}

fn locate(bytes: &[u8], needle: &[u8]) -> usize {
    bytes
        .windows(needle.len())
        .position(|b| b == needle)
        .expect("Expected multipart delimiter")
}
fn multipart_parts(content_type: &str, body: &[u8]) -> Vec<Value> {
    let boundary = content_type
        .split(';')
        .find_map(|v| v.trim().strip_prefix("boundary="))
        .unwrap()
        .trim_matches('"');
    let delimiter = format!("--{boundary}").into_bytes();
    let mut at = 0;
    let mut parts = Vec::new();
    loop {
        assert!(body[at..].starts_with(&delimiter));
        at += delimiter.len();
        if body[at..].starts_with(b"--") {
            break;
        }
        assert!(body[at..].starts_with(b"\r\n"));
        at += 2;
        let end = at + locate(&body[at..], b"\r\n\r\n");
        let headers = std::str::from_utf8(&body[at..end]).unwrap();
        let disposition = headers
            .lines()
            .find_map(|line| line.strip_prefix("Content-Disposition:"))
            .unwrap();
        let parameter = |name: &str| {
            disposition
                .split(';')
                .find_map(|p| p.trim().strip_prefix(&format!("{name}=\"")))
                .map(|p| p.trim_end_matches('"').to_string())
        };
        let content_type = headers
            .lines()
            .find_map(|line| line.strip_prefix("Content-Type:"))
            .map(str::trim);
        at = end + 4;
        let marker = [b"\r\n".as_slice(), delimiter.as_slice()].concat();
        let end = at + locate(&body[at..], &marker);
        parts.push(json!({"name":parameter("name"),"filename":parameter("filename"),"contentType":content_type,
            "bytes":end-at,"sha256":sha(&body[at..end])}));
        at = end + 2;
    }
    parts
}

/// The wire carries bytes, whatever they sound like: generated sounds of several lengths, with and without a language.
fn generated_wire_clips(folder: &Path) -> Vec<Value> {
    let mut noise = 7u32;
    [("tone", 500, "auto"), ("silence", 1000, "en"), ("noise", 2000, "ro"), ("one-sample-over", 3000, "auto")]
        .into_iter()
        .map(|(name, milliseconds, language)| {
            let samples = milliseconds * 16 + usize::from(name == "one-sample-over");
            let pcm: Vec<u8> = (0..samples)
                .flat_map(|at| {
                    noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    let sample = match name {
                        "silence" => 0,
                        "noise" => (noise >> 20) as i16 - 2048,
                        _ => ((at as f64 * 220. * std::f64::consts::TAU / 16_000.).sin() * 8000.) as i16,
                    };
                    sample.to_le_bytes()
                })
                .collect();
            let size = pcm.len() as u32;
            let mut wav = b"RIFF".to_vec();
            wav.extend((36 + size).to_le_bytes());
            wav.extend(b"WAVEfmt ");
            wav.extend(16u32.to_le_bytes());
            wav.extend([1, 0, 1, 0]);
            wav.extend(16_000u32.to_le_bytes());
            wav.extend(32_000u32.to_le_bytes());
            wav.extend([2, 0, 16, 0]);
            wav.extend(b"data");
            wav.extend(size.to_le_bytes());
            wav.extend(pcm);
            let path = folder.join(format!("{name}.wav"));
            fs::write(&path, wav).unwrap();
            json!({"name":name,"wav":path,"language":language})
        })
        .collect()
}

#[test]
fn actual_native_and_ts_multipart_wire_has_identical_default_fields_and_wav_bytes() {
    let base = owned(&explicit("FN4_TEST_ROOT"));
    let temp = tempfile::tempdir_in(base).unwrap();
    let clips = generated_wire_clips(temp.path());
    let requests = clips.len() * 2;
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let thread = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut captures = Vec::new();
        while captures.len() < requests {
            assert!(
                Instant::now() < deadline,
                "Multipart wire fixture timed out"
            );
            let (mut socket, _) = match listener.accept() {
                Ok(s) => s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                }
                Err(e) => panic!("Wire fixture accept failed: {e}"),
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut input = BufReader::new(socket.try_clone().unwrap());
            let mut line = String::new();
            input.read_line(&mut line).unwrap();
            assert!(
                line.starts_with("POST /")
                    && line
                        .trim_end()
                        .ends_with("/v1/audio/transcriptions HTTP/1.1")
            );
            let mut headers = BTreeMap::new();
            let mut header_bytes = line.len();
            loop {
                line.clear();
                input.read_line(&mut line).unwrap();
                header_bytes += line.len();
                assert!(header_bytes < 32768);
                if line == "\r\n" {
                    break;
                }
                let (name, value) = line.split_once(':').unwrap();
                headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
            }
            let size: usize = headers["content-length"].parse().unwrap();
            assert!(size < 2 * 1024 * 1024);
            let mut bytes = vec![0; size];
            input.read_exact(&mut bytes).unwrap();
            captures.push(multipart_parts(&headers["content-type"], &bytes));
            // A deliberate empty refusal fixture: this test proves wire bytes only,
            // and cannot masquerade as successful speech-model inference.
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap();
        }
        captures
    });
    let target = Target {
        base_url: format!("http://{address}/v1"),
        model: "whisper-1".into(),
        api_key: None,
        label: "Wire contract fixture".into(),
        timeout_ms: Some(5000),
    };
    let mut cfg = VoiceConfig::for_profile(
        temp.path().join("profile"),
        temp.path().join("unused-ort.dll"),
    );
    cfg.operator_target = Some(target.clone());
    let host = VoiceHost::new(cfg).unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("context-profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "wire-tenant".into(),
        owner_id: "wire-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let auth = Authorizer;
    let owners = VoiceOwners {
        authorization: &auth,
        cloud: None,
        dialogue: None,
    };
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    let mut worker = Worker::new();
    let defaults = worker.call(&json!({"op":"defaults"}));
    assert_eq!(defaults["decoding"], Value::Null);
    assert_eq!(defaults["live"]["purpose"], Value::Null);
    assert_eq!(defaults["vocabularyHint"], VOCABULARY);
    let mut expected_files = Vec::new();
    for clip in &clips {
        let path = scalar_path(clip, "wav");
        let wav = fs::read(&path).unwrap();
        let (duration, _, _) = wave_metrics(&wav);
        expected_files.push(sha(&wav));
        let language = clip["language"].as_str().filter(|s| *s != "auto");
        let body=serde_json::to_vec(&json!({"action":"transcribe","route":"local","fallback":false,"modelId":"","durationMs":duration,"contentBase64":STANDARD.encode(&wav),"languageTag":language})).unwrap();
        let actual = host
            .handle(
                &ctx,
                &Request {
                    method: "POST",
                    path: "/api/codevalanche-desktop/voice/transcribe",
                    query: &query,
                    headers: &headers,
                    body: &body,
                },
                &AtomicBool::new(false),
                &owners,
            )
            .unwrap();
        assert_eq!(actual.status, 502);
        assert_eq!(
            serde_json::from_slice::<Value>(&actual.body).unwrap()["reason"],
            "empty"
        );
        let reference=worker.call(&json!({"op":"transcribe","wav":path,"durationMs":duration,"languageTag":language,"vocabularyHint":VOCABULARY,"target":target}));
        assert_eq!(reference["status"], 502);
        assert_eq!(reference["body"]["reason"], "empty");
    }
    worker.call(&json!({"op":"close"}));
    host.dispose().unwrap();
    let captures = thread.join().expect("Wire fixture must finish");
    let mut proof = Vec::new();
    for (index, pair) in captures.chunks_exact(2).enumerate() {
        assert!(
            pair[0] == pair[1],
            "Actual native/TS multipart values differed for clip {index}"
        );
        let names: Vec<_> = pair[0]
            .iter()
            .map(|p| p["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            ["file", "model", "response_format", "language", "prompt"]
        );
        assert_eq!(pair[0][0]["sha256"], expected_files[index]);
        assert_eq!(pair[0][0]["filename"], "codevalanche-voice.wav");
        assert_eq!(pair[0][0]["contentType"], "audio/wav");
        proof.push(json!({"index":index,"exact":true,"parts":pair[0]}));
    }
    codevalanche_projects::fs::write_atomic(&repo().join(".fn4-tools/voice-wire-contract-proof.json"),&serde_json::to_vec_pretty(&json!({"allMultipartContractsExact":true,"sourceBatchDecodingAbsent":true,"sourceVocabularySha256":sha(VOCABULARY.as_bytes()),"clips":proof})).unwrap()).unwrap();
}

#[test]
#[cfg(windows)]
fn native_model_fixture_survives_fresh_reopen_without_starting_a_process() {
    let base = owned(&explicit("FN4_TEST_ROOT"));
    let receipt: Value =
        serde_json::from_slice(&fs::read(owned(&explicit("FN4_WHISPER_TEST_RECEIPT"))).unwrap())
            .unwrap();
    let temp = tempfile::tempdir_in(base).unwrap();
    let (cfg, id) = prepare_config(temp.path(), &receipt);
    let engine = OwnedEngine(EngineHost::new(Arc::new(cfg)));
    assert!(matches!(
        engine.0.inspect(Some(&id)).unwrap(),
        Residency::Startable { .. }
    ));
    assert_eq!(engine.0.process_count(), 0);
}

// A measurement: it needs a private microphone recording, the ten clips archived with it and the
// audit/FN-4 results it compares with. None of them is in this repository.
#[test]
#[cfg(all(windows, feature = "voice-measurements"))]
fn controlled_real_whisper_http_matches_unchanged_ts_for_all_eleven_clips() {
    actual_native_and_ts_multipart_wire_has_identical_default_fields_and_wav_bytes();
    let mode = std::env::var("FN4_REAL_TRANSCRIPTION_MODE")
        .unwrap_or_else(|_| "controlled-rng-reset".into());
    assert!(
        ["controlled-rng-reset", "advancing-rng-baseline"].contains(&mode.as_str()),
        "Unknown explicit real-transcription mode"
    );
    let reset_rng = mode == "controlled-rng-reset";
    let negative_path = repo().join("audit/FN-4/voice-real-transcription-proof.json");
    let negative_bytes =
        fs::read(&negative_path).expect("Keep the original default advancing-RNG negative proof");
    let baseline: Value = serde_json::from_slice(&negative_bytes).unwrap();
    assert_eq!(baseline["allElevenDtosExact"], false);
    let neural_bytes =
        fs::read(repo().join("audit/FN-4/voice-inference-release-proof.json")).unwrap();
    let neural: Value = serde_json::from_slice(&neural_bytes).unwrap();
    assert_eq!(
        neural["microphoneActivity"]["sha256"],
        "573fe3ba546bb304a65713ae9def7b4723a0aa4136f74e96790c7b3dc6e2f120"
    );
    assert_eq!(neural["microphoneActivity"]["hasDetectedSpeech"], false);
    assert_eq!(neural["microphoneActivity"]["exactActivitySteps"], true);
    assert!(
        cfg!(windows),
        "This explicit fixture uses the official Windows whisper.cpp package"
    );
    let _ = explicit("CARGO_TARGET_DIR");
    let base = owned(&explicit("FN4_TEST_ROOT"));
    let receipt: Value =
        serde_json::from_slice(&fs::read(owned(&explicit("FN4_WHISPER_TEST_RECEIPT"))).unwrap())
            .unwrap();
    let manifest = owned(&explicit("FN4_CORPUS_MANIFEST"));
    let mut clips: Vec<Value> = serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
    assert_eq!(
        clips.len(),
        10,
        "Keep the complete unchanged generated corpus"
    );
    let microphone = owned(&explicit("FN4_MICROPHONE_WAV"));
    let microphone_bytes = fs::read(&microphone).unwrap();
    assert_eq!(
        sha(&microphone_bytes),
        "573fe3ba546bb304a65713ae9def7b4723a0aa4136f74e96790c7b3dc6e2f120"
    );
    clips.push(json!({"name":"physical-microphone","wav":microphone,"language":"auto","sha256":sha(&microphone_bytes)}));
    let temp = tempfile::tempdir_in(base).unwrap();
    let (mut cfg, id) = prepare_config(temp.path(), &receipt);
    let engine = OwnedEngine(EngineHost::new(Arc::new(cfg.clone())));
    assert_eq!(engine.0.process_count(), 0);
    let started = Instant::now();
    let running = match engine
        .0
        .ensure_running(Some(&id), &AtomicBool::new(false))
        .expect("Start verified owned whisper.cpp")
    {
        Residency::Running(r) => r,
        Residency::Refused { code, .. } => panic!("Verified Whisper fixture refused: {code}"),
        _ => panic!("Real Whisper fixture did not start an owned process"),
    };
    let startup_ms = started.elapsed().as_secs_f64() * 1000.;
    assert_eq!(engine.0.process_count(), 1);
    assert_eq!(running.engine["kind"], "cpu");
    let label = format!(
        "Local · Whisper ({})",
        cfg.variants.iter().find(|v| v.id == id).unwrap().label
    );
    let target = Target {
        base_url: running.base_url.clone(),
        model: "whisper-1".into(),
        api_key: None,
        label,
        timeout_ms: None,
    };
    cfg.operator_target = Some(target.clone());
    let host = VoiceHost::new(cfg).unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("context-profile"),
        home_dir: temp.path().join("synthetic-home"),
        tenant_id: "voice-test-tenant".into(),
        owner_id: "voice-test-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let auth = Authorizer;
    let owners = VoiceOwners {
        authorization: &auth,
        cloud: None,
        dialogue: None,
    };
    let query = BTreeMap::new();
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    let mut worker = Worker::new();
    let mut rows = Vec::new();
    let same_model = scalar_path(&receipt, "model");
    let mut all_exact = true;
    let mut generated_speech_successes = 0;
    for (index, clip) in clips.iter().enumerate() {
        let path = scalar_path(clip, "wav");
        let bytes = fs::read(&path).unwrap();
        let wav_sha = sha(&bytes);
        assert_eq!(
            clip["sha256"].as_str(),
            Some(wav_sha.as_str()),
            "Corpus WAV identity changed"
        );
        let (duration, rms, peak) = wave_metrics(&bytes);
        assert!((300.0..=30_000.).contains(&duration));
        let language = clip["language"].as_str().filter(|s| *s != "auto");
        let body = serde_json::to_vec(&json!({"action":"transcribe","route":"local","fallback":false,
            "modelId":"", "durationMs":duration, "contentBase64":STANDARD.encode(&bytes), "languageTag":language})).unwrap();
        assert!(
            body.len() <= 1024 * 1024,
            "Corpus must fit the user's native JSON ingress cap"
        );
        let mut pairs = Vec::new();
        let mut native_times = Vec::new();
        let mut reference_times = Vec::new();
        let mut case_exact = true;
        let mut case_successful = true;
        for pair in 0..PAIRS {
            let reference_first = pair % 4 == 0 || pair % 4 == 3;
            let mut native = None;
            let mut reference = None;
            let mut reloads = Vec::new();
            for run_reference in [reference_first, !reference_first] {
                if reset_rng {
                    let ms = reload_identical_model(&target, &same_model);
                    reloads.push(
                        json!({"before":if run_reference{"reference"}else{"native"},"reloadMs":ms}),
                    );
                    assert_eq!(engine.0.process_count(), 1);
                }
                let result = if run_reference {
                    worker.call(&json!({"op":"transcribe","wav":path,"durationMs":duration,
                        "languageTag":language,"vocabularyHint":VOCABULARY,"target":target}))
                } else {
                    let started = Instant::now();
                    let response = host
                        .handle(
                            &ctx,
                            &Request {
                                method: "POST",
                                path: "/api/codevalanche-desktop/voice/transcribe",
                                query: &query,
                                headers: &headers,
                                body: &body,
                            },
                            &AtomicBool::new(false),
                            &owners,
                        )
                        .unwrap();
                    let ms = started.elapsed().as_secs_f64() * 1000.;
                    assert_eq!(
                        response.headers.get("cache-control").map(String::as_str),
                        Some("no-store, max-age=0")
                    );
                    json!({"status":response.status,"body":serde_json::from_slice::<Value>(&response.body).unwrap(),"elapsedMs":ms})
                };
                if run_reference {
                    reference = Some(result)
                } else {
                    native = Some(result)
                }
            }
            let native = native.unwrap();
            let reference = reference.unwrap();
            let exact =
                native["status"] == reference["status"] && native["body"] == reference["body"];
            case_exact &= exact;
            case_successful &= native["status"] == 200 && reference["status"] == 200;
            let native_ms = native["elapsedMs"].as_f64().unwrap();
            let reference_ms = reference["elapsedMs"].as_f64().unwrap();
            native_times.push(native_ms);
            reference_times.push(reference_ms);
            let n = &native["body"];
            let r = &reference["body"];
            pairs.push(json!({"pair":pair,"order":if reference_first{"reference-native"}else{"native-reference"},
                "exactDto":exact,"nativeStatus":native["status"],"referenceStatus":reference["status"],
                "nativeDtoSha256":sha(&serde_json::to_vec(n).unwrap()),"referenceDtoSha256":sha(&serde_json::to_vec(r).unwrap()),
                "nativeTextUtf16Length":n["text"].as_str().map(|s|s.encode_utf16().count()),
                "referenceTextUtf16Length":r["text"].as_str().map(|s|s.encode_utf16().count()),
                "nativeElapsedMs":native_ms,"referenceElapsedMs":reference_ms,"identicalModelReloads":reloads}));
        }
        all_exact &= case_exact;
        if index < 8 && case_successful {
            generated_speech_successes += 1;
        }
        rows.push(json!({"index":index,"wavSha256":wav_sha,"wavBytes":bytes.len(),"durationMs":duration,
            "normalizedRms":rms,"normalizedPeak":peak,"physicalMicrophone":index==10,"exactEveryDto":case_exact,
            "nativeMedianMs":median(&native_times),"referenceMedianMs":median(&reference_times),"pairs":pairs}));
        eprintln!("real Whisper clip {}/11: exact={case_exact}", index + 1);
    }
    worker.call(&json!({"op":"close"}));
    let owned_alive_before_stop = engine.0.process_count() == 1;
    let same_owned_socket = matches!(engine.0.inspect(Some(&id)).unwrap(),Residency::Running(ref r) if r.pid==running.pid&&r.port==running.port&&r.base_url==running.base_url);
    host.dispose().unwrap();
    engine.0.stop(true).unwrap();
    assert_eq!(engine.0.process_count(), 0);
    let address = SocketAddr::from(([127, 0, 0, 1], running.port));
    assert!(
        TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_err(),
        "Owned Whisper socket must close"
    );
    let proof = repo().join(if reset_rng {
        "audit/FN-4/voice-real-transcription-rng-reset-proof.json"
    } else {
        ".fn4-tools/voice-real-transcription-new-default-observation.json"
    });
    let package: Value =
        serde_json::from_slice(&fs::read(scalar_path(&receipt, "manifest")).unwrap()).unwrap();
    fs::write(proof,serde_json::to_vec_pretty(&json!({"buildProfile":if cfg!(debug_assertions){"debug"}else{"release"},
        "whisperVersion":receipt["version"],"archiveSha256":receipt["archiveSha256"],"executableSha256":package["exeSha256"],
        "modelSha256":receipt["modelSha256"],"modelBytes":receipt["modelBytes"],"startupMs":startup_ms,
        "pairedSerialTrialsPerClip":PAIRS,"allElevenDtosExact":all_exact,"ownedProcessStopped":true,
        "stateControl":mode,"identicalWeightsReloadedBeforeBothRequests":reset_rng,"requestTimingsExcludeReload":true,"sameOwnedPidAndSocket":same_owned_socket,
        "originalDefaultNegativeProofSha256":sha(&negative_bytes),"wireAudit":serde_json::from_slice::<Value>(&fs::read(repo().join(".fn4-tools/voice-wire-contract-proof.json")).unwrap()).unwrap(),
        "priorMicrophoneNeuralProofSha256":sha(&neural_bytes),"priorMicrophoneDetectedSpeech":false,
        "upstreamRngSource":"https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.9.2/src/whisper.cpp#L3188",
        "upstreamReloadSource":"https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.9.2/examples/server/server.cpp#L1082-L1118",
        "generatedSpeechClipsSuccessfulEveryTrial":generated_speech_successes,"ownedProcessAliveAfterAllClips":owned_alive_before_stop,
        "microphoneCaveat":"The existing physical capture has low input signal; transcript equality makes no speech-recognition accuracy claim.",
        "clips":rows})).unwrap()).unwrap();
    assert_eq!(
        fs::read(negative_path).unwrap(),
        negative_bytes,
        "Original negative proof must remain unchanged"
    );
    assert!(
        same_owned_socket,
        "Model state resets must preserve the same owned process and socket"
    );
    assert!(
        owned_alive_before_stop,
        "Owned Whisper process exited during the corpus"
    );
    assert_eq!(
        generated_speech_successes, 8,
        "Generated speech must exercise successful real inference in both clients"
    );
    assert!(all_exact,"Real Whisper native/unchanged-TS DTOs differed; all hash-only trials are preserved in the proof");
}
