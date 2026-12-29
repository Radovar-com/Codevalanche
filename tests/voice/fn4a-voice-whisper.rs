//! Real, local Whisper qualification. This transport is a test host adapter,
//! not a second product HTTP authority or runtime process supervisor.
use codevalanche_voice::transcription::{
    self, Decoding, HttpResponse, PreparedRequest, Request, Target, Transport, TransportFailure,
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
static WHISPER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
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
fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}
#[test]
fn real_pinned_whisper_transcribes_the_generated_corpus_as_the_engine_answers_it() {
    let _lock = WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let (_server, target, load_ms, receipt) = load_whisper_server();
    let test_root = root().join("scratchpad/fn4a-whisper-test");
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(root().join("scratchpad/fn4a-voice-corpus/manifest.json")).unwrap(),
    )
    .unwrap();
    // The Windows voice reads a known English sentence: that is what must be heard.
    let sentence = manifest
        .as_array()
        .unwrap()
        .iter()
        .find(|clip| clip["language"] == "en" && clip["reference"].is_string());
    assert!(
        sentence.is_some() || !cfg!(windows),
        "Generate the corpus on a computer with a Windows voice: it has no English sentence"
    );
    let mut results = vec![];
    for clip in manifest.as_array().unwrap() {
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
        // What the engine itself puts on the wire for this clip.
        let raw = LoopbackTransport
            .post(&transcription::prepare(&target, &input), &AtomicBool::new(false))
            .unwrap();
        assert_eq!(raw.status, 200, "{}", clip["name"]);
        let raw: Value = serde_json::from_slice(&raw.body).unwrap();
        let heard = raw["text"].as_str().unwrap().trim();
        let result = transcription::transcribe(
            &mut LoopbackTransport,
            &target,
            &input,
            &AtomicBool::new(false),
        );
        if clip["language"] != "auto" {
            assert!(
                result.is_ok(),
                "A spoken corpus clip must reach actual Whisper decoding: {}",
                clip["name"]
            );
        }
        match &result {
            Ok(value) => {
                assert_eq!(value.text, heard, "{}", clip["name"]);
                assert_eq!(value.engine, target.label);
                assert!(value.no_speech_probability.is_some(), "{}", clip["name"]);
                assert!(value.avg_logprob.is_some(), "{}", clip["name"]);
            }
            Err(error) => {
                assert_eq!(error.kind, "empty", "{}", clip["name"]);
                assert!(heard.is_empty(), "{}", clip["name"]);
            }
        }
        if sentence == Some(clip) {
            // The words are judged on the request the app sends for a finished phrase: the whole window,
            // with the fallback on. The short window above is quick, but this model mishears in it.
            let patient = Target { timeout_ms: Some(300_000), ..target.clone() };
            let phrase = Request {
                decoding: Some(Decoding {
                    response_format: Some("verbose_json".into()),
                    audio_ctx: None,
                    temperature_increment: None,
                }),
                ..input
            };
            let heard = transcription::transcribe(&mut LoopbackTransport, &patient, &phrase, &AtomicBool::new(false)).unwrap();
            assert_eq!(words(&heard.text), words(clip["reference"].as_str().unwrap()));
            assert_eq!(heard.detected_language.as_deref(), Some("en"));
        }
        results.push(json!({"name":clip["name"],"result":result.as_ref().ok(),"error":result.as_ref().err()}));
        println!("Whisper heard {}", clip["name"]);
    }
    let result = json!({"platform":std::env::consts::OS,"engine":receipt["engine"],"commit":receipt["commit"],"modelSha256":receipt["model"]["sha256"],"loadUntilListenMs":load_ms,"results":results,"limits":"Silence/noise are raw transport probes; product activity gating is qualified separately."});
    std::fs::write(
        test_root.join("transcription-corpus.json"),
        serde_json::to_vec_pretty(&result).unwrap(),
    )
    .unwrap();
}
