//! LIVE control-plane drills: real `codevalanche-engine-control`, real
//! `codevalanche-engine-host`, real `fake-engine`, real sockets, real process
//! trees. Nothing here is mocked except the weights.
//!
//! These exist because the defects they cover are all defects of the OUTER
//! process. The unit tests in `runtime.rs` prove the lease ledger's algebra;
//! only a running control plane can prove that a streamed answer survives the
//! idle ticker and a model switch, that shutdown fits its budget with a model
//! loaded, that `x-should-retry` reaches a client, and that the engine's
//! measured timings arrive on the wire as `usage.codevalanche`.
//!
//! Covered: F-02 (active-request leases), LAI-04 (shutdown under five seconds),
//! RC-4 (non-retryable typed refusals), RC-5 (telemetry pass-through).

#[cfg(windows)]
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Once;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const MODEL_A: &str = "tiny-a:1b";
const MODEL_B: &str = "tiny-b:1b";

#[cfg(not(windows))]
#[test]
fn non_windows_runtime_start_runs_under_the_posix_process_group_owner() {
    // Astra 122 replaced the old Linux/Mac refusal ("job-object containment is
    // only implemented on Windows") with an owned POSIX process group; the
    // same start now reaches a ready model instead of a 503.
    let harness = Harness::start("posix-containment", &[]);
    let response = harness.post("/api/runtime/start", &json!({ "model": MODEL_A }));
    assert_eq!(response.status(), 200);
    let started = json_body(response);
    assert_eq!(started["ok"], true);
    assert_eq!(started["runtime"]["error"], Value::Null);
    assert_eq!(started["runtime"]["modelLoaded"], true);
    assert_eq!(started["runtime"]["modelReady"], true);
    assert_eq!(started["runtime"]["tag"], MODEL_A);
}

#[cfg(windows)]
#[test]
fn a_loaded_import_survives_http_and_one_shot_removal_until_unloaded() {
    let harness = Harness::start("loaded-import-removal", &[]);
    let source = harness.root.join("imported.gguf");
    let mut bytes = b"GGUF".to_vec();
    bytes.extend(3u32.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    std::fs::write(&source, &bytes).unwrap();
    let imported = harness.post("/api/registry/import", &json!({ "sourcePath": source, "tag": "loaded-import" }));
    assert_eq!(imported.status(), 200);
    let record = json_body(imported);
    let id = record["installationId"].as_str().unwrap();
    let alias = json_body(harness.post("/api/registry/import", &json!({ "sourcePath": source, "tag": "loaded-import-alias" })));
    let alias_id = alias["installationId"].as_str().unwrap();
    let unrelated_source = harness.root.join("unrelated.gguf");
    let mut unrelated_bytes = bytes.clone();
    unrelated_bytes.push(0);
    std::fs::write(&unrelated_source, unrelated_bytes).unwrap();
    let unrelated = json_body(harness.post("/api/registry/import", &json!({ "sourcePath": unrelated_source, "tag": "unrelated-import" })));
    let unrelated_id = unrelated["installationId"].as_str().unwrap();
    let started = harness.post("/api/runtime/start", &json!({ "model": "loaded-import" }));
    assert_eq!(started.status(), 200, "{}", json_body(started));
    let removed = Harness::agent().delete(&format!("{}/api/registry?id={id}", harness.base))
        .set("x-codevalanche-engine-token", &harness.token).call()
        .unwrap_or_else(|error| match error { ureq::Error::Status(_, response) => response, other => panic!("{other}") });
    assert_eq!(removed.status(), 409, "{}", json_body(removed));
    let remove_cli = |installation_id: &str| Command::new(binary("codevalanche-engine-control"))
        .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &harness.root)
        .env("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", harness.root.join("codevalanche-models"))
        .args(["--registry", "remove", "--json", &json!({ "installationId": installation_id }).to_string()])
        .output().unwrap();
    let refused = remove_cli(id);
    assert!(!refused.status.success());
    let failure: Value = serde_json::from_slice(&refused.stderr).unwrap();
    assert_eq!(failure["error"]["code"], "registry_model_busy");
    let alias_refused = remove_cli(alias_id);
    assert!(!alias_refused.status.success(), "another tag for the loaded bytes must also refuse");
    assert!(remove_cli(unrelated_id).status.success(), "a loaded model must not block removal of unrelated bytes");
    assert_eq!(harness.held_tag().as_deref(), Some("loaded-import"));
    assert_eq!(json_body(harness.get("/api/registry"))["installations"].as_array().unwrap().len(), 2);
    assert_eq!(harness.post("/api/runtime/stop", &json!({ "model": "loaded-import" })).status(), 200);
    let removed = remove_cli(id);
    assert!(removed.status.success(), "{}", String::from_utf8_lossy(&removed.stderr));
    assert!(remove_cli(alias_id).status.success());
    assert!(json_body(harness.get("/api/registry"))["installations"].as_array().unwrap().is_empty());
}

#[cfg(windows)]
#[test]
fn a_stale_model_stop_cannot_unload_the_current_model() {
    let harness = Harness::start("model-scoped-stop", &[]);
    let started = harness.post("/api/runtime/start", &json!({ "model": MODEL_B }));
    assert_eq!(started.status(), 200, "the harmless backing model starts");

    let stopped = harness.post("/api/runtime/stop", &json!({ "model": MODEL_A }));
    let status = stopped.status();
    let response = json_body(stopped);
    let held_after_stale_stop = harness.held_tag();

    // Always clean up our own model before asserting the regression.
    let correct_stop = harness.post("/api/runtime/stop", &json!({ "model": MODEL_B }));
    let correct_status = correct_stop.status();
    assert_eq!(status, 409, "stopping a different row must be refused: {response}");
    assert_eq!(response["code"], json!("codevalanche_engine_stop_model_mismatch"));
    assert_eq!(held_after_stale_stop.as_deref(), Some(MODEL_B));
    assert_eq!(correct_status, 200);
    assert_eq!(harness.held_tag(), None);
}

#[cfg(windows)]
#[test]
fn three_conversations_share_one_loaded_model_and_cancelling_a_preserves_b_and_c() {
    use std::net::{Shutdown, TcpStream};
    use std::io::Write;
    for protocol in ["responses", "messages", "chat/completions", "native"] {
    let route = if protocol == "native" { "/api/chat".to_string() } else { format!("/v1/{protocol}") };
    let payload = |conversation: &str| if protocol == "responses" {
        json!({"model":MODEL_A,"input":conversation,"stream":true})
    } else {
        json!({"model":MODEL_A,"messages":[{"role":"user","content":conversation}],"max_tokens":80,"stream":true})
    };
    let marker_root = temp_root("three-conversation-markers");
    let marker = marker_root.join("spawns.txt");
    let args = format!("--token-count 80 --token-interval-ms 25 --spawn-announce-file {}", marker.display());
    let harness = Harness::start("three-conversations", &[("CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS", &args)]);
    assert_eq!(harness.post("/api/runtime/start", &json!({"model":MODEL_A})).status(),200);
    let mut first = TcpStream::connect(harness.base.trim_start_matches("http://")).unwrap();
    first.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let body = payload("conversation-a").to_string();
    write!(first,"POST {route} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-engine-token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",harness.base.trim_start_matches("http://"),harness.token,body.len(),body).unwrap();
    let mut head = [0u8;1024];
    let received = first.read(&mut head).unwrap();
    let response_head = String::from_utf8_lossy(&head[..received]);
    assert!(response_head.starts_with("HTTP/1.1 200"),"A must have entered its native stream: {response_head}");
    let followers: Vec<_> = ["conversation-b","conversation-c"].into_iter().map(|conversation| {
        let base = harness.base.clone();
        let token = harness.token.clone();
        let route = route.clone();
        let body = payload(conversation).to_string();
        std::thread::spawn(move || {
            let text = Harness::agent().post(&format!("{base}{route}"))
                .set("x-codevalanche-engine-token",&token)
                .set("Content-Type","application/json")
                .send_string(&body)
                .unwrap().into_string().unwrap();
            (Instant::now(),text)
        })
    }).collect();
    harness.wait_for_active(3,Duration::from_secs(5));
    first.shutdown(Shutdown::Both).unwrap();
    drop(first);
    harness.wait_for_active(2,Duration::from_secs(2));
    let mut results: Vec<_> = followers.into_iter().map(|worker|worker.join().unwrap()).collect();
    results.sort_by_key(|(completed,_)|*completed);
    for (_,text) in &results {
        let terminal = match protocol {
            "responses" => "event: response.completed",
            "messages" => "event: message_stop",
            "native" => "\"done\":true",
            _ => "data: [DONE]",
        };
        assert!(text.contains(terminal),"{protocol} queued peer lost its completion: {text}");
        assert!(!text.contains("event: error"),"queued peer failed: {text}");
    }
    assert!(results[1].0.duration_since(results[0].0)>=Duration::from_secs(1),"one backing slot must serialize generation rather than duplicate weights");
    assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(),1,"all conversations must share the same backing process");
    assert_eq!(harness.held_tag().as_deref(),Some(MODEL_A));
    harness.wait_for_active(0,Duration::from_secs(2));
    assert_eq!(harness.post("/api/runtime/stop",&json!({"model":MODEL_A})).status(),200);
    std::fs::remove_dir_all(marker_root).unwrap();
    }
}

