//! Ș3 (28 Nov 2026): the shape of the AI-connection reads a screen makes that
//! answer the same on every machine, pinned in
//! `contracts/workspace_route_shapes/ai-connections.json`. A renamed, removed
//! or retyped field turns this red. Reads that look at what is installed on the
//! computer (accounts, models, local AI, usage) are left out: their shape
//! would differ from one PC to the next, and they would read the real profile.
//! Regenerate after a deliberate change with
//! `S3_ROUTE_SHAPES_OUT=<that file> cargo test -p codevalanche-ai-connections --features connections --test screen_route_shapes`.
#![cfg(feature = "connections")]
use codevalanche_ai_connections::{
    domain::AiConnections, Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("offline".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("offline".into()) }
}
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("a pinned read must not reach the network")
    }
}

fn route_shape(value: &Value) -> Value {
    match value {
        Value::Null => json!("null"),
        Value::Bool(_) => json!("boolean"),
        Value::Number(_) => json!("number"),
        Value::String(_) => json!("string"),
        Value::Array(items) => {
            let mut merged = serde_json::Map::new();
            let mut scalar: Option<Value> = None;
            for item in items {
                match route_shape(item) {
                    Value::Object(fields) => {
                        for (key, shape) in fields {
                            merged.entry(key).or_insert(shape);
                        }
                    }
                    other => scalar = Some(other),
                }
            }
            if merged.is_empty() { json!([scalar.unwrap_or(json!("empty"))]) } else { json!([Value::Object(merged)]) }
        }
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().cloned().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| { let shape = route_shape(&fields[&key]); (key, shape) }).collect())
        }
    }
}

#[test]
fn screen_reads_keep_their_response_shape() {
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let root = tempfile::tempdir_in(parent).unwrap();
    let ctx = Context::new(root.path().canonicalize().unwrap(), Default::default(), 1_700_000_000_000, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let connections = AiConnections::new(&ctx);
    let mut document = serde_json::Map::new();
    for route in ["/api/codevalanche-desktop/connectors", "/api/codevalanche-desktop/plugins"] {
        let request = Request { method: "GET".into(), path: route.into(), query: Default::default(), headers: Default::default(), body: Value::Null };
        let response = connections.handle(&ctx, &request).expect(route);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert!((200..300).contains(&response.status), "GET {route} answered {}: {body}", response.status);
        document.insert(format!("GET {route}"), json!({"status": response.status, "body": route_shape(&body)}));
    }
    let encoded = format!("{}\n", serde_json::to_string_pretty(&Value::Object(document)).unwrap());
    if let Ok(out) = std::env::var("S3_ROUTE_SHAPES_OUT") {
        std::fs::write(out, encoded).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../contracts/workspace_route_shapes/ai-connections.json"),
    )
    .expect("missing contracts/workspace_route_shapes/ai-connections.json")
    .replace("\r\n", "\n");
    assert_eq!(encoded, committed, "a screen read changed shape: look at the screens that read it, then regenerate (see the comment above)");
}

/// The reads that look at what is installed (accounts, models, local AI,
/// usage), on a computer made up for the test: its home, app data, Codex home
/// and PATH are empty folders under the test profile, so no CLI is found, no
/// `~/.codex` is read and nothing starts. Pinned in
/// `contracts/workspace_route_shapes/ai-connections-machine.json` (and the
/// refusals it shows, in `ai-connections-machine-refusals.json`); regenerate with
/// `S3_MACHINE_SHAPES_OUT=<that folder> cargo test -p codevalanche-ai-connections --features connections --test screen_route_shapes`.
/// The workspace the screen names lives in an empty folder, and the conversation
/// has no connected-service history yet.
struct OneFolder(PathBuf);
impl codevalanche_ai_connections::services::NativeServicesAuthority for OneFolder {
    fn workspace_root(&self, _: &str) -> Result<PathBuf, String> { Ok(self.0.clone()) }
    fn conversation_scope(&self, _: &str, _: &str) -> Result<Option<codevalanche_ai_connections::services::ServiceScope>, String> { Ok(None) }
}

/// The made-up computer is offline: every request answers like a network that
/// is down, the same way every time, and is noted so the test can say what it
/// tried to reach. Nothing leaves the machine.
#[derive(Default)]
struct DownNetwork(std::sync::Mutex<std::collections::BTreeSet<String>>);
impl HttpTransport for DownNetwork {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.0.lock().unwrap().insert(format!("{} ({})", request.url.split('?').next().unwrap_or_default(), request.purpose));
        Err(TransportError::Upstream)
    }
}

