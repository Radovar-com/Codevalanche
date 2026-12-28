//! What the native voice route puts on the wire for the speech engine, and the
//! verified engine fixture. No microphone capture and no inference.
#![cfg_attr(not(windows), allow(dead_code, unused_imports))]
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
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};

/// As it is sent: closed by a full stop, because whisper copies the punctuation of its prompt.
const VOCABULARY: &str = "Codevalanche, commit, pull request, merge, deploy, staging, endpoint, repository, branch, TypeScript, API, workspace, refactor.";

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
fn the_native_multipart_wire_carries_the_default_fields_and_the_exact_wav_bytes() {
    let base = owned(&explicit("FN4_TEST_ROOT"));
    let temp = tempfile::tempdir_in(base).unwrap();
    let clips = generated_wire_clips(temp.path());
    let requests = clips.len();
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
    let mut expected_files = Vec::new();
    for clip in &clips {
        let path = scalar_path(clip, "wav");
        let wav = fs::read(&path).unwrap();
        let (duration, _, _) = wave_metrics(&wav);
        expected_files.push(wav.clone());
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
    }
    host.dispose().unwrap();
    let captures = thread.join().expect("Wire fixture must finish");
    let text = |name: &str, value: &str| json!({"name":name,"filename":null,"contentType":null,"bytes":value.len(),"sha256":sha(value.as_bytes())});
    for ((clip, wav), parts) in clips.iter().zip(&expected_files).zip(&captures) {
        // Nothing asks for a decoding the page did not choose, and a clip without a language says so.
        assert_eq!(
            json!(parts),
            json!([
                {"name":"file","filename":"codevalanche-voice.wav","contentType":"audio/wav","bytes":wav.len(),"sha256":sha(wav)},
                text("model", "whisper-1"),
                text("response_format", "json"),
                text("language", clip["language"].as_str().unwrap()),
                text("prompt", VOCABULARY),
            ]),
            "{}",
            clip["name"]
        );
    }
    assert_eq!(captures.len(), clips.len());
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