/// Mandate 14.3 at the REAL transport boundary: the upstream frames its events
/// with CRLF and writes one byte at a time, so read boundaries land inside
/// multi-byte code points. The translated facades must deliver the text intact,
/// in order, with no replacement character, and reach their terminal frame.
///
/// `chat/completions` relays verbatim and `native` translates to the managed
/// dialect; both ride the two loops in runtime.rs, which this patch switches to
/// the same contract.
#[cfg(windows)]
#[test]
fn a_crlf_stream_split_inside_a_code_point_arrives_intact_on_every_facade() {
    const DELTA: &str = "Știință 🧠 €";
    for protocol in ["responses", "messages", "chat/completions", "native"] {
        let harness = Harness::start("crlf-split-unicode", &[]);
        assert_eq!(harness.post("/api/runtime/start", &json!({"model":MODEL_A})).status(), 200);
        let route = if protocol == "native" { "/api/chat".to_string() } else { format!("/v1/{protocol}") };
        let payload = if protocol == "responses" {
            json!({"model":MODEL_A,"input":"SPLIT_UNICODE_CRLF","stream":true})
        } else {
            json!({"model":MODEL_A,"messages":[{"role":"user","content":"SPLIT_UNICODE_CRLF"}],"max_tokens":80,"stream":true})
        };
        let text = drain(harness.post_stream(&route, &payload));
        assert!(
            !text.contains('\u{fffd}'),
            "{protocol} turned split bytes into replacement characters: {text}",
        );
        assert!(
            text.matches(DELTA).count() >= 2,
            "{protocol} lost a CRLF-framed event: {text}",
        );
        let terminal = match protocol {
            "responses" => "event: response.completed",
            "messages" => "event: message_stop",
            "native" => "\"done\":true",
            _ => "data: [DONE]",
        };
        assert!(text.contains(terminal), "{protocol} lost its terminal frame: {text}");
        assert!(!text.contains("event: error"), "{protocol} failed: {text}");
        harness.wait_for_active(0, Duration::from_secs(2));
        assert_eq!(harness.post("/api/runtime/stop", &json!({"model":MODEL_A})).status(), 200);
    }
}

// ---------------------------------------------------------------- binaries

#[cfg(windows)]
#[test]
fn cancelling_a_queued_native_request_releases_only_its_place() {
    use std::io::Write;
    use std::net::{Shutdown, TcpStream};
    for protocol in ["responses", "messages", "chat/completions", "native"] {
        let harness = Harness::start("queued-native-cancel", &[("CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS", "--token-count 80 --token-interval-ms 50")]);
        assert_eq!(harness.post("/api/runtime/start", &json!({"model":MODEL_A})).status(),200);
        let route = if protocol == "native" { "/api/chat".to_string() } else { format!("/v1/{protocol}") };
        let payload = |conversation: &str| if protocol == "responses" {
            json!({"model":MODEL_A,"input":conversation,"stream":true})
        } else {
            json!({"model":MODEL_A,"messages":[{"role":"user","content":conversation}],"max_tokens":80,"stream":true})
        };
        let first = harness.post_stream(&route, &payload("running-a"));
        let a = std::thread::spawn(move || {let mut text=String::new(); let mut first=first; first.read_to_string(&mut text).unwrap(); text});
        let mut queued = TcpStream::connect(harness.base.trim_start_matches("http://")).unwrap();
        let body = payload("cancelled-b").to_string();
        write!(queued,"POST {route} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-engine-token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",harness.base.trim_start_matches("http://"),harness.token,body.len(),body).unwrap();
        harness.wait_for_active(2,Duration::from_secs(2));
        let base=harness.base.clone(); let token=harness.token.clone(); let third=payload("queued-c").to_string();
        let c=std::thread::spawn(move || Harness::agent().post(&format!("{base}{route}")).set("x-codevalanche-engine-token",&token).set("Content-Type","application/json").send_string(&third).unwrap().into_string().unwrap());
        harness.wait_for_active(3,Duration::from_secs(2));
        queued.shutdown(Shutdown::Both).unwrap(); drop(queued);
        harness.wait_for_active(2,Duration::from_secs(2));
        for response in [a.join().unwrap(),c.join().unwrap()] {
            assert!(!response.contains("event: error"),"{protocol} peer failed: {response}");
            let terminal = match protocol {
                "responses" => "event: response.completed",
                "messages" => "event: message_stop",
                "native" => "\"done\":true",
                _ => "data: [DONE]",
            };
            assert!(response.contains(terminal),"{protocol} peer lost its terminal frame: {response}");
        }
        assert_eq!(harness.held_tag().as_deref(),Some(MODEL_A));
        harness.wait_for_active(0,Duration::from_secs(2));
        assert_eq!(harness.post("/api/runtime/stop",&json!({"model":MODEL_A})).status(),200);
    }
}

/// The directory holding this workspace's built binaries. Derived from the
/// binary Cargo built for THIS crate, so it is right for debug and release and
/// for a redirected CARGO_TARGET_DIR alike.
fn binary_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-engine-control"))
        .parent()
        .expect("the built binary has a parent directory")
        .to_path_buf()
}

fn binary(name: &str) -> PathBuf {
    binary_dir().join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

/// `cargo test` builds the bins of the crate under test, but not the sibling
/// members' bins. Rather than skipping (a skipped drill proves nothing), the
/// suite builds exactly the two binaries it drives, once.
///
/// ALWAYS built, never "reused if present": an existing binary says nothing
/// about whether it matches the sources. On 2026-09-13 the combined D1+D2 gate
/// went red because a `fake-engine.exe` from six days earlier sat in the
/// target dir without the CRLF drill, and this function took it as good. Cargo
/// is incremental, so an up-to-date pair costs one no-op build.
fn ensure_sibling_binaries() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("Cargo.toml");
        let status = Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string()))
            .arg("build")
            .arg("--manifest-path")
            .arg(&manifest)
            .arg("-p")
            .arg("codevalanche-engine-host")
            .arg("-p")
            .arg("fake-engine")
            // The llama-path drills run the host against a TEST runtime pack
            // (the shipped descriptor with an attested fake entrypoint); only a
            // build with this test feature accepts one.
            .arg("--features")
            .arg("codevalanche-engine-host/test-runtime-pack")
            .stdin(Stdio::null())
            .status()
            .expect("cargo build for the sibling binaries must run");
        assert!(
            status.success(),
            "could not build codevalanche-engine-host and fake-engine; \
             run `cargo build` in desktop/native/rust first"
        );
    });
    for name in ["codevalanche-engine-host", "fake-engine"] {
        assert!(
            binary(name).is_file(),
            "{} is missing from {}",
            name,
            binary_dir().display()
        );
    }
}

// ----------------------------------------------------------------- harness

fn free_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("an ephemeral port");
    let port = listener.local_addr().expect("bound address").port();
    drop(listener);
    port
}

fn temp_root(label: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "cec-live-{label}-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
            ^ std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
    ));
    std::fs::create_dir_all(&root).expect("temp root");
    root
}

/// Two admitted models, so a SWITCH is expressible. Digests and sizes are
/// well formed; nothing is ever downloaded, because the generic backing branch
/// never touches the store.
fn write_catalog(root: &Path) -> PathBuf {
    let entry = |id: &str, tag: &str, label: &str| {
        json!({
            "id": id,
            "tag": tag,
            "label": label,
            "repo": "example/tiny",
            "file": format!("{id}.gguf"),
            "quant": "Q4_K_M",
            "sizeBytes": 4096,
            "sha256": "a".repeat(64),
            "downloadUrl": "http://127.0.0.1:1/unreachable",
            "architectureRunnable": true,
            "modelId": format!("creator-local:{tag}"),
        })
    };
    let catalog = json!({
        "format": "codevalanche-engine-control-catalog/v1",
        "entries": [
            entry("codevalanche-live-tiny-a", MODEL_A, "Tiny A"),
            entry("codevalanche-live-tiny-b", MODEL_B, "Tiny B"),
        ],
    });
    let path = root.join("catalog.json");
    std::fs::write(&path, catalog.to_string()).expect("catalog fixture");
    path
}

/// A minimal `qwen2` GGUF whose header names the window: a real tensor directory (four
/// 8-element F32 tensors), one block, and the given trained window.
#[cfg(windows)]
fn tiny_tensor_gguf(context_length: u32) -> Vec<u8> {
    fn string(bytes: &mut Vec<u8>, text: &str) {
        bytes.extend((text.len() as u64).to_le_bytes());
        bytes.extend(text.as_bytes());
    }
    let mut bytes = b"GGUF".to_vec();
    bytes.extend(3u32.to_le_bytes());
    bytes.extend(4u64.to_le_bytes());
    bytes.extend(8u64.to_le_bytes());
    string(&mut bytes, "general.architecture");
    bytes.extend(8u32.to_le_bytes());
    string(&mut bytes, "qwen2");
    for (key, value) in [
        ("block_count", 1u32),
        ("context_length", context_length),
        ("embedding_length", 8),
        ("attention.head_count", 1),
        ("attention.head_count_kv", 1),
        ("attention.key_length", 8),
        ("attention.value_length", 8),
    ] {
        string(&mut bytes, &format!("qwen2.{key}"));
        bytes.extend(4u32.to_le_bytes());
        bytes.extend(value.to_le_bytes());
    }
    for (index, name) in ["token_embd.weight", "output.weight", "output_norm.weight", "blk.0.attn_k.weight"]
        .iter()
        .enumerate()
    {
        string(&mut bytes, name);
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(8u64.to_le_bytes());
        bytes.extend(0u32.to_le_bytes());
        bytes.extend((index as u64 * 32).to_le_bytes());
    }
    bytes.resize(bytes.len().div_ceil(32) * 32 + 128, 0);
    bytes
}

