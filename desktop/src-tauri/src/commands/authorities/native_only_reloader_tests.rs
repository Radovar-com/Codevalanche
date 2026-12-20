//! Production registration, synthetic custody, and a deliberately unavailable legacy reload.
//! Run serially: the native-owner feature flag is process-wide.
#![cfg(windows)]
use super::*;
use serde_json::json;
use std::{collections::HashMap, io::{Read, Write}, net::TcpListener, sync::atomic::{AtomicBool, AtomicUsize, Ordering}};
use tempfile::tempdir;

struct NativeFlag(Option<std::ffi::OsString>);
impl NativeFlag {
    fn enable() -> Self {
        let previous = std::env::var_os(crate::native_route_extensions::connections_runtime::FLAG);
        unsafe { std::env::set_var(crate::native_route_extensions::connections_runtime::FLAG, "1") };
        Self(previous)
    }
}
impl Drop for NativeFlag {
    fn drop(&mut self) {
        let name = crate::native_route_extensions::connections_runtime::FLAG;
        unsafe { match &self.0 { Some(value) => std::env::set_var(name, value), None => std::env::remove_var(name) } }
    }
}

struct LegacyTrap { origin: String, reloads: Arc<AtomicUsize>, stop: Arc<AtomicBool>, thread: Option<std::thread::JoinHandle<()>> }
impl LegacyTrap {
    fn new(ready: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let reloads = Arc::new(AtomicUsize::new(0)); let seen = reloads.clone();
        let stop = Arc::new(AtomicBool::new(false)); let stopped = stop.clone();
        let thread = std::thread::spawn(move || while !stopped.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    let _ = socket.set_read_timeout(Some(Duration::from_secs(1)));
                    let mut bytes = [0; 8192]; let count = socket.read(&mut bytes).unwrap_or(0);
                    let first = String::from_utf8_lossy(&bytes[..count]);
                    if first.starts_with("POST /api/codevalanche-desktop/secrets/reload ") { seen.fetch_add(1, Ordering::SeqCst); }
                    let body = if ready { r#"{"ok":true,"providerId":"openai"}"# } else { r#"{"ok":false}"# };
                    let status = if ready { "200 OK" } else { "503 Service Unavailable" };
                    let _ = write!(socket, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(2)),
                Err(_) => break,
            }
        });
        Self { origin, reloads, stop, thread: Some(thread) }
    }
}
impl Drop for LegacyTrap {
    fn drop(&mut self) { self.stop.store(true, Ordering::SeqCst); if let Some(thread) = self.thread.take() { thread.join().unwrap(); } }
}

fn activate_first(authorities: &HostAuthorities) -> Value {
    let security = authorities.get(HostGroup::SecurityState).unwrap();
    let created = security("secrets.connectionCreate", &json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":"Synthetic native default"}));
    assert_eq!(created["ok"], true);
    let id = &created["connection"]["connectionId"];
    let prepared = security("secrets.connectionPrepare", &json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-native-only-fixture"}}));
    assert_eq!(prepared["ok"], true);
    security("secrets.connectionActivate", &json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]}))
}

#[test]
fn native_only_registered_legacy_default_activation_and_restart_never_require_retired_http() {
    let _flag = NativeFlag::enable(); let root = tempdir().unwrap(); let trap = LegacyTrap::new(false);
    let profile = root.path().to_string_lossy().into_owned(); let launch = uuid::Uuid::new_v4().to_string();
    let values = HashMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.as_str()), ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", launch.as_str()), ("CODEVALANCHE_DESKTOP_RUST_AI_CONNECTIONS", "1")]);
    let native_owner = crate::native_route_extensions::ai_connections::prepare(&values).unwrap();
    let make_config = || { let mut config = tests::headless_config(root.path().to_path_buf()); config.launch_token = launch.clone(); config.sidecar_origin = trap.origin.clone(); config };
    let authorities = HostAuthorities::default(); let registered = register_all(&authorities, make_config());
    assert!(registered.security.republish_connections(), "the initial empty publication is native and read-only");
    let answer = activate_first(&authorities);
    assert_eq!(answer["runtimeState"], "ready", "a confirmed native default must not require the retired HTTP backend");
    assert_eq!(answer["connection"]["mutationState"], "idle");
    assert!(native_owner.snapshot().context.env("OPENAI_API_KEY").is_some());
    assert_eq!(trap.reloads.load(Ordering::SeqCst), 0, "native-only registration called legacy reload");
    registered.shutdown(); drop(registered); drop(authorities);
    drop(native_owner);
    let fresh_native_owner = crate::native_route_extensions::ai_connections::prepare(&values).unwrap();
    let boot_snapshot = fresh_native_owner.snapshot();
    assert!(boot_snapshot.is_current());
    let restarted_authorities = HostAuthorities::default(); let restarted = register_all(&restarted_authorities, make_config());
    assert!(restarted.security.republish_connections(), "restart reconciliation must use the same native reload owner");
    let rows = restarted_authorities.get(HostGroup::SecurityState).unwrap()("secrets.connectionsList", &Value::Null);
    assert_eq!(rows["connections"][0]["mutationState"], "idle");
    assert_eq!(rows["connections"][0]["configRevision"], 1);
    assert_eq!(rows["connections"][0]["activation"], answer["connection"]["activation"]);
    assert!(fresh_native_owner.snapshot().context.env("OPENAI_API_KEY").is_some(), "reconciliation reloads the persisted default into the fresh owner");
    assert!(!boot_snapshot.is_current(), "restart reconciliation confirms a new native credential generation");
    assert_eq!(trap.reloads.load(Ordering::SeqCst), 0);
    restarted.shutdown();
}

