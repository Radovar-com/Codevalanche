use super::*;
use crate::proxy::http_ingress::session::{AdmittedSession, SessionSource};
use http::{HeaderMap, Uri};
use serde_json::Value;

/// Node's route answers (scripts/fn8/generate-live-state-vectors.mts).
const VECTORS: &str = include_str!("../../../tests/fixtures/fn8/live-state-vectors.json");

struct Reader;
impl ExtensionHandler for Reader {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == BOOT_TIMELINE
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(ExtensionResponse { status: 299, headers: Vec::new(), body: b"reader".to_vec() })
    }
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "fn8".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

fn call(handler: &BootTimeline, method: Method) -> ExtensionResponse {
    let uri: Uri = BOOT_TIMELINE.parse().unwrap();
    let (headers, session) = (HeaderMap::new(), session());
    let request = ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "desktop.settings_read", session: &session, body: b"" };
    handler.serve(&request).unwrap()
}

#[test]
fn native_boot_timeline_ignores_the_retired_node_executable() {
    let root = std::env::temp_dir().join(format!("fn8-row-{}-{:?}", std::process::id(), std::thread::current().id()));
    std::fs::create_dir_all(&root).unwrap();
    let host = root.join("kernel-host");
    std::fs::write(&host, b"").unwrap();
    let (host_text, root_text) = (host.to_str().unwrap().to_owned(), root.to_str().unwrap().to_owned());
    let mut env: HashMap<&str, &str> = HashMap::from([
        (FLAG, "1"),
        (rust_domains::FLAG, "1"),
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", host_text.as_str()),
        ("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY", root_text.as_str()),
    ]);
    assert!(build(&env).is_some(), "no Node named: the shell answers");
    env.insert(NODE_EXECUTABLE, "");
    assert!(build(&env).is_some(), "the native payload's empty Node path");
    env.insert(NODE_EXECUTABLE, "/opt/node/bin/node");
    assert!(build(&env).is_some(), "a stale Node executable must not take over boot diagnostics");
    env.remove(NODE_EXECUTABLE);
    env.insert(rust_domains::FLAG, "0");
    assert!(build(&env).is_none(), "the native GET owner is still required");
    env.insert(rust_domains::FLAG, "1");
    env.insert(FLAG, "0");
    assert!(build(&env).is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn native_boot_timeline_preserves_its_interactive_contract_and_get_owner() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let handler = BootTimeline::with_latch(Arc::new(Reader), Arc::new(AtomicBool::new(false)));
    let initial_get = call(&handler, Method::GET);
    assert_eq!(initial_get.status, 299);
    assert_eq!(initial_get.body, b"reader");
    for expected in vectors["interactive"].as_array().unwrap() {
        let response = call(&handler, Method::POST);
        assert_eq!(u64::from(response.status), expected["status"].as_u64().unwrap());
        assert_eq!(response.body, expected["body"].as_str().unwrap().as_bytes());
        assert_eq!(response.headers, vec![("content-type".into(), "application/json".into())]);
    }
}

#[test]
fn information_boot_post() {
    let mut total = 0;
    for (seen, outcome) in [(false, "marked"), (true, "already-marked")] {
        let emit = || {
            let handler = BootTimeline::with_latch(Arc::new(Reader), Arc::new(AtomicBool::new(seen)));
            let reply = call(&handler, Method::POST);
            assert_eq!(reply.headers, vec![("content-type".to_owned(), "application/json".to_owned())]);
            (reply.status, serde_json::from_slice::<Value>(&reply.body).unwrap())
        };
        assert_eq!(emit().1["outcome"], outcome);
        total += wire::verify_message("signal", 200, Signal::schema(), 2, emit);
    }
    assert_eq!(total, 14);
    let handler = BootTimeline::with_latch(Arc::new(Reader), Arc::new(AtomicBool::new(false)));
    let (read, action) = handler.methods()[0];
    println!("\nCV_INFO_ROUTE {}", serde_json::json!({"id":"bootRead","method":read,"path":BOOT_TIMELINE,
        "action":action,"requestBytes":handler.max_body(&Method::GET,action),"statuses":[200],"deadlines":{"nativeMs":null}}));
    let (method, action) = handler.methods()[1];
    println!("\nCV_INFO_ROUTE {}", serde_json::json!({"id":"bootSignal","mutations":total,"method":method,
        "action":action,"path":BOOT_TIMELINE,"requestBytes":handler.max_body(&Method::POST,action),
        "body":"ignored","responses":{"200":Signal::schema()},"deadlines":{"nativeMs":null}}));
}