/// The two models of `write_catalog`, INSTALLED: the GGUF where a start looks
/// for it and the store receipt, both with the artifact's real digest and size.
#[cfg(windows)]
fn write_llama_catalog(root: &Path, bytes: &[u8]) -> PathBuf {
    let sha256 = codevalanche_sha256::sha256_hex(bytes);
    let store = root.join("codevalanche-models");
    let entry = |id: &str, tag: &str, label: &str| {
        let file = format!("{id}.gguf");
        let directory = store.join(id);
        std::fs::create_dir_all(&directory).expect("model directory");
        std::fs::write(directory.join(&file), bytes).expect("model artifact");
        let receipt = json!({
            "tag": tag,
            "modelId": format!("creator-local:{tag}"),
            "label": label,
            "repo": "example/tiny",
            "file": file,
            "quant": "F32",
            "sizeBytes": bytes.len(),
            "downloadedAt": "2026-10-14T00:00:00.000Z",
            "sha256": sha256,
        });
        std::fs::write(directory.join("model.json"), receipt.to_string()).expect("store receipt");
        json!({
            "id": id,
            "tag": tag,
            "label": label,
            "repo": "example/tiny",
            "file": file,
            "quant": "F32",
            "sizeBytes": bytes.len(),
            "sha256": sha256,
            "downloadUrl": "http://127.0.0.1:1/unreachable",
            "architectureRunnable": true,
            "modelId": format!("creator-local:{tag}"),
        })
    };
    let catalog = json!({
        "format": "codevalanche-engine-control-catalog/v1",
        "entries": [
            entry("codevalanche-live-tiny-a", MODEL_A, "Tiny A"),
            entry("codevalanche-live-tiny-b", MODEL_B, "Tiny B"),
        ],
    });
    let path = root.join("catalog.json");
    std::fs::write(&path, catalog.to_string()).expect("catalog fixture");
    path
}

struct Harness {
    child: Child,
    base: String,
    token: String,
    root: PathBuf,
}

impl Drop for Harness {
    fn drop(&mut self) {
        // Only ever this test's own child, by handle -- never by image name.
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Harness {
    fn start(label: &str, extra_env: &[(&str, &str)]) -> Harness {
        ensure_sibling_binaries();
        let root = temp_root(label);
        let catalog = write_catalog(&root);
        let mut env: Vec<(String, OsString)> = vec![
            ("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE".into(), binary("fake-engine").into()),
            ("CODEVALANCHE_ENGINE_CONTROL_BACKING_NAME".into(), "fake-engine".into()),
            ("CODEVALANCHE_ENGINE_CONTROL_BACKING_VERSION".into(), "0.0.0".into()),
        ];
        env.extend(extra_env.iter().map(|(name, value)| (name.to_string(), OsString::from(value))));
        Self::spawn(root, catalog, &env)
    }

    /// D6 (round 2): the managed LLAMA path end to end, without weights. The
    /// real engine-control builds the one fixed command (the model file, the
    /// saved or default window clamped to the file's own ceiling); the real
    /// host starts it and reads the window back from the engine's `/props`;
    /// fake-engine stands in for llama-server from a TEST runtime pack -- the
    /// shipped descriptor (production identity) with an attested fake
    /// entrypoint (feature `test-runtime-pack`). Both models are tiny GGUFs
    /// with a 256K trained window, installed in the store.
    #[cfg(windows)]
    fn start_llama(label: &str, extra_env: &[(&str, &str)]) -> Harness {
        ensure_sibling_binaries();
        let root = temp_root(label);
        let bytes = tiny_tensor_gguf(262_144);
        let catalog = write_llama_catalog(&root, &bytes);
        let fake = std::fs::read(binary("fake-engine")).expect("fake-engine bytes");
        let (activation, llama) = codevalanche_engine_control::runtime_pack_lease::test_pack::write(
            &root.join("runtime"),
            "llama-server.exe",
            &fake,
        )
        .expect("a test runtime pack");
        let mut env: Vec<(String, OsString)> = vec![
            ("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH".into(), activation.into()),
            ("CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE".into(), llama.into()),
        ];
        env.extend(extra_env.iter().map(|(name, value)| (name.to_string(), OsString::from(value))));
        Self::spawn(root, catalog, &env)
    }

    fn spawn(root: PathBuf, catalog: PathBuf, env: &[(String, OsString)]) -> Harness {
        let port = free_port();
        let host_port = free_port();

        let mut command = Command::new(binary("codevalanche-engine-control"));
        command
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &root)
            .env("CODEVALANCHE_MANAGED_ENGINE_PORT", port.to_string())
            .env("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", host_port.to_string())
            .env("CODEVALANCHE_ENGINE_CONTROL_CATALOG_PATH", &catalog)
            .env(
                "CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE",
                binary("codevalanche-engine-host"),
            );
        for (name, value) in env {
            command.env(name, value);
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("engine-control spawns");

        // Readiness is OBSERVED: the startup line is printed after the socket
        // is bound, so a reader that sees it can connect immediately.
        let stdout = child.stdout.take().expect("piped stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("startup line");
        let startup: Value = serde_json::from_str(line.trim()).unwrap_or_else(|error| {
            panic!("engine-control startup line was not JSON ({error}): {line}")
        });
        let base = startup
            .get("baseUrl")
            .and_then(Value::as_str)
            .expect("startup line carries baseUrl")
            .to_string();
        std::thread::spawn(move || for _ in reader.lines().map_while(Result::ok) {});
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || for _ in BufReader::new(stderr).lines().map_while(Result::ok) {});
        }

        let lock: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("codevalanche-engine").join("engine.lock"))
                .expect("engine.lock is written before the startup line"),
        )
        .expect("engine.lock is JSON");
        let token = lock
            .get("token")
            .and_then(Value::as_str)
            .expect("engine.lock carries the token")
            .to_string();

