//! Real, local Whisper qualification. This transport is a test host adapter,
//! not a second product HTTP authority or runtime process supervisor.
use codevalanche_voice::transcription::{
    self, Decoding, HttpResponse, PreparedRequest, Request, Target, Transport, TransportFailure,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
static WHISPER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
#[cfg(windows)]
#[path = "fn4a-voice-asr-control.rs"]
mod asr_control;
#[cfg(windows)]
#[cfg_attr(not(feature = "voice-measurements"), allow(dead_code))]
#[path = "fn4a-voice-asr-qualification.rs"]
mod asr_qualification;
#[cfg(windows)]
#[cfg_attr(not(feature = "voice-measurements"), allow(dead_code))]
#[path = "fn4a-voice-process-control.rs"]
mod process_control;
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}
struct OwnedServer(Child);
impl Drop for OwnedServer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
struct LoopbackTransport;
#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpBodyObservation {
    headers_ms: Option<f64>,
    body_complete_ms: Option<f64>,
    eof_ms: Option<f64>,
    content_length: Option<usize>,
    response_headers: Option<String>,
    received_body_bytes: usize,
}
#[derive(Default)]
struct MeasuredTransport {
    post_ms: f64,
}
impl Transport for MeasuredTransport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        cancel: &AtomicBool,
    ) -> Result<HttpResponse, TransportFailure> {
        let started = Instant::now();
        let response = LoopbackTransport.post(request, cancel);
        self.post_ms = started.elapsed().as_secs_f64() * 1000.;
        response
    }
}
struct MemoryTransport<'a> {
    body: &'a [u8],
}
impl Transport for MemoryTransport<'_> {
    fn post(
        &mut self,
        request: &PreparedRequest,
        _cancel: &AtomicBool,
    ) -> Result<HttpResponse, TransportFailure> {
        std::hint::black_box(
            request
                .encode_multipart("----formdata-undici-fn4alatency")
                .map_err(|_| TransportFailure::Unavailable)?,
        );
        Ok(HttpResponse {
            status: 200,
            body: self.body.to_vec(),
        })
    }
}
impl Transport for LoopbackTransport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        cancel: &AtomicBool,
    ) -> Result<HttpResponse, TransportFailure> {
        self.post_observed(request, cancel, None)
    }
}
impl LoopbackTransport {
    fn post_observed(
        &mut self,
        request: &PreparedRequest,
        cancel: &AtomicBool,
        mut observation: Option<&mut HttpBodyObservation>,
    ) -> Result<HttpResponse, TransportFailure> {
        let url = url::Url::parse(&request.url).map_err(|_| TransportFailure::Unavailable)?;
        if url.host_str() != Some("127.0.0.1") {
            return Err(TransportFailure::Unavailable);
        }
        let address: SocketAddr = format!("127.0.0.1:{}", url.port().unwrap())
            .parse()
            .unwrap();
        let started = Instant::now();
        let deadline = Duration::from_millis(request.timeout_ms);
        let mut stream = TcpStream::connect_timeout(&address, deadline)
            .map_err(|_| TransportFailure::Unavailable)?;
        // Match Node 24.24.0's builtin HTTP Agent default noDelay=true.
        stream
            .set_nodelay(true)
            .map_err(|_| TransportFailure::Unavailable)?;
        stream
            .set_write_timeout(Some(deadline))
            .map_err(|_| TransportFailure::Unavailable)?;
        let boundary = "fn4a-test-host-adapter";
        let body = request
            .encode_multipart(boundary)
            .map_err(|_| TransportFailure::Unavailable)?;
        let mut headers=format!("POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: multipart/form-data; boundary={}\r\nContent-Length: {}\r\nConnection: close\r\n",url.path(),address,boundary,body.len());
        for (name, value) in &request.headers {
            headers.push_str(&format!("{name}: {value}\r\n"));
        }
        headers.push_str("\r\n");
        stream
            .write_all(headers.as_bytes())
            .and_then(|_| stream.write_all(&body))
            .map_err(|_| TransportFailure::Unavailable)?;
        let mut response = vec![];
        let mut buffer = [0u8; 65536];
        let mut body_start = None;
        loop {
            if cancel.load(Ordering::Relaxed) || started.elapsed() >= deadline {
                return Err(TransportFailure::Aborted);
            }
            stream
                .set_read_timeout(Some(deadline - started.elapsed()))
                .map_err(|_| TransportFailure::Unavailable)?;
            let count = stream
                .read(&mut buffer)
                .map_err(|_| TransportFailure::Unavailable)?;
            if count == 0 {
                if let Some(metrics) = observation.as_deref_mut() {
                    metrics.eof_ms = Some(started.elapsed().as_secs_f64() * 1000.);
                }
                break;
            }
            response.extend_from_slice(&buffer[..count]);
            if response.len() > 16 * 1024 * 1024 {
                return Err(TransportFailure::Unavailable);
            }
            if let Some(metrics) = observation.as_deref_mut() {
                if body_start.is_none() {
                    if let Some(end) = response.windows(4).position(|part| part == b"\r\n\r\n") {
                        let headers = std::str::from_utf8(&response[..end])
                            .map_err(|_| TransportFailure::Unavailable)?;
                        metrics.headers_ms = Some(started.elapsed().as_secs_f64() * 1000.);
                        metrics.response_headers = Some(headers.to_owned());
                        metrics.content_length = headers
                            .lines()
                            .filter_map(|line| line.split_once(':'))
                            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, value)| value.trim().parse().ok());
                        body_start = Some(end + 4);
                    }
                }
                if let Some(start) = body_start {
                    metrics.received_body_bytes = response.len() - start;
                    if metrics.body_complete_ms.is_none()
                        && metrics
                            .content_length
                            .is_some_and(|length| metrics.received_body_bytes >= length)
                    {
                        metrics.body_complete_ms = Some(started.elapsed().as_secs_f64() * 1000.);
                    }
                }
            }
        }
        let end = response
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .ok_or(TransportFailure::Unavailable)?;
        let headers =
            std::str::from_utf8(&response[..end]).map_err(|_| TransportFailure::Unavailable)?;
        let status = headers
            .lines()
            .next()
            .and_then(|line| line.split(' ').nth(1))
            .and_then(|status| status.parse().ok())
            .ok_or(TransportFailure::Unavailable)?;
        Ok(HttpResponse {
            status,
            body: response[end + 4..].to_vec(),
        })
    }
}