#[test]
fn machine_reads_keep_their_response_shape_on_an_empty_computer() {
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let root = tempfile::tempdir_in(parent).unwrap();
    let root = root.path().canonicalize().unwrap();
    let folder = |name: &str| {
        let path = root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        path.to_string_lossy().into_owned()
    };
    let env: std::collections::BTreeMap<String, String> = [
        ("HOME", folder("home")),
        ("USERPROFILE", folder("home")),
        ("APPDATA", folder("appdata")),
        ("LOCALAPPDATA", folder("localappdata")),
        ("CODEX_HOME", folder("codex-home")),
        ("CODEVALANCHE_DESKTOP_CODEX_HOME", folder("codex-home")),
        ("PATH", folder("empty-bin")),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), value))
    .collect();
    let profile = PathBuf::from(folder("profile"));
    let network = Arc::new(DownNetwork::default());
    let ctx = Context::new(profile, env, 1_700_000_000_000, network.clone(), Arc::new(Offline)).unwrap();
    let connections = AiConnections::new(&ctx).with_services_authority(Arc::new(OneFolder(PathBuf::from(folder("workspace")))));
    // Each read with the query its screen sends.
    let routes: [(&str, &[(&str, &str)]); 13] = [
        ("/api/codevalanche-desktop/claude/accounts", &[]),
        ("/api/codevalanche-desktop/claude/auth", &[]),
        ("/api/codevalanche-desktop/codex/accounts", &[]),
        ("/api/codevalanche-desktop/codex/auth", &[]),
        ("/api/codevalanche-desktop/codex/history-separation", &[]),
        ("/api/codevalanche-desktop/connected-services", &[("workspaceId", "ws_shape"), ("conversationId", "cwc_shape")]),
        ("/api/codevalanche-desktop/local-ai", &[]),
        ("/api/codevalanche-desktop/models", &[]),
        ("/api/codevalanche-desktop/providers/inventory", &[]),
        ("/api/codevalanche-desktop/providers/status", &[]),
        ("/api/codevalanche-desktop/providers/qualification", &[]),
        ("/api/codevalanche-desktop/providers/qualification/updates/active", &[("cliId", "codex")]),
        ("/api/codevalanche-desktop/usage", &[]),
    ];
    // Two refusals are pinned on their own document, and any other read that
    // stops answering 2xx is red:
    // - a computer without the Codex runtime answers its sign-in check with
    //   "unavailable" (503), which is what the screen shows there;
    // - the CLI update check answers "state unknown" (503) without the app's
    //   activity owner, which would bring the live local engine into the test.
    const REFUSED: &[&str] = &[
        "/api/codevalanche-desktop/codex/auth",
        "/api/codevalanche-desktop/providers/qualification/updates/active",
    ];
    let read_all = || {
        let (mut document, mut refusals) = (serde_json::Map::new(), serde_json::Map::new());
        for (route, query) in routes {
            let query = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            let request = Request { method: "GET".into(), path: route.into(), query, headers: Default::default(), body: Value::Null };
            let response = connections.handle(&ctx, &request).unwrap_or_else(|| panic!("GET {route} has no owner"));
            let body: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
            let entry = json!({"status": response.status, "body": route_shape(&body)});
            if (200..300).contains(&response.status) {
                document.insert(format!("GET {route}"), entry);
            } else {
                assert!(REFUSED.contains(&route), "GET {route} answered {}: {body}", response.status);
                refusals.insert(format!("GET {route}"), entry);
            }
        }
        (Value::Object(document), Value::Object(refusals))
    };
    let first = read_all();
    eprintln!("asked the (down) network for: {:?}", network.0.lock().unwrap());
    assert_eq!(first, read_all(), "a machine read answered a different shape the second time: it is not deterministic");
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../contracts/workspace_route_shapes");
    for (name, value) in [("ai-connections-machine.json", &first.0), ("ai-connections-machine-refusals.json", &first.1)] {
        let encoded = format!("{}\n", serde_json::to_string_pretty(value).unwrap());
        if let Ok(out) = std::env::var("S3_MACHINE_SHAPES_OUT") {
            std::fs::write(PathBuf::from(out).join(name), encoded).unwrap();
            continue;
        }
        let committed = std::fs::read_to_string(folder.join(name))
            .unwrap_or_else(|_| panic!("missing contracts/workspace_route_shapes/{name}"))
            .replace("\r\n", "\n");
        assert_eq!(encoded, committed, "{name}: a machine read changed shape or stopped answering: look at the screens that read it, then regenerate (see the comment above)");
    }
}