        Harness { child, base, token, root }
    }

    /// Start `tag`, then prove the loaded instance reports the advertised
    /// window: the snapshot (from the host's observed startup receipt) and the
    /// model list, which now answers from the loaded instance.
    #[cfg(windows)]
    fn assert_load_observes_what_was_advertised(&self, tag: &str, advertised: u64) {
        let started = self.post("/api/runtime/start", &json!({ "model": tag }));
        let status = started.status();
        let body = json_body(started);
        assert_eq!(status, 200, "the llama path starts: {body}");
        let status = json_body(self.get("/api/runtime/status"));
        let runtime = &status["runtime"];
        assert_eq!(runtime["contextWindowTokens"], json!(advertised), "observed == advertised: {status}");
        assert_eq!(
            runtime["executionReceipt"]["observed"]["contextPerSlot"],
            json!(advertised),
            "the host observed it in the engine's startup diagnostics: {status}",
        );
        let listed = json_body(self.get("/v1/models"));
        let loaded = listed["data"]
            .as_array()
            .expect("a model list")
            .iter()
            .find(|model| model["id"] == json!(tag))
            .cloned()
            .expect("the loaded model is listed");
        assert_eq!(loaded["codevalanche"]["contextWindowTokens"], json!(advertised), "{loaded}");
        assert_eq!(self.post("/api/runtime/stop", &json!({ "model": tag })).status(), 200);
    }

    fn agent() -> ureq::Agent {
        ureq::AgentBuilder::new().timeout_read(Duration::from_secs(300)).build()
    }

    fn get(&self, path: &str) -> ureq::Response {
        Self::agent()
            .get(&format!("{}{path}", self.base))
            .set("x-codevalanche-engine-token", &self.token)
            .call()
            .unwrap_or_else(|error| match error {
                ureq::Error::Status(_, response) => response,
                other => panic!("GET {path}: {other}"),
            })
    }

    fn post(&self, path: &str, body: &Value) -> ureq::Response {
        Self::agent()
            .post(&format!("{}{path}", self.base))
            .set("x-codevalanche-engine-token", &self.token)
            .set("Content-Type", "application/json")
            .send_string(&body.to_string())
            .unwrap_or_else(|error| match error {
                ureq::Error::Status(_, response) => response,
                other => panic!("POST {path}: {other}"),
            })
    }

    /// A streaming POST whose body is read incrementally, so the request can be
    /// observed as IN FLIGHT while other calls are made against the same
    /// control plane.
    #[cfg(windows)]
    fn post_stream(&self, path: &str, body: &Value) -> Box<dyn Read + Send + Sync + 'static> {
        Self::agent()
            .post(&format!("{}{path}", self.base))
            .set("x-codevalanche-engine-token", &self.token)
            .set("Content-Type", "application/json")
            .send_string(&body.to_string())
            .expect("the stream opens")
            .into_reader()
    }

    #[cfg(windows)]
    fn active_requests(&self) -> u64 {
        let status = json_body(self.get("/api/runtime/status"));
        status["runtime"]["activeRequests"]
            .as_u64()
            .expect("activeRequests is published as a number")
    }

    fn held_tag(&self) -> Option<String> {
        let status = json_body(self.get("/api/runtime/status"));
        status["runtime"]["tag"].as_str().map(str::to_string)
    }

    #[cfg(windows)]
    fn wait_for_active(&self, expected: u64, within: Duration) {
        let deadline = Instant::now() + within;
        loop {
            let observed = self.active_requests();
            if observed == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "activeRequests stayed at {observed}, never reached {expected}"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

/// One JSON body off a response. ureq is linked without its `json` feature
/// here on purpose: the binary does not use it, and a dev-dependency that
/// turned it on would enable it for the binary too.
fn json_body(response: ureq::Response) -> Value {
    let text = response.into_string().expect("a response body");
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("body was not JSON ({error}): {text}"))
}

/// Read a whole streamed body to the end, returning the text.
#[cfg(windows)]
fn drain(mut reader: Box<dyn Read + Send + Sync + 'static>) -> String {
    let mut text = String::new();
    reader.read_to_string(&mut text).expect("the stream completes");
    text
}

// ------------------------------------------------------------------- F-04

/// A directly supervised `codevalanche-engine-host`, so its own authenticated
/// control surface can be timed without the control plane in the way. The
/// bearer is on its startup line, printed after the socket is bound and after
/// the backing engine answered health.
struct HostUnderTest {
    child: Child,
    port: u16,
    token: String,
}

impl Drop for HostUnderTest {
    fn drop(&mut self) {
        // POLITE first, and it matters: a host that is merely killed leaves its
        // backing engine running, and that orphan inherits this test process's
        // stdio - which keeps the pipe open long after the suite has finished.
        // /shutdown is the door that makes the host reap its own child.
        let _ = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build()
            .post(&format!("http://127.0.0.1:{}/shutdown", self.port))
            .set("Authorization", &format!("Bearer {}", self.token))
            .call();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl HostUnderTest {
    fn start(extra_engine_args: &[&str]) -> HostUnderTest {
        ensure_sibling_binaries();
        let port = free_port();
        let mut command = Command::new(binary("codevalanche-engine-host"));
        command
            .arg("--port")
            .arg(port.to_string())
            .arg("--dialect")
            .arg("codevalanche-native")
            .arg("--engine-name")
            .arg("fake-engine")
            .arg("--engine-version")
            .arg("0.0.0")
            .arg("--model")
            .arg(MODEL_A)
            .arg("--spawn-engine-exe")
            .arg(binary("fake-engine"))
            .arg("--spawn-engine-arg")
            .arg("--port")
            .arg("--spawn-engine-arg")
            .arg("{port}")
            .arg("--spawn-engine-arg")
            .arg("--model")
            .arg("--spawn-engine-arg")
            .arg(MODEL_A);
        for argument in extra_engine_args {
            command.arg("--spawn-engine-arg").arg(argument);
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("engine-host spawns");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("startup line");
        let startup: Value = serde_json::from_str(line.trim())
            .unwrap_or_else(|error| panic!("engine-host startup line ({error}): {line}"));
        let token = startup["authToken"]
            .as_str()
            .expect("the startup line carries the bearer")
            .to_string();
        std::thread::spawn(move || for _ in reader.lines().map_while(Result::ok) {});
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                for _ in BufReader::new(stderr).lines().map_while(Result::ok) {}
            });
        }
        HostUnderTest { child, port, token }
    }

    /// One authenticated control request, timed. A fresh connection each time,
    /// exactly as the product client does (`agent: false`).
    fn timed_health(&self) -> (Duration, u16) {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(30))
            .max_idle_connections(0)
            .build();
        let began = Instant::now();
        let status = match agent
            .get(&format!("http://127.0.0.1:{}/health", self.port))
            .set("Authorization", &format!("Bearer {}", self.token))
            .call()
        {
            Ok(response) => {
                let _ = response.into_string();
                200
            }
            Err(ureq::Error::Status(status, response)) => {
                let _ = response.into_string();
                status
            }
            Err(other) => panic!("health request failed: {other}"),
        };
        (began.elapsed(), status)
    }
}

