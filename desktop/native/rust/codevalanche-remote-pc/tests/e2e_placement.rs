//! Several PCs, part 6, end to end: "Run on: automatic" with two real
//! composed bridge hosts on 127.0.0.1 over pinned TLS. Both have the same
//! project (same repoKey) and the model; one is busy, one is calm. This PC
//! picks the calm one, sends the run into the calm PC's own copy of the
//! project, and the busy PC's engine never sees a run. When the calm PC
//! turns severe, the run stays on this PC. Placement reads projects only
//! (`view=placement`), never the conversations.
#[path = "support/fake_relay.rs"]
#[allow(dead_code)]
mod fake_relay;
#[path = "support/host.rs"]
mod host;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use codevalanche_phone_bridge::compose::EngineFactory;
use codevalanche_phone_bridge::listener::{BridgeRuntime, StartContext};
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse};
use codevalanche_remote_pc::store::OsCryptVault;
use codevalanche_remote_pc::{new_command_id, Need, PcPresence, PlacementCause, RemotePcs, NewPcRun, PassedOver, PlacementTarget};
use host::pairing_key;
use serde_json::{json, Value};

const GIB: u64 = 1024 * 1024 * 1024;
const BASE: &str = "/api/codevalanche-desktop/agent/runs";

fn snapshot(cpu: f64, available: u64, overall: &str) -> Value {
    json!({
        "v": 1, "sampledAt": 1, "hostName": "x",
        "pressure": { "overall": overall },
        "cpu": { "usedPercent": cpu },
        "memory": { "availableBytes": available, "totalBytes": 16 * GIB, "commitPercent": null },
        "drives": [], "heaviest": []
    })
}

struct FakeEngine {
    root: String,
    repo_key: String,
    load: Mutex<Value>,
    started: Mutex<Vec<Value>>,
    reads: Mutex<Vec<String>>,
}

fn reply(status: u16, body: Value) -> Result<EngineResponse, EngineError> {
    Ok(EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(body.to_string()), command_replayed: false })
}

impl FakeEngine {
    fn answer(&self, request: &EngineRequest) -> Result<EngineResponse, EngineError> {
        let path = request.path.split('?').next().unwrap_or("");
        if request.method == "GET" {
            self.reads.lock().unwrap().push(request.path.clone());
        }
        let body: Value = request.body.as_ref().and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Value::Null);
        match (request.method, path) {
            ("GET", "/api/codevalanche-desktop/host-load") => reply(200, json!({ "ok": true, "snapshot": *self.load.lock().unwrap() })),
            ("GET", "/api/codevalanche-desktop/agent/companion") => reply(
                200,
                json!({ "ok": true, "workspaces": [{ "id": "ws_1", "name": "project", "rootDir": self.root, "repoKey": self.repo_key }], "conversations": [] }),
            ),
            ("GET", "/api/codevalanche-desktop/models") => reply(200, json!({ "ok": true, "models": [{ "id": "echo-model" }] })),
            ("GET", p) if p == BASE => reply(200, json!({ "ok": true, "runs": [] })),
            ("POST", p) if p == BASE => {
                self.started.lock().unwrap().push(body);
                reply(200, json!({ "ok": true, "runId": "run_1" }))
            }
            ("POST", p) if p.starts_with(BASE) => reply(200, json!({ "ok": true, "status": "running" })),
            _ => reply(404, json!({ "ok": false, "error": "not_found" })),
        }
    }
}

struct Shared(Arc<FakeEngine>);

impl Engine for Shared {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move { engine.answer(&request) })
    }
}

struct Factory(Arc<FakeEngine>);

impl EngineFactory for Factory {
    fn engine(&self, _context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(Shared(Arc::clone(&self.0))))
    }
}