#[test]
fn native_only_reloader_keeps_missing_native_owner_pending_without_legacy_fallback() {
    use crate::native_route_extensions::ai_connections::{compose_reloader, ReloadMode};
    let root = tempdir().unwrap(); let calls = Arc::new(AtomicUsize::new(0)); let observed = calls.clone();
    let reload = compose_reloader(root.path(), &uuid::Uuid::new_v4().to_string(), Arc::new(move |_, _| { observed.fetch_add(1, Ordering::SeqCst); true }), ReloadMode::NativeOnly);
    // The process-wide runtime is intentionally one profile per process. This
    // control gives its synthetic profile an isolated real publication owner.
    let runtime = codevalanche_ai_connections::connections_runtime::RuntimeAuthority::new();
    let security = Arc::new(security_state::SecurityStateAuthorityImpl::new(security_state::SecurityStateConfig {
        user_data_path: root.path().to_path_buf(),
        safe_reset: Arc::new(safe_reset::SafeResetAuthorityImpl::new(safe_reset::SafeResetConfig::unavailable(safe_reset::SafeResetRoots {
            state_root: root.path().to_path_buf(), workspace_storage_root: root.path().join("workspaces"), allowed_external_roots: vec![root.path().to_path_buf()], legacy_settings: None,
        }))),
        sidecar_state: security_state::unknown_sidecar_state(), reload_secrets: reload,
    }).with_connections_transport(Arc::new(move |frame| { let answer = runtime.apply(frame); (answer["ok"] == true).then_some(answer) })));
    let authorities = HostAuthorities::default();
    authorities.register(HostGroup::SecurityState, Arc::new(move |path: &str, request: &Value| security.invoke(path, request)));
    let answer = activate_first(&authorities);
    assert_eq!(answer["runtimeState"], "mutation_pending", "legacy success cannot stand in for an absent native reload authority");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn native_only_reloader_preserves_native_failure_and_combined_mode_still_requires_both() {
    use crate::native_route_extensions::ai_connections::{compose_reloader, ReloadMode};
    let root = tempdir().unwrap(); let profile = root.path().to_string_lossy().into_owned(); let launch = uuid::Uuid::new_v4().to_string();
    let values = HashMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.as_str()), ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", launch.as_str())]);
    let _native = crate::native_route_extensions::ai_connections::prepare(&values).unwrap();
    let calls = Arc::new(AtomicUsize::new(0)); let seen = calls.clone();
    let native_only = compose_reloader(root.path(), &launch, Arc::new(move |_, _| { seen.fetch_add(1, Ordering::SeqCst); true }), ReloadMode::NativeOnly);
    assert!(!native_only("set", "openai"), "a missing native credential cannot be made ready by legacy success");
    assert!(native_only("delete", "openai"));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let seen = calls.clone();
    let combined = compose_reloader(root.path(), &launch, Arc::new(move |_, _| { seen.fetch_add(1, Ordering::SeqCst); false }), ReloadMode::NativeAndLegacy);
    assert!(!combined("delete", "openai"), "combined mode still requires the legacy acknowledgement");
    let seen = calls.clone();
    let combined = compose_reloader(root.path(), &launch, Arc::new(move |_, _| { seen.fetch_add(1, Ordering::SeqCst); true }), ReloadMode::NativeAndLegacy);
    assert!(!combined("set", "openai"), "combined mode still requires the native acknowledgement");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