#[test]
fn diagnose_one_real_whisper_response_body_completion_against_connection_eof() {
    let _lock = WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let (_server, target, load_ms, receipt) = load_whisper_server();
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(root().join("scratchpad/fn4a-voice-corpus/manifest.json")).unwrap(),
    )
    .unwrap();
    let clip = &manifest.as_array().unwrap()[0];
    let input = Request {
        wav: std::fs::read(clip["wav"].as_str().unwrap()).unwrap(),
        language_tag: Some("en".into()),
        vocabulary_hint: None,
        decoding: Some(Decoding {
            response_format: Some("verbose_json".into()),
            audio_ctx: Some(400.),
            temperature_increment: Some(0.),
        }),
    };
    let mut observed = HttpBodyObservation::default();
    let response = LoopbackTransport
        .post_observed(
            &transcription::prepare(&target, &input),
            &AtomicBool::new(false),
            Some(&mut observed),
        )
        .unwrap();
    let payload: Value = serde_json::from_slice(&response.body).unwrap();
    let eof_tail_ms = observed
        .eof_ms
        .zip(observed.body_complete_ms)
        .map(|(eof, body)| eof - body);
    let result = json!({"protocol":"ONE untimed inference on a fresh owned pinned Whisper process. Same TCP_NODELAY, Connection:close and request bytes as current test transport. Observe header arrival, declared Content-Length completion and EOF on the SAME connection, continue reading all bytes to EOF. No endpoint speedup/qualification claimed from this diagnostic.","modelSha256":receipt["model"]["sha256"],"serverLoadUntilListenMs":load_ms,"clip":clip["name"],"status":response.status,"observation":observed,"eofTailMs":eof_tail_ms,"responseBodyBytes":response.body.len(),"text":payload["text"]});
    std::fs::write(
        root().join("scratchpad/fn4a-whisper-test/http-body-eof-diagnostic.json"),
        serde_json::to_vec_pretty(&result).unwrap(),
    )
    .unwrap();
    println!("{result}");
    assert_eq!(response.status, 200);
    assert_eq!(observed.content_length, Some(response.body.len()));
    assert!(!payload["text"].as_str().unwrap().trim().is_empty());
}
fn node() -> PathBuf {
    std::env::var_os("FN4A_NODE_EXE").map_or_else(
        || root().join("scratchpad/fn4a-tools/node-v24.24.0-win-x64/node.exe"),
        PathBuf::from,
    )
}
fn ts(target: &Target, input: &Request) -> Value {
    oracle(json!({"op":"transcribe","realHttp":true,"target":target,"input":input}))
}
fn oracle(request: Value) -> Value {
    let mut child =
        Command::new(node())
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
        .write_all(
            request.to_string().as_bytes(),
        )
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn load_whisper_server() -> (OwnedServer, Target, f64, Value) {
    let test_root = root().join("scratchpad/fn4a-whisper-test");
    let receipt: Value = serde_json::from_slice(
        &std::fs::read(test_root.join("receipt.json"))
            .expect("Run fn4a-voice-download-whisper.mts first"),
    )
    .unwrap();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut command = Command::new(receipt["executable"].as_str().unwrap());
    command
        .current_dir(&test_root)
        .env("GGML_BACKEND_PATH", "")
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--model",
            receipt["model"]["path"].as_str().unwrap(),
            "--language",
            "auto",
            "--no-gpu",
            "--threads",
            "4",
            "--processors",
            "1",
            "--request-path",
            "/v1/audio",
            "--inference-path",
            "/transcriptions",
        ])
        .stdin(Stdio::null())
        .stdout(std::fs::File::create(test_root.join("server-stdout.log")).unwrap())
        .stderr(std::fs::File::create(test_root.join("server-stderr.log")).unwrap());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut server = OwnedServer(command.spawn().unwrap());
    let started = Instant::now();
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(
            started.elapsed() < Duration::from_secs(90),
            "Whisper did not listen"
        );
        assert!(
            server.0.try_wait().unwrap().is_none(),
            "Whisper exited; inspect test server logs"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let load_ms = started.elapsed().as_secs_f64() * 1000.;
    let target = Target {
        base_url: format!("http://127.0.0.1:{port}/v1"),
        model: "whisper-large-v3-turbo-q5".into(),
        api_key: None,
        label: "FN-4a Whisper v1.9.2 CPU".into(),
        timeout_ms: Some(90000),
    };
    (server, target, load_ms, receipt)
}
#[test]
fn real_pinned_whisper_transcribes_the_generated_corpus_identically_through_ts_and_rust() {
    let _lock = WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let (_server, target, load_ms, receipt) = load_whisper_server();
    let test_root = root().join("scratchpad/fn4a-whisper-test");
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(root().join("scratchpad/fn4a-voice-corpus/manifest.json")).unwrap(),
    )
    .unwrap();
    let mut results = vec![];
    for (index, clip) in manifest.as_array().unwrap().iter().enumerate() {
        let input = Request {
            wav: std::fs::read(clip["wav"].as_str().unwrap()).unwrap(),
            language_tag: clip["language"]
                .as_str()
                .filter(|value| *value != "auto")
                .map(str::to_owned),
            vocabulary_hint: None,
            decoding: Some(Decoding {
                response_format: Some("verbose_json".into()),
                audio_ctx: Some(400.),
                temperature_increment: Some(0.),
            }),
        };
        let mut rust = None;
        let mut want = None;
        let mut rust_ms = 0.;
        let mut ts_ms = 0.;
        for side in 0..2 {
            if (side + index) % 2 == 0 {
                let started = Instant::now();
                want = Some(ts(&target, &input));
                ts_ms = started.elapsed().as_secs_f64() * 1000.;
            } else {
                let started = Instant::now();
                rust = Some(transcription::transcribe(
                    &mut LoopbackTransport,
                    &target,
                    &input,
                    &AtomicBool::new(false),
                ));
                rust_ms = started.elapsed().as_secs_f64() * 1000.;
            }
        }
        let actual = match rust.unwrap() {
            Ok(value) => {
                let mut result = serde_json::to_value(&value).unwrap();
                // The engine puts a line end between segments. The page joins them, TypeScript did it itself.
                result["text"] = oracle(json!({"op":"join","text":value.text}));
                // Only the native side reads the segment scores.
                for score in ["noSpeechProbability", "avgLogprob"] {
                    let removed = result.as_object_mut().unwrap().remove(score);
                    assert!(removed.is_some_and(|score| score.is_f64()), "{score} missing: {}", clip["name"]);
                }
                json!({"ok":true,"result":result})
            }
            Err(error) => json!({"ok":false,"error":error}),
        };
        let want = want.unwrap();
        let expected = if want["ok"] == true {
            json!({"ok":true,"result":want["result"]})
        } else {
            json!({"ok":false,"error":want["error"]})
        };
        if clip["language"] != "auto" {
            assert_eq!(
                actual["ok"], true,
                "A spoken corpus clip must reach actual Whisper decoding: {} -> {actual}",
                clip["name"]
            );
        }
        assert_eq!(actual, expected, "{}", clip["name"]);
        results.push(json!({"name":clip["name"],"result":actual,"exact":true,"rustMs":rust_ms,"tsIncludingOracleStartupMs":ts_ms}));
        println!("Whisper parity {}", clip["name"]);
    }
    let result = json!({"platform":std::env::consts::OS,"engine":receipt["engine"],"commit":receipt["commit"],"modelSha256":receipt["model"]["sha256"],"loadUntilListenMs":load_ms,"results":results,"limits":"Correctness qualification. TS timings include per-clip process startup, so these values are not a fair TS/Rust latency comparison. Silence/noise are raw transport probes; product activity gating is qualified separately."});
    std::fs::write(
        test_root.join("transcription-parity.json"),
        serde_json::to_vec_pretty(&result).unwrap(),
    )
    .unwrap();
}

// A measurement: it times both sides on four physical cores, and compares with
// audit/FN-4a/voice-transcription-windows.json, which is not in this repository.
#[cfg(all(windows, feature = "voice-measurements"))]
#[test]
fn retained_transcription_peers_measure_the_same_whisper_without_oracle_startup() {
    asr_qualification::run_predeclared_comparison();
}