/// Start a host, pair this PC with it, allow it on the host.
async fn pair(client: &RemotePcs, root: &std::path::Path, engine: &Arc<FakeEngine>) -> (Arc<BridgeRuntime>, String) {
    let (host, _, _) = host::start_host_on(root, Arc::new(Factory(Arc::clone(engine))), true, "127.0.0.1", None).await;
    let key = pairing_key(&host).await;
    let view = client.connect_with_key(&key).await.expect("pairing");
    let devices = host.list_devices()["devices"].as_array().cloned().unwrap();
    let device_id = devices[0]["deviceId"].as_str().or(devices[0]["id"].as_str()).unwrap().to_owned();
    assert_eq!(host.dispatch("approveDevice", json!({ "deviceId": device_id })).await["ok"], true);
    let view = client.wait_for_approval(&view.id, Duration::from_millis(50)).await.unwrap();
    assert!(matches!(view.state, PcPresence::Connected { .. }), "{view:?}");
    (host, view.id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn automatic_placement_sends_the_run_to_the_less_loaded_pc_and_stays_here_when_it_turns_severe() {
    let repo_key = codevalanche_repo_key_like();
    let busy_root = tempfile::tempdir().unwrap();
    let calm_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let busy = Arc::new(FakeEngine { root: "D:\\busy\\project".into(), repo_key: repo_key.clone(), load: Mutex::new(snapshot(85.0, 4 * GIB, "normal")), started: Mutex::default(), reads: Mutex::default() });
    let calm = Arc::new(FakeEngine { root: "E:\\calm\\project".into(), repo_key: repo_key.clone(), load: Mutex::new(snapshot(10.0, 12 * GIB, "normal")), started: Mutex::default(), reads: Mutex::default() });

    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    let (busy_host, busy_id) = pair(&client, busy_root.path(), &busy).await;
    let (calm_host, calm_id) = pair(&client, calm_root.path(), &calm).await;

    let need = Need { repo_key: Some(repo_key.clone()), model_id: "echo-model".into() };
    let this_pc_load = Some(snapshot(70.0, 8 * GIB, "normal"));
    let started = std::time::Instant::now();
    let choice = client.place_run("Acasa", this_pc_load.clone(), &need).await;
    let took = started.elapsed();
    assert!(took < Duration::from_secs(2), "placement took {took:?}");
    assert_eq!(choice.reason, PlacementCause::LeastBusy, "{choice:?}");
    let PlacementTarget::OtherPc { id, workspace_root, workspace_id, .. } = choice.target.clone() else { panic!("expected another PC, got {choice:?}") };
    assert_eq!((id.as_str(), workspace_root.as_str(), workspace_id.as_deref()), (calm_id.as_str(), "E:\\calm\\project", Some("ws_1")));
    assert_eq!(choice.considered.len(), 3);
    assert!(choice.considered.iter().all(|row| row.skipped.is_none()), "{choice:?}");
    for engine in [&busy, &calm] {
        let reads = engine.reads.lock().unwrap().clone();
        assert!(reads.iter().any(|path| path == "/api/codevalanche-desktop/agent/companion?view=placement"), "{reads:?}");
        assert!(!reads.iter().any(|path| path == "/api/codevalanche-desktop/agent/companion"), "the full catalog was read: {reads:?}");
    }

    // Send goes to the calm PC, in its own copy of the project.
    let request = NewPcRun { workspace_root, prompt: "Say hello".into(), model_id: "echo-model".into(), workspace_id, ..NewPcRun::default() };
    let sent = client.start_run(&id, &request, &new_command_id()).await.expect("the run starts");
    assert!(sent.ok(), "{sent:?}");
    assert_eq!(calm.started.lock().unwrap().len(), 1);
    assert_eq!(calm.started.lock().unwrap()[0]["workspace"]["rootRef"], "local:E:\\calm\\project");
    assert!(busy.started.lock().unwrap().is_empty(), "the busy PC never sees the run");

    // The calm PC turns severe and the busy one stays busy: the run stays here.
    *calm.load.lock().unwrap() = snapshot(10.0, 12 * GIB, "severe");
    let choice = client.place_run("Acasa", this_pc_load, &need).await;
    assert_eq!((choice.target.clone(), choice.reason), (PlacementTarget::ThisPc, PlacementCause::ThisPcLeastBusy), "{choice:?}");
    let skip_of = |id: &str| choice.considered.iter().find(|row| row.id.as_deref() == Some(id)).unwrap().skipped;
    assert_eq!((skip_of(&calm_id), skip_of(&busy_id)), (Some(PassedOver::Overloaded), None));

    // A host that stops answering is skipped within the budget, never waited on.
    calm_host.stop().await;
    let started = std::time::Instant::now();
    let choice = client.place_run("Acasa", Some(snapshot(95.0, 8 * GIB, "normal")), &need).await;
    assert!(started.elapsed() < Duration::from_millis(2_500), "{:?}", started.elapsed());
    assert_eq!(choice.target, PlacementTarget::OtherPc { id: busy_id.clone(), name: choice.considered[1].name.clone(), workspace_root: "D:\\busy\\project".into(), workspace_id: Some("ws_1".into()) });
    assert!(matches!(skip_of_in(&choice, &calm_id), Some(PassedOver::NoFreshLoad | PassedOver::NotConnected)), "{choice:?}");

    busy_host.stop().await;
}

fn skip_of_in(choice: &codevalanche_remote_pc::PlacementChoice, id: &str) -> Option<PassedOver> {
    choice.considered.iter().find(|row| row.id.as_deref() == Some(id)).and_then(|row| row.skipped)
}

/// A 64-hex key, as the host's catalog carries it.
fn codevalanche_repo_key_like() -> String {
    "ab".repeat(32)
}
