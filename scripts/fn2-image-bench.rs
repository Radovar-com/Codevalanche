//! Test-only in-process image handler benchmark. Never a product IPC adapter.
use codevalanche_ai_connections::{
    image_proxy::ImageProxy, transport::NativeTransport, Context, HttpRequest, HttpResponse,
    HttpStreamResponse, HttpTransport, Request, TransportError,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Instant,
};
#[path = "../tests/chat/fn2-image-oracle-support.rs"]
mod support;
struct Payload {
    bytes: Arc<Vec<u8>>,
    calls: Arc<AtomicUsize>,
}
impl HttpTransport for Payload {
    fn execute(&self, r: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(r.purpose, "artifact_download");
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::from([
                ("content-type".into(), "image/png".into()),
                ("content-length".into(), self.bytes.len().to_string()),
            ]),
            body: self.bytes.as_ref().clone(),
        })
    }
}
struct Loopback {
    endpoint: String,
    inner: NativeTransport,
    calls: Arc<AtomicUsize>,
}
impl HttpTransport for Loopback {
    fn stream(&self, mut r: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        assert_eq!(r.purpose, "artifact_download");
        self.calls.fetch_add(1, Ordering::SeqCst);
        r.url = self.endpoint.clone();
        r.purpose = "loopback_runtime";
        self.inner.stream(r)
    }
    fn execute(&self, mut r: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(r.purpose, "artifact_download");
        self.calls.fetch_add(1, Ordering::SeqCst);
        r.url = self.endpoint.clone();
        r.purpose = "loopback_runtime";
        self.inner.execute(r)
    }
}
fn request(raw: &str) -> Request {
    let mut r = Request::new("GET", "/api/codevalanche-desktop/image-proxy", Value::Null);
    r.query.insert("url".into(), raw.into());
    r
}
fn stats(mut samples: Vec<f64>, warmup: usize) -> Value {
    samples.sort_by(f64::total_cmp);
    let n = samples.len();
    let median = if n % 2 == 0 {
        (samples[n / 2 - 1] + samples[n / 2]) / 2.0
    } else {
        samples[n / 2]
    };
    let p95 = samples[((n as f64 * 0.95).ceil() as usize).saturating_sub(1)];
    json!({"warmup":warmup,"samples":n,"medianMs":median,"p95Ms":p95,"minMs":samples[0],"maxMs":samples[n-1],"sortedSamplesMs":samples})
}
fn phase(
    ctx: &Context,
    payload: &[u8],
    raw: &str,
    cold: bool,
    warmup: usize,
    samples: usize,
    calls: &AtomicUsize,
) -> Value {
    let proxy = ImageProxy::new();
    let before = calls.load(Ordering::SeqCst);
    let mut measured = Vec::new();
    let mut first_digest = None;
    if !cold {
        let r = proxy.handle(ctx, &request(raw)).unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.body, payload);
        first_digest = Some(support::sha256(&r.body));
    }
    for i in 0..warmup + samples {
        let r = request(&if cold {
            format!("{raw}?sample={i}")
        } else {
            raw.into()
        });
        let start = Instant::now();
        let response = proxy.handle(ctx, &r).unwrap();
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(response.status, 200);
        assert_eq!(
            response.headers.get("content-type").map(String::as_str),
            Some("image/png")
        );
        assert_eq!(response.body, payload);
        if first_digest.is_none() {
            first_digest = Some(support::sha256(&response.body));
        }
        std::hint::black_box(&response.body);
        if i >= warmup {
            measured.push(elapsed)
        }
    }
    let dispatched = calls.load(Ordering::SeqCst) - before;
    assert_eq!(dispatched, if cold { warmup + samples } else { 1 });
    let mut value = stats(measured, warmup);
    value["upstreamRequests"] = dispatched.into();
    value["sha256"] = first_digest.unwrap().into();
    value["allSamplesByteEqual"] = true.into();
    value
}
fn contained(root: &Path, path: &str) -> PathBuf {
    let path = std::fs::canonicalize(path).unwrap();
    assert!(
        path.starts_with(root),
        "benchmark artifact must stay under this worktree"
    );
    path
}
fn main() {
    let config_path = std::env::args().nth(1).expect("configuration JSON path");
    let root =
        std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")).unwrap();
    let config_path = contained(&root, &config_path);
    let config: Value = serde_json::from_slice(&std::fs::read(config_path).unwrap()).unwrap();
    let warmup = config["warmup"].as_u64().unwrap() as usize;
    let samples = config["samples"].as_u64().unwrap() as usize;
    assert!(warmup >= 50 && samples >= 500);
    let mode = config["mode"].as_str().unwrap();
    assert!(["deterministic_mock", "real_loopback_transport"].contains(&mode));
    let mut output = Vec::new();
    for case in config["cases"].as_array().unwrap() {
        let bytes =
            Arc::new(std::fs::read(contained(&root, case["path"].as_str().unwrap())).unwrap());
        assert_eq!(support::sha256(&bytes), case["sha256"]);
        let calls = Arc::new(AtomicUsize::new(0));
        let transport: Arc<dyn HttpTransport> = if mode == "deterministic_mock" {
            Arc::new(Payload {
                bytes: bytes.clone(),
                calls: calls.clone(),
            })
        } else {
            Arc::new(Loopback {
                endpoint: case["endpoint"].as_str().unwrap().into(),
                inner: NativeTransport::new().unwrap(),
                calls: calls.clone(),
            })
        };
        let (_profile, ctx) = support::context(transport);
        let raw = format!(
            "https://images.example.test/{}.png",
            case["id"].as_str().unwrap()
        );
        let cold = phase(&ctx, &bytes, &raw, true, warmup, samples, &calls);
        let warm = phase(&ctx, &bytes, &raw, false, warmup, samples, &calls);
        output.push(json!({"id":case["id"],"size":bytes.len(),"sha256":case["sha256"],"coldCache":cold,"warmCache":warm}));
    }
    let result = json!({"owner":"native Rust ImageProxy::handle","mode":mode,"profile":if cfg!(debug_assertions){"debug"}else{"release"},"fullIngressHttp":false,"publicDnsAndTls":false,"cases":output});
    let out = PathBuf::from(config["outputPath"].as_str().unwrap());
    assert!(
        out.is_absolute()
            && std::fs::canonicalize(out.parent().unwrap())
                .unwrap()
                .starts_with(&root)
    );
    codevalanche_ai_connections::storage::write_json_atomic(&out, &result).unwrap();
    println!(
        "{}",
        json!({"written":out,"cases":result["cases"].as_array().unwrap().len(),"mode":mode})
    );
}