/// F-04: the authenticated EngineHost health request has a 2 s budget in the
/// product client, and one audit run measured 3,744.868 ms on a machine that
/// was simultaneously running several cargo builds on a nearly full disk.
///
/// This drill measures the same request on the same binary, cold (the first
/// call after the handshake) and while a generation is occupying the host, and
/// pins the budget so a real regression cannot pass unnoticed. What it can
/// prove is that the SERVER path is not the slow one: /health is an in-memory
/// document, and the host runs slots + queue_depth + 4 request threads so a
/// busy slot cannot starve it.
#[test]
fn authenticated_engine_host_health_answers_well_inside_two_seconds() {
    // A slow backing engine, so the measurement below happens while the host
    // is genuinely occupied rather than idle.
    let host = HostUnderTest::start(&["--token-count", "40", "--token-interval-ms", "50"]);

    let (cold, status) = host.timed_health();
    assert_eq!(status, 200, "the authenticated health request is answered");
    assert!(
        cold < Duration::from_secs(2),
        "cold authenticated health took {cold:?}, over the product's 2 s budget",
    );

    // Occupy the host with a real streamed generation and keep measuring.
    let port = host.port;
    let token = host.token.clone();
    let generation = std::thread::spawn(move || {
        let agent = ureq::AgentBuilder::new().timeout_read(Duration::from_secs(60)).build();
        let response = agent
            .post(&format!("http://127.0.0.1:{port}/api/chat"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("Content-Type", "application/json")
            .send_string(
                &json!({
                    "model": MODEL_A,
                    "messages": [{ "role": "user", "content": "count" }],
                    "stream": true,
                })
                .to_string(),
            )
            .expect("the generation starts");
        let mut text = String::new();
        response.into_reader().read_to_string(&mut text).expect("the generation completes");
        text
    });

    let mut worst = Duration::from_millis(0);
    let mut samples = 0usize;
    let until = Instant::now() + Duration::from_millis(1_200);
    while Instant::now() < until {
        let (elapsed, status) = host.timed_health();
        assert_eq!(status, 200);
        worst = worst.max(elapsed);
        samples += 1;
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(samples >= 10, "the drill took {samples} samples");
    assert!(
        worst < Duration::from_secs(2),
        "the slowest of {samples} authenticated health requests taken during a live \
         generation was {worst:?}, over the product's 2 s budget",
    );

    let body = generation.join().expect("the generation thread finished");
    assert!(!body.is_empty(), "the generation that ran alongside really produced output");
    // Recorded for the report: the measured worst case under load.
    println!("F-04 authenticated health: cold {cold:?}, worst of {samples} under load {worst:?}");
}

// ------------------------------------------------------------------- F-02

/// The defect, live: a streamed generation must reach `[DONE]` even though an
/// idle-TTL tick and a request to load a DIFFERENT model both land while it is
/// still writing tokens. The old control plane published `activeRequests: 0`,
/// measured idleness from the request's START, and called `stop_locked()`
/// immediately on a different tag -- so both events ended the turn.
///
/// This drill is deliberately slow: the TTL floor is 60 s and the ticker runs
/// every 30 s, both product laws, so the only honest way to cross a tick is to
/// stream for longer than one.
#[cfg(windows)]
#[test]
fn a_long_stream_survives_a_ttl_tick_and_a_model_switch() {
    // 20 tokens at 3.5 s each: about 70 s of real streaming, which spans the
    // 30 s tick at which the 60 s TTL first becomes eligible.
    let harness = Harness::start(
        "ttl",
        &[
            ("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS", "60"),
            ("CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS", "--token-interval-ms 3500"),
            // Long enough that the switch below WAITS for the drain instead of
            // giving up: the point is that it never ends the running turn.
            ("CODEVALANCHE_MANAGED_ENGINE_SWITCH_DRAIN_SECONDS", "180"),
        ],
    );

    let started = Instant::now();
    let stream = harness.post_stream(
        "/api/chat",
        &json!({
            "model": MODEL_A,
            "messages": [{ "role": "user", "content": "count" }],
            "stream": true,
        }),
    );
    let reader = std::thread::spawn(move || drain(stream));

    // The claim is visible on the contract field that used to be a constant 0.
    harness.wait_for_active(1, Duration::from_secs(30));
    assert_eq!(harness.held_tag().as_deref(), Some(MODEL_A));

    // Cross the tick at which the TTL first becomes eligible, then ask for the
    // OTHER model while the first is still writing.
    std::thread::sleep(Duration::from_secs(65));
    assert_eq!(
        harness.active_requests(),
        1,
        "the turn is still running 65 s in, so the idle reaper must not have unloaded it",
    );
    assert_eq!(
        harness.held_tag().as_deref(),
        Some(MODEL_A),
        "the TTL tick did not evict a model that was still answering",
    );

    let switcher = {
        let base = harness.base.clone();
        let token = harness.token.clone();
        std::thread::spawn(move || {
            let started = Instant::now();
            let response = Harness::agent()
                .post(&format!("{base}/api/runtime/start"))
                .set("x-codevalanche-engine-token", &token)
                .set("Content-Type", "application/json")
                .send_string(&json!({ "model": MODEL_B }).to_string());
            (started.elapsed(), response.map(|r| r.status()))
        })
    };

    let body = reader.join().expect("the streaming thread finished");
    let elapsed = started.elapsed();
    let terminal = body
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .pop()
        .expect("the stream produced frames");
    let terminal: Value = serde_json::from_str(terminal).expect("the terminal frame is JSON");
    assert_eq!(
        terminal["done"],
        json!(true),
        "the streamed turn reached its terminal frame: {body}",
    );
    assert!(
        terminal.get("error").is_none(),
        "the terminal frame is a completion, not a failure: {terminal}",
    );
    assert!(
        elapsed >= Duration::from_secs(60),
        "the turn really did stream across the tick ({elapsed:?})",
    );

    let (switch_wait, switch_status) = switcher.join().expect("the switch thread finished");
    assert_eq!(switch_status.ok(), Some(200), "the switch completed after the drain");
    assert!(
        switch_wait >= Duration::from_millis(200),
        "the switch WAITED for the running turn rather than ending it ({switch_wait:?})",
    );
    assert_eq!(
        harness.held_tag().as_deref(),
        Some(MODEL_B),
        "and then it actually switched",
    );
    assert_eq!(harness.active_requests(), 0, "the ledger emptied when the turn finished");
}

/// The bounded half of the switch policy: when the drain deadline passes with
/// the turn still running, the switch is REFUSED (retryable) and the running
/// turn still completes. Nothing is ever killed to make room.
#[cfg(windows)]
#[test]
fn a_switch_that_cannot_drain_refuses_instead_of_ending_the_running_turn() {
    let harness = Harness::start(
        "switch-busy",
        &[
            ("CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS", "--token-interval-ms 400"),
            ("CODEVALANCHE_MANAGED_ENGINE_SWITCH_DRAIN_SECONDS", "1"),
        ],
    );

    let stream = harness.post_stream(
        "/api/chat",
        &json!({
            "model": MODEL_A,
            "messages": [{ "role": "user", "content": "count" }],
            "stream": true,
        }),
    );
    let reader = std::thread::spawn(move || drain(stream));
    harness.wait_for_active(1, Duration::from_secs(30));

    let refusal = harness.post("/api/runtime/start", &json!({ "model": MODEL_B }));
    assert_eq!(refusal.status(), 503);
    assert_eq!(
        refusal.header("x-should-retry"),
        Some("true"),
        "a busy switch is exactly the case a client SHOULD retry",
    );
    let body: Value = json_body(refusal);
    assert_eq!(body["code"], json!("codevalanche_engine_switch_busy"));

    // The turn that was running is still the turn that finishes.
    let text = reader.join().expect("the streaming thread finished");
    let terminal: Value = serde_json::from_str(
        text.lines().rfind(|line| !line.trim().is_empty()).expect("frames"),
    )
    .expect("terminal frame is JSON");
    assert_eq!(terminal["done"], json!(true), "the refused switch left the turn intact");
    assert!(terminal.get("error").is_none(), "{terminal}");
    assert_eq!(
        harness.held_tag().as_deref(),
        Some(MODEL_A),
        "the model the caller was using is still the one loaded",
    );

    // Once nothing is in flight the same switch succeeds.
    harness.wait_for_active(0, Duration::from_secs(10));
    let accepted = harness.post("/api/runtime/start", &json!({ "model": MODEL_B }));
    assert_eq!(accepted.status(), 200);
    assert_eq!(harness.held_tag().as_deref(), Some(MODEL_B));
}

// ----------------------------------------------------------------- LAI-04

/// LAI-04: `/shutdown` with a model loaded acknowledged at 6,742 ms against a
/// five-second requirement, because the polite request's timeout and the child
/// wait ran back to back. They now overlap.
#[cfg(windows)]
#[test]
fn shutdown_with_a_model_loaded_completes_inside_five_seconds() {
    let mut harness = Harness::start("shutdown", &[]);
    let start = harness.post("/api/runtime/start", &json!({ "model": MODEL_A }));
    assert_eq!(start.status(), 200, "the model is loaded before the clock starts");
    assert_eq!(harness.held_tag().as_deref(), Some(MODEL_A));

    let began = Instant::now();
    let response = harness.post("/shutdown", &json!({}));
    let acknowledged = began.elapsed();
    assert_eq!(response.status(), 200);
    assert!(
        acknowledged < Duration::from_secs(5),
        "shutdown acknowledged in {acknowledged:?}, over the five-second budget",
    );

    // The acknowledgement is a RECEIPT: the supervised tree is already gone.
    let exit_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if harness.child.try_wait().expect("try_wait").is_some() {
            break;
        }
        assert!(
            Instant::now() < exit_deadline,
            "engine-control did not exit after acknowledging /shutdown",
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let whole_tree = began.elapsed();
    assert!(
        whole_tree < Duration::from_secs(5),
        "the whole process tree took {whole_tree:?} to go",
    );
}

// ------------------------------------------------------------------- RC-4

/// RC-4: a deterministic refusal must SAY it is deterministic, on every facade,
/// so Claude Code and Codex stop retrying a permanent condition for minutes.
#[test]
fn deterministic_refusals_carry_x_should_retry_false_on_every_facade() {
    let harness = Harness::start("retry", &[]);

    // An unknown model, in each facade's own error shape.
    let native = harness.post("/api/chat", &json!({ "model": "absent:1b", "messages": [] }));
    assert_eq!(native.status(), 400);
    assert_eq!(native.header("x-should-retry"), Some("false"));
    let body: Value = json_body(native);
    assert_eq!(body["code"], json!("codevalanche_managed_model_unknown"));

    let openai = harness.post(
        "/v1/chat/completions",
        &json!({ "model": "absent:1b", "messages": [{ "role": "user", "content": "hi" }] }),
    );
    assert_eq!(openai.status(), 404);
    assert_eq!(openai.header("x-should-retry"), Some("false"));
    let body: Value = json_body(openai);
    assert_eq!(body["error"]["code"], json!("model_not_found"));

    let anthropic = harness.post(
        "/v1/messages",
        &json!({
            "model": "absent:1b",
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": "hi" }],
        }),
    );
    assert_eq!(anthropic.status(), 404);
    assert_eq!(anthropic.header("x-should-retry"), Some("false"));
    let body: Value = json_body(anthropic);
    assert_eq!(body["error"]["code"], json!("model_not_found"));
    assert_eq!(body["type"], json!("error"));

    let responses = harness.post(
        "/v1/responses",
        &json!({ "model": "absent:1b", "input": "hi" }),
    );
    assert_eq!(responses.status(), 404);
    assert_eq!(responses.header("x-should-retry"), Some("false"));
    let body: Value = json_body(responses);
    assert_eq!(body["error"]["code"], json!("model_not_found"));

    // A rejected credential is permanent too, and says so before any route runs.
    let unauthorized = Harness::agent()
        .get(&format!("{}/api/health", harness.base))
        .call();
    match unauthorized.expect_err("an unauthenticated call is refused") {
        ureq::Error::Status(status, response) => {
            assert_eq!(status, 401);
            assert_eq!(response.header("x-should-retry"), Some("false"));
            let body: Value = json_body(response);
            assert_eq!(body["code"], json!("engine_unauthorized"));
            // The shipped trust probe reads `error` verbatim before it will
            // ever offer the token; the typed `code` is added BESIDE it.
            assert_eq!(body["error"], json!("engine_unauthorized"));
        }
        other => panic!("expected a typed 401, got {other}"),
    }

    // An unknown route is permanent; a genuinely transient condition is not.
    let missing = harness.get("/api/nope");
    assert_eq!(missing.status(), 404);
    assert_eq!(missing.header("x-should-retry"), Some("false"));
}

// ----------------------------------------------------------------- LAI-05

/// LAI-05, live, after 18 Oct 2026: the one global context for every model is
/// gone (each model saves its own window, Automatic by default). A leftover
/// CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS in the environment must
/// not quietly cap a model below what Automatic plans for it, and what
/// `/v1/models` advertises is still exactly what a load observes.
#[cfg(windows)]
#[test]
fn a_leftover_global_context_never_caps_a_model() {
    let harness = Harness::start_llama(
        "context-set",
        &[("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", "16384")],
    );
    let listed = json_body(harness.get("/v1/models"));
    let models = listed["data"].as_array().expect("a model list");
    assert_eq!(models.len(), 2, "both admitted models are listed: {listed}");
    let mut first = None;
    for model in models {
        let advertised = model["codevalanche"]["contextWindowTokens"]
            .as_u64()
            .unwrap_or_else(|| panic!("an advertised window: {model}"));
        assert!(advertised >= 32_768, "the leftover global value capped the model: {model}");
        assert!(
            model["codevalanche"]["kvCacheType"].is_string(),
            "the KV format is published beside it: {model}",
        );
        first.get_or_insert(advertised);
    }
    harness.assert_load_observes_what_was_advertised(MODEL_A, first.expect("a listed model"));
}

/// With nothing named, the advertised window is the default (32,768), held to
/// the model's own ceiling -- never a silent 8,192. It is exactly what the load
/// then observes.
#[cfg(windows)]
#[test]
fn an_unset_context_setting_advertises_the_default_window() {
    let harness = Harness::start_llama("context-unset", &[]);
    let listed = json_body(harness.get("/v1/models"));
    let mut first = None;
    for model in listed["data"].as_array().expect("a model list") {
        let advertised = model["codevalanche"]["contextWindowTokens"]
            .as_u64()
            .unwrap_or_else(|| panic!("an advertised window: {model}"));
        assert_ne!(advertised, 8_192, "the template default is not an answer: {model}");
        assert!(
            [262_144u64, 131_072, 65_536, 32_768, 16_384, 8_192, 4_096, 2_048]
                .contains(&advertised),
            "the advertised window is a rung of the published ladder: {model}",
        );
        assert!(
            advertised >= 32_768,
            "a machine that can host this suite holds at least the old ceiling: {model}",
        );
        first.get_or_insert(advertised);
    }
    harness.assert_load_observes_what_was_advertised(MODEL_A, first.expect("a listed model"));
}

/// The generic backing seam starts without any plan, so `/v1/models`
/// advertises no window for it rather than a number nothing launches.
#[test]
fn the_generic_backing_seam_advertises_no_unplanned_window() {
    let harness = Harness::start(
        "context-generic",
        &[("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", "16384")],
    );
    let listed = json_body(harness.get("/v1/models"));
    let models = listed["data"].as_array().expect("a model list");
    assert_eq!(models.len(), 2, "both admitted models are listed: {listed}");
    for model in models {
        assert!(model.get("codevalanche").is_none(), "no plan, no advertised window: {model}");
    }
}

// ------------------------------------------------------------------- RC-5

/// RC-5 / Patch C: the engine's own measured timings must reach the client as
/// `usage.codevalanche`, on the terminal frame of a stream and on a buffered
/// answer, through all three facades. The millisecond values are fake-engine's
/// distinctive constants, so a relay that substituted its own clock fails on
/// the VALUE rather than merely on an absence.
#[cfg(windows)]
#[test]
fn engine_measured_timings_reach_every_facade_as_usage_codevalanche() {
    let harness = Harness::start("timings", &[]);
    let expect = |usage: &Value, where_: &str| {
        assert_eq!(usage["codevalanche"]["promptTokens"], json!(7.0), "{where_}: {usage}");
        assert_eq!(usage["codevalanche"]["promptMs"], json!(31.5), "{where_}: {usage}");
        assert_eq!(usage["codevalanche"]["predictedTokens"], json!(20.0), "{where_}: {usage}");
        assert_eq!(usage["codevalanche"]["predictedMs"], json!(640.25), "{where_}: {usage}");
    };

    // OpenAI chat completions, buffered.
    let buffered = json_body(harness
        .post(
            "/v1/chat/completions",
            &json!({
                "model": MODEL_A,
                "messages": [{ "role": "user", "content": "hi" }],
                "stream": false,
            }),
        ));
    expect(&buffered["usage"], "openai chat buffered");

    // OpenAI chat completions, streamed: the extension rides the frame that
    // carries the timings, and [DONE] still closes the stream.
    let streamed = drain(harness.post_stream(
        "/v1/chat/completions",
        &json!({
            "model": MODEL_A,
            "messages": [{ "role": "user", "content": "hi" }],
            "stream": true,
        }),
    ));
    assert!(streamed.contains("data: [DONE]"), "the stream closed: {streamed}");
    let usage_frame = streamed
        .split("\n\n")
        .filter_map(|event| {
            let payload = event.lines().find_map(|line| line.strip_prefix("data: "))?;
            let parsed: Value = serde_json::from_str(payload.trim()).ok()?;
            parsed.get("usage").is_some().then_some(parsed)
        })
        .collect::<Vec<_>>()
        .pop()
        .unwrap_or_else(|| panic!("the stream carried a usage frame: {streamed}"));
    expect(&usage_frame["usage"], "openai chat streamed");

    // Anthropic Messages, buffered.
    let messages = json_body(harness
        .post(
            "/v1/messages",
            &json!({
                "model": MODEL_A,
                "max_tokens": 64,
                "messages": [{ "role": "user", "content": "hi" }],
            }),
        ));
    expect(&messages["usage"], "anthropic messages buffered");

    // Anthropic Messages, streamed: the terminal message_delta.
    let streamed = drain(harness.post_stream(
        "/v1/messages",
        &json!({
            "model": MODEL_A,
            "max_tokens": 64,
            "stream": true,
            "messages": [{ "role": "user", "content": "hi" }],
        }),
    ));
    let delta = streamed
        .split("\n\n")
        .filter_map(|event| {
            let payload = event.lines().find_map(|line| line.strip_prefix("data: "))?;
            let parsed: Value = serde_json::from_str(payload.trim()).ok()?;
            (parsed.get("type").and_then(Value::as_str) == Some("message_delta")).then_some(parsed)
        })
        .collect::<Vec<_>>()
        .pop()
        .unwrap_or_else(|| panic!("the stream carried a message_delta: {streamed}"));
    expect(&delta["usage"], "anthropic messages streamed");
    assert!(streamed.contains("message_stop"), "the stream closed: {streamed}");

    // OpenAI Responses, buffered.
    let responses = json_body(harness
        .post("/v1/responses", &json!({ "model": MODEL_A, "input": "hi" })));
    expect(&responses["usage"], "openai responses buffered");

    // OpenAI Responses, streamed: the response.completed document.
    let streamed = drain(harness.post_stream(
        "/v1/responses",
        &json!({ "model": MODEL_A, "input": "hi", "stream": true }),
    ));
    let completed = streamed
        .split("\n\n")
        .filter_map(|event| {
            let payload = event.lines().find_map(|line| line.strip_prefix("data: "))?;
            let parsed: Value = serde_json::from_str(payload.trim()).ok()?;
            (parsed.get("type").and_then(Value::as_str) == Some("response.completed"))
                .then_some(parsed)
        })
        .collect::<Vec<_>>()
        .pop()
        .unwrap_or_else(|| panic!("the stream carried response.completed: {streamed}"));
    expect(&completed["response"]["usage"], "openai responses streamed");
}

// -------------------------------------------------------------------- F-3

/// F-3: Claude Code's FIRST request to `ANTHROPIC_BASE_URL` is an
/// uncredentialed `HEAD /api/hello`. Until this landed the gate refused it 401
/// before routing (and the route did not exist at all under the native
/// header), so every local Claude run died on `engine_unauthorized` before a
/// token was generated. The probe must answer 200 with no credential — and
/// nothing else may.
#[test]
fn the_uncredentialed_reachability_probe_is_answered_and_nothing_else_is() {
    let harness = Harness::start("hello", &[]);

    // The probe itself: no credential of any kind, both verbs.
    for verb in ["HEAD", "GET"] {
        let response = Harness::agent()
            .request(verb, &format!("{}/api/hello", harness.base))
            .call()
            .unwrap_or_else(|error| panic!("{verb} /api/hello without a credential: {error}"));
        assert_eq!(response.status(), 200, "{verb} /api/hello answers the probe");
    }
    // GET carries the body a probe can parse; HEAD carries none, by HTTP.
    let probed: Value = json_body(
        Harness::agent()
            .get(&format!("{}/api/hello", harness.base))
            .call()
            .expect("the probe answers"),
    );
    assert_eq!(probed["ok"], json!(true));
    assert!(
        probed.get("token").is_none() && probed.get("pid").is_none(),
        "the credential-free probe publishes no identity: {probed}",
    );

    // Presenting the real credential does not turn the probe into a 404.
    assert_eq!(harness.get("/api/hello").status(), 200);

    // The waiver is that ONE route and those two verbs. Everything else still
    // refuses an uncredentialed caller before it routes.
    for (verb, path) in [
        ("GET", "/api/health"),
        ("GET", "/api/tags"),
        ("GET", "/v1/models"),
        ("GET", "/api/runtime/status"),
        ("POST", "/api/hello"),
    ] {
        let refused = Harness::agent()
            .request(verb, &format!("{}{path}", harness.base))
            .call();
        match refused.expect_err("an uncredentialed call is refused") {
            ureq::Error::Status(status, response) => {
                assert_eq!(status, 401, "{verb} {path} stays token-gated");
                let body: Value = json_body(response);
                assert_eq!(body["error"], json!("engine_unauthorized"));
            }
            other => panic!("expected a typed 401 for {verb} {path}, got {other}"),
        }
    }

    // The waiver is the CREDENTIAL only: transport identity still decides
    // first, so an off-box Host or any Origin is refused on the probe too.
    let forbidden_origin = Harness::agent()
        .get(&format!("{}/api/hello", harness.base))
        .set("Origin", "https://example.invalid")
        .call();
    match forbidden_origin.expect_err("an Origin-bearing probe is refused") {
        ureq::Error::Status(status, response) => {
            assert_eq!(status, 403);
            let body: Value = json_body(response);
            assert_eq!(body["error"], json!("engine_forbidden_origin"));
        }
        other => panic!("expected a typed 403, got {other}"),
    }
}

// -------------------------------------------------------------------- F-5

/// F-5: a prompt longer than the loaded context window used to surface as an
/// anonymous `502 upstream_error` in 19 ms — a permanent, caller-fixable
/// condition wearing the shape of a transient infrastructure fault, with the
/// two numbers the engine had measured thrown away. It is now a typed,
/// permanent 400 on every facade, carrying both counts.
#[cfg(windows)]
#[test]
fn a_prompt_over_the_window_is_a_typed_permanent_refusal_on_every_facade() {
    let harness = Harness::start("context-overflow", &[]);

    let assert_typed = |response: ureq::Response, label: &str| {
        assert_eq!(response.status(), 400, "{label} refuses the request, not the infrastructure");
        assert_eq!(
            response.header("x-should-retry"),
            Some("false"),
            "{label}: retrying the same prompt cannot make it fit",
        );
        let body: Value = json_body(response);
        assert_eq!(body["error"]["code"], json!("context_window_exceeded"), "{label}: {body}");
        assert_eq!(body["error"]["type"], json!("invalid_request_error"), "{label}: {body}");
        assert_eq!(body["error"]["requestedTokens"], json!(12_345), "{label}: {body}");
        assert_eq!(body["error"]["effectiveContextTokens"], json!(8_192), "{label}: {body}");
        assert!(
            body["error"]["message"].as_str().is_some_and(|message| message.contains("12345")
                && message.contains("8192")),
            "{label}: the message states what was measured: {body}",
        );
    };

    assert_typed(
        harness.post(
            "/v1/messages",
            &json!({
                "model": MODEL_A,
                "max_tokens": 16,
                "messages": [{ "role": "user", "content": "EXCEED_CONTEXT_SIZE" }],
            }),
        ),
        "/v1/messages",
    );
    assert_typed(
        harness.post("/v1/responses", &json!({ "model": MODEL_A, "input": "EXCEED_CONTEXT_SIZE" })),
        "/v1/responses",
    );
    for route in ["/v1/responses", "/v1/messages"] {
        let body = if route.ends_with("responses") {
            json!({"model":MODEL_A,"input":"EXCEED_CONTEXT_SIZE","stream":true})
        } else {
            json!({"model":MODEL_A,"max_tokens":16,"messages":[{"role":"user","content":"EXCEED_CONTEXT_SIZE"}],"stream":true})
        };
        assert_typed(harness.post(route,&body),route);
    }
    assert_typed(
        harness.post(
            "/v1/chat/completions",
            &json!({
                "model": MODEL_A,
                "messages": [{ "role": "user", "content": "EXCEED_CONTEXT_SIZE" }],
            }),
        ),
        "/v1/chat/completions",
    );

    // A prompt that DOES fit is untouched by any of this.
    let fitting = harness.post(
        "/v1/messages",
        &json!({
            "model": MODEL_A,
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": "hello" }],
        }),
    );
    assert_eq!(fitting.status(), 200);
}

// ------------------------------------------------------- W2-H48 / H07 / A01

/// W2-H48, step 1 — TRACEABILITY. The 2026-09-13 local Codex turn
/// (`run_421_857b1fe2`) spent ten minutes on one `shell` call and the facade
/// that sat in the middle of it wrote NOTHING: the product's event log knew
/// what Codex reported and the engine host knew what llama-server did, and no
/// file anywhere said which of the two the ten minutes belonged to.
///
/// The journal is REDACTED: sizes, counts, ids, tool names, finish reasons and
/// typed codes. A canary in the prompt and the engine's own generated tokens
/// are both asserted ABSENT, so "redacted" is a property of the file rather
/// than of the author's intentions.
#[cfg(windows)]
#[test]
fn every_facade_records_a_redacted_phase_journal_in_the_profile() {
    const CANARY: &str = "REDACTION_CANARY_7f3a91";
    let journal_root = temp_root("facade-journal");
    let journal = journal_root.join("logs").join("engine-control-facade.jsonl");
    let harness = Harness::start(
        "facade-journal",
        &[(
            "CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH",
            journal.to_str().expect("journal path is UTF-8"),
        )],
    );

    let streamed = drain(harness.post_stream(
        "/v1/responses",
        &json!({
            "model": MODEL_A,
            "input": CANARY,
            "stream": true,
            "tools": [
                { "type": "function", "name": "shell", "parameters": { "type": "object" } },
                { "type": "function", "name": "apply_patch", "parameters": { "type": "object" } },
            ],
        }),
    ));
    assert!(streamed.contains("response.completed"), "the run finished: {streamed}");
    let messages = harness.post(
        "/v1/messages",
        &json!({
            "model": MODEL_A,
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": CANARY }],
        }),
    );
    assert_eq!(messages.status(), 200);

    let raw = std::fs::read_to_string(&journal).unwrap_or_else(|error| {
        panic!("the facade wrote its journal at {}: {error}", journal.display())
    });
    assert!(
        !raw.contains(CANARY),
        "the journal carries no prompt text; it contained the canary:\n{raw}",
    );
    assert!(
        !raw.contains("tok0"),
        "the journal carries no generated text; it contained a token:\n{raw}",
    );
    let lines: Vec<Value> = raw
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            serde_json::from_str(line)
                .unwrap_or_else(|error| panic!("every journal line is one JSON document ({error}): {line}"))
        })
        .collect();
    let phase_on = |route: &str, phase: &str| -> Value {
        lines
            .iter()
            .find(|line| line["route"] == json!(route) && line["phase"] == json!(phase))
            .cloned()
            .unwrap_or_else(|| panic!("{route} recorded a `{phase}` phase; journal:\n{raw}"))
    };

    let received = phase_on("/v1/responses", "request.received");
    assert_eq!(received["model"], json!(MODEL_A), "{received}");
    assert_eq!(received["stream"], json!(true), "{received}");
    assert_eq!(received["toolCount"], json!(2), "{received}");
    assert!(
        received["requestBytes"].as_u64().is_some_and(|bytes| bytes > 0),
        "the received size is measured: {received}",
    );
    assert!(
        received["estimatedPromptTokens"].as_u64().is_some_and(|tokens| tokens > 0),
        "the estimate rides beside the exact size: {received}",
    );
    assert!(
        received["requestId"].as_str().is_some_and(|id| id.starts_with("req_")),
        "the journal line joins to /cancel by the minted request id: {received}",
    );

    let first_token = phase_on("/v1/responses", "stream.first_token");
    assert_eq!(first_token["requestId"], received["requestId"], "one request, one id");
    assert!(
        first_token["elapsedMs"].as_u64().is_some(),
        "the moment the model's first token arrived is recorded: {first_token}",
    );

    let completed = phase_on("/v1/responses", "response.completed");
    assert_eq!(completed["promptTokens"], json!(7), "the engine's own count: {completed}");
    assert_eq!(completed["completionTokens"], json!(20), "{completed}");
    assert_eq!(completed["closedBy"], json!("facade"), "{completed}");
    // The streamed line reports the upstream's OWN finish reason and nothing
    // else: this engine's stream carries none, and inventing `stop` here would
    // make the journal say something the engine never said.
    assert!(
        completed.get("finishReason").is_none(),
        "an absent upstream finish reason stays absent: {completed}",
    );

    let anthropic = phase_on("/v1/messages", "request.received");
    assert_eq!(anthropic["model"], json!(MODEL_A), "{anthropic}");
    assert_eq!(anthropic["stream"], json!(false), "{anthropic}");
    let anthropic_done = phase_on("/v1/messages", "response.completed");
    assert_eq!(anthropic_done["promptTokens"], json!(7), "{anthropic_done}");
    assert_eq!(anthropic_done["finishReason"], json!("end_turn"), "{anthropic_done}");

    // Every line of one turn joins on one id, and the ids of two turns differ.
    let ids: BTreeSet<&str> = lines.iter().filter_map(|line| line["requestId"].as_str()).collect();
    assert_eq!(ids.len(), 2, "two turns, two ids; journal:\n{raw}");

    let _ = std::fs::remove_dir_all(&journal_root);
}

/// W2-H48, step 3.i — THE PREFILL GAP. llama-server answers the HTTP request
/// as soon as the task is queued and then says nothing until prefill is done;
/// on the reference system, with 26 of the model's layers on the GPU and a
/// harness prompt of tens of thousands of bytes, that silence lasts MINUTES.
/// Codex 0.154.0's `stream_idle_timeout_ms` (300 s by default) then fires and
/// the turn restarts from the beginning — twice, on 2026-09-13, for seven of
/// the ten minutes.
///
/// The heartbeat has to be a NAMED EVENT, not an SSE comment. Measured against
/// the real `codex.exe` 0.154.0 on 2026-09-14 with `stream_idle_timeout_ms =
/// 5000` and a 20 s gap: a `: keep-alive` comment every 2 s did NOT stop the
/// reconnect (5 attempts, then `idle timeout waiting for SSE`), while a
/// re-emitted `response.in_progress` every 2 s carried the turn through on the
/// FIRST attempt. So this asserts the event, not merely "some bytes".
#[cfg(windows)]
#[test]
fn a_prefill_gap_is_carried_by_named_progress_events_on_every_facade() {
    let harness = Harness::start(
        "prefill-gap",
        &[("CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS", "300")],
    );

    let streamed = drain(harness.post_stream(
        "/v1/responses",
        &json!({ "model": MODEL_A, "input": "PREFILL_DELAY_MS_2500", "stream": true }),
    ));
    let progress = streamed.matches("event: response.in_progress").count();
    assert!(
        progress >= 4,
        "a 2.5 s prefill gap at a 300 ms heartbeat re-states progress; saw {progress}:\n{streamed}",
    );
    assert!(
        streamed.contains("response.completed"),
        "and the real answer still arrives afterwards:\n{streamed}",
    );

    let messages = drain(harness.post_stream(
        "/v1/messages",
        &json!({
            "model": MODEL_A,
            "max_tokens": 16,
            "stream": true,
            "messages": [{ "role": "user", "content": "PREFILL_DELAY_MS_2500" }],
        }),
    ));
    let pings = messages.matches("event: ping").count();
    assert!(
        pings >= 4,
        "the Messages wire's own heartbeat is `ping`; saw {pings}:\n{messages}",
    );
    assert!(messages.contains("message_stop"), "and the answer still lands:\n{messages}");
}

/// W2-H48, the SECOND silence — and the one the prefill heartbeat does not
/// cover by itself.
///
/// Qwen3.8-27B is a thinking model. Before it says anything it emits
/// `reasoning_content` deltas, and at the 2–3 tok/s this machine decodes at
/// under contention (measured 2026-09-14: 2.22 tok/s on a 791-token prompt,
/// 3.13 tok/s on a short one) a few hundred reasoning tokens are MINUTES.
///
/// Those deltas are bytes on the upstream socket, so a heartbeat keyed to
/// upstream silence never fires. The first repair keyed the heartbeat to the
/// CLIENT's last byte, so the client at least heard `response.in_progress`
/// while the model thought.
///
/// M8.3a is the second repair, and it is the one that answers the question the
/// person is actually asking. The Responses wire DOES have a reasoning event;
/// this facade simply was not emitting it, so a 591-second turn showed nothing
/// for its first 449 seconds and then produced everything at once. The thinking
/// now goes out as `response.reasoning_summary_text.delta` as it is thought —
/// which is also why the heartbeat no longer fires during this drill: the
/// client is hearing the model itself, not a substitute for it. The prefill
/// gap, where the upstream really is silent, is still carried by the heartbeat
/// and is asserted by `a_prefill_gap_is_carried_by_named_progress_events_on_every_facade`.
///
/// The Messages wire has a `thinking_delta`, so Claude Code does hear the
/// model think; the drill asserts that it keeps hearing it.
#[cfg(windows)]
#[test]
fn a_thinking_model_that_says_nothing_yet_still_keeps_the_responses_stream_alive() {
    let harness = Harness::start(
        "reasoning-silence",
        // 200 reasoning deltas at the fake engine's 10 ms interval is two
        // seconds of a model that is thinking and has not answered yet.
        &[("CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS", "300")],
    );

    let streamed = drain(harness.post_stream(
        "/v1/responses",
        &json!({ "model": MODEL_A, "input": "REASONING_TOKENS_200", "stream": true }),
    ));
    let thinking = streamed.matches("event: response.reasoning_summary_text.delta").count();
    assert_eq!(
        thinking, 200,
        "every reasoning delta reaches the client as it is produced; saw {thinking}:\n{streamed}",
    );
    assert!(
        streamed.contains("event: response.reasoning_summary_part.added")
            && streamed.contains("event: response.reasoning_summary_text.done"),
        "the reasoning item is opened and closed like any other item:\n{streamed}",
    );
    assert!(
        streamed.contains("think0 ") && streamed.contains("think199 "),
        "the first and the last thought both arrive:\n{streamed}",
    );
    assert!(
        streamed.contains(r#""type":"reasoning""#),
        "and the completed document still carries the reasoning item:\n{streamed}",
    );
    assert!(streamed.contains("response.completed"), "and the answer lands:\n{streamed}");

    let messages = drain(harness.post_stream(
        "/v1/messages",
        &json!({
            "model": MODEL_A,
            "max_tokens": 16,
            "stream": true,
            "messages": [{ "role": "user", "content": "REASONING_TOKENS_200" }],
        }),
    ));
    assert!(
        messages.contains("thinking_delta"),
        "the Messages wire still carries the thinking itself:\n{messages}",
    );
    assert!(messages.contains("message_stop"), "and the answer lands:\n{messages}");
}

#[cfg(windows)]
fn facade_guard_payload(route: &str, prompt: &str) -> Value {
    if route == "/v1/responses" { json!({"model":MODEL_A,"input":prompt,"stream":true}) }
    else { json!({"model":MODEL_A,"max_tokens":64,"messages":[{"role":"user","content":prompt}],"stream":true}) }
}
#[cfg(windows)]
fn facade_guard_documents(stream: &str) -> Vec<Value> {
    stream.lines().filter_map(|line| line.strip_prefix("data: "))
        .filter_map(|line| serde_json::from_str(line).ok()).collect()
}

#[cfg(windows)]
#[test]
fn g2_engine_error_frames_and_crashes_never_become_success_on_either_facade() {
    let harness = Harness::start("g2-stream-failures", &[]);
    for route in ["/v1/responses", "/v1/messages"] {
        for prompt in ["ERROR_FRAME_THEN_DONE", "CRASH_MID_STREAM"] {
            let stream = drain(harness.post_stream(route, &facade_guard_payload(route, prompt)));
            assert!(!stream.contains("event: response.completed"), "{route} {prompt}: {stream}");
            assert!(!stream.contains("event: message_stop"), "{route} {prompt}: {stream}");
            let documents = facade_guard_documents(&stream);
            if route == "/v1/responses" {
                let failed = documents.iter().find(|document| document["type"] == "response.failed").expect("response.failed");
                assert_eq!(failed["response"]["status"], "failed");
                assert!(failed["response"]["error"]["message"].as_str().is_some_and(|message| !message.is_empty()));
            } else {
                assert!(documents.iter().any(|document| document["type"] == "error"), "{stream}");
            }
            if prompt == "CRASH_MID_STREAM" { std::thread::sleep(Duration::from_secs(3)); }
        }
    }
}

#[cfg(windows)]
#[test]
fn g2_late_refusals_preserve_one_response_id_sequence_and_dialect_wording() {
    let harness = Harness::start("g2-late-context", &[("CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS", "300")]);
    for route in ["/v1/responses", "/v1/messages"] {
        let stream = drain(harness.post_stream(route, &facade_guard_payload(route,
            "HEADER_REFUSAL_DELAY_MS_1200 EXCEED_CONTEXT_SIZE")));
        let documents = facade_guard_documents(&stream);
        if route == "/v1/responses" {
            assert_eq!(documents.iter().filter(|document| document["type"] == "response.created").count(), 1, "{stream}");
            assert!(documents.iter().filter(|document| document["type"] == "response.in_progress").count() >= 2, "{stream}");
            let id = documents[0]["response"]["id"].clone();
            for (sequence, document) in documents.iter().enumerate() {
                assert_eq!(document["sequence_number"], sequence as u64, "{stream}");
                assert_eq!(document["response"]["id"], id, "{stream}");
            }
            let failed = documents.last().unwrap();
            assert_eq!(failed["type"], "response.failed");
            assert_eq!(failed["response"]["error"]["code"], "context_length_exceeded");
            assert_eq!(failed["response"]["error"]["source_code"], "context_window_exceeded");
            assert_eq!(failed["response"]["error"]["requestedTokens"], 12345);
        } else {
            let failed = documents.last().unwrap();
            assert_eq!(failed["type"], "error");
            assert_eq!(failed["error"]["type"], "invalid_request_error");
            assert!(failed["error"]["message"].as_str().unwrap().starts_with("prompt is too long: 12345 tokens > 8192 maximum"));
        }
        assert!(!stream.contains("event: response.completed"));
        assert!(!stream.contains("event: message_stop"));
    }
}

#[cfg(windows)]
#[test]
fn g2_template_refusals_are_permanent_but_other_faults_are_not_relabelled() {
    let harness = Harness::start("g2-permanent-refusals", &[]);
    for route in ["/v1/responses", "/v1/messages"] {
        let mut body = facade_guard_payload(route, "TEMPLATE_JINJA_REFUSAL");
        body["stream"] = json!(false);
        let response = harness.post(route, &body);
        assert_eq!(response.status(), 400);
        assert!(response.header("x-should-retry").is_some_and(|header| header == "false"));
        let document = json_body(response);
        assert_eq!(document["error"]["code"], "backing_engine_template_refused");
        assert!(document["error"]["message"].as_str().unwrap().contains("Jinja Exception:"));
        body = facade_guard_payload(route, "NON_TEMPLATE_OOM_REFUSAL");
        body["stream"] = json!(false);
        let response = harness.post(route, &body);
        assert_eq!(response.status(), 502);
        assert_eq!(response.header("x-should-retry"), Some("true"));
    }
}

#[test]
fn prediction_ready_only_never_starts_a_stopped_model() {
    let harness = Harness::start("prediction-ready-only-stopped", &[]);
    assert_eq!(json_body(harness.get("/api/runtime/status"))["readyOnlyPrediction"], true);
    let stopped = harness.post("/v1/chat/completions", &json!({ "model": MODEL_A,
        "messages": [{ "role": "user", "content": "fix_tests" }], "stream": false, "codevalanche_ready_only": true }));
    assert_eq!(stopped.status(), 503);
    assert!(harness.held_tag().is_none(), "a prediction must not load stopped weights");
}

#[cfg(windows)]
#[test]
fn prediction_ready_only_never_starts_or_switches_a_model() {
    let harness = Harness::start_llama("prediction-ready-only", &[]);
    let body = json!({ "model": MODEL_A, "messages": [{ "role": "user", "content": "fix_tests" }],
        "stream": false, "codevalanche_ready_only": true });
    let stopped = harness.post("/v1/chat/completions", &body);
    assert_eq!(stopped.status(), 503, "a prediction must not load stopped weights");
    assert!(harness.held_tag().is_none());
    let started = harness.post("/api/runtime/start", &json!({ "model": MODEL_A }));
    assert_eq!(started.status(), 200, "{}", json_body(started));
    assert_eq!(harness.post("/v1/chat/completions", &body).status(), 200, "an already running model can predict");
    assert_eq!(harness.post("/api/runtime/start", &json!({ "model": MODEL_B })).status(), 200);
    let switched = harness.post("/v1/chat/completions", &body);
    assert_eq!(switched.status(), 503, "a stale prediction must not switch back to its old model");
    assert_eq!(harness.held_tag().as_deref(), Some(MODEL_B));
}
