//! The actual lifecycle control module, with unrelated update/process services
//! stubbed. Integration tests compile the source without its unrelated unit tests.
#![allow(dead_code)]
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
pub type BrowserDispatch = Arc<dyn Fn(&Value) -> (u16, Value) + Send + Sync>;
pub type BrowserRetire = Arc<dyn Fn(&str) + Send + Sync>;
struct BrowserCallbacks {
    dispatch: BrowserDispatch,
    retire: BrowserRetire,
}
static BROWSER_CALLBACKS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Weak<BrowserCallbacks>>>,
> = std::sync::OnceLock::new();
fn register_browser_generation(generation: &str, callbacks: &Arc<BrowserCallbacks>) {
    let mut entries = BROWSER_CALLBACKS
        .get_or_init(Default::default)
        .lock()
        .unwrap();
    entries.retain(|_, callbacks| callbacks.strong_count() > 0);
    entries.insert(generation.to_owned(), Arc::downgrade(callbacks));
}
fn retire_browser_generation(generation: &str) {
    let callbacks = BROWSER_CALLBACKS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .remove(generation)
        .and_then(|callbacks| callbacks.upgrade());
    if let Some(callbacks) = callbacks {
        (callbacks.retire)(generation);
    }
}
#[derive(Default)]
struct HeldCallbacks {
    enabled: bool,
    process: usize,
    browser: usize,
}
static HELD: std::sync::OnceLock<(std::sync::Mutex<HeldCallbacks>, std::sync::Condvar)> =
    std::sync::OnceLock::new();
fn held() -> &'static (std::sync::Mutex<HeldCallbacks>, std::sync::Condvar) {
    HELD.get_or_init(Default::default)
}
pub fn enable_held_callbacks() {
    let mut state = held().0.lock().unwrap();
    assert!(!state.enabled);
    state.enabled = true;
}
pub fn release_held_callbacks() {
    held().0.lock().unwrap().enabled = false;
    held().1.notify_all();
}
pub fn wait_for_held_callbacks(process: usize, browser: usize) -> bool {
    let state = held().0.lock().unwrap();
    let (state, _) = held()
        .1
        .wait_timeout_while(state, std::time::Duration::from_secs(3), |state| {
            state.process < process || state.browser < browser
        })
        .unwrap();
    state.process >= process && state.browser >= browser
}
pub fn wait_for_idle_callbacks() -> bool {
    let state = held().0.lock().unwrap();
    let (state, _) = held()
        .1
        .wait_timeout_while(state, std::time::Duration::from_secs(3), |state| {
            state.process != 0 || state.browser != 0
        })
        .unwrap();
    state.process == 0 && state.browser == 0
}
fn hold_callback(browser: bool) {
    let mut state = held().0.lock().unwrap();
    if !state.enabled {
        return;
    }
    if browser {
        state.browser += 1;
    } else {
        state.process += 1;
    }
    held().1.notify_all();
    while state.enabled {
        state = held().1.wait(state).unwrap();
    }
    if browser {
        state.browser -= 1;
    } else {
        state.process -= 1;
    }
    held().1.notify_all();
}
pub mod logging {
    pub fn warn(_: &str, _: Option<serde_json::Value>) {}
    pub fn info(_: &str, _: Option<serde_json::Value>) {}
}
/// FN-7 account custody (4919840a3) is unrelated to the browser handoff: no
/// message here is a custody message, so every body reaches the lifecycle
/// handlers under test exactly as before the relay existed.
pub mod fn7_auth {
    pub mod custody_relay {
        pub fn handle(_: &[u8], _: &str) -> Option<(u16, serde_json::Value)> {
            None
        }
    }
}
pub mod contained_process {
    pub struct ContainmentReceipt;
    impl ContainmentReceipt {
        pub fn identity(&self) -> uuid::Uuid {
            uuid::Uuid::nil()
        }
    }
}
pub mod sidecar_supervisor {
    pub struct NativeSidecarLifecycleEvent {
        pub sequence: u64,
        pub ready: bool,
        pub process_identity: Option<uuid::Uuid>,
        pub containment: Option<crate::contained_process::ContainmentReceipt>,
    }
}
// Astra 131: the lifecycle control answers live-state messages from the real
// register, which needs only serde and std.
#[path = "../../../../desktop/src-tauri/src/proxy/http_ingress/live_state.rs"]
pub mod live_state_source;
pub mod proxy {
    pub mod http_ingress {
        pub use crate::live_state_source as live_state;
    }
    pub const HOST_CAPABILITY_HEADER: &str = "x-codevalanche-proxy-host-capability";
    pub mod policy {
        pub const LAUNCH_TOKEN_HEADER: &str = "x-codevalanche-desktop-launch-token";
        pub const ADMISSION_HEADER: &str = "x-codevalanche-desktop-admission";
    }
    pub mod cookies {
        #[derive(Default)]
        pub struct SessionCookieJar {
            pub(crate) browser_dispatch: Option<crate::BrowserDispatch>,
        }
        impl SessionCookieJar {
            pub fn current(&self, _: i64) -> Option<String> {
                None
            }
            /// The wake reads the cookie with its sign-out fence; this jar
            /// never holds one, as `current` never did.
            pub fn native_snapshot(&self, _: i64) -> Option<(String, (), bool)> {
                None
            }
            pub fn adopt_set_cookie(&self, _: &str, _: i64) -> bool {
                false
            }
        }
        pub fn now_ms() -> i64 {
            0
        }
    }
    pub mod browser_handoff {
        use super::super::*;
        pub static DISPATCHES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        pub static RETIRED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        pub fn retire_generation(generation: &str) {
            RETIRED.lock().unwrap().push(generation.to_owned());
            crate::retire_browser_generation(generation);
        }
        #[derive(Deserialize, Serialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct BrowserHandoffRequest {
            pub generation: String,
            pub kind: String,
            pub operation_id: uuid::Uuid,
            pub payload: Value,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub payload_json: Option<String>,
        }
        pub fn dispatch(
            jar: Arc<super::cookies::SessionCookieJar>,
            request: &Value,
        ) -> (u16, Value) {
            if let Some(dispatch) = &jar.browser_dispatch {
                return dispatch(request);
            }
            if request["payload"]["action"] == "consent_open" {
                crate::hold_callback(true);
            }
            DISPATCHES
                .lock()
                .unwrap()
                .push(request["operationId"].as_str().unwrap().to_owned());
            (
                503,
                json!({"ok":false,"error":"browser_handoff_fixture_dispatch"}),
            )
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub generation: String,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}
pub mod authorities {
    use super::*;
    pub mod sidecar_http {
        use super::*;
        /// The shell's `SidecarHttpError` answers `code()`; the unrelated
        /// transport here always fails the same way.
        #[derive(Debug, Clone, Copy)]
        pub struct TransportFailed;
        impl TransportFailed {
            pub fn code(self) -> &'static str {
                "update_check_transport_failed"
            }
        }
        pub struct Reply {
            pub status: u16,
            pub body: Option<Value>,
            pub set_cookies: Vec<String>,
        }
        pub fn request_private_json(
            _: &str,
            _: &str,
            _: &Value,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Option<std::time::Duration>,
        ) -> Result<Reply, TransportFailed> {
            Err(TransportFailed)
        }
        pub fn request_private_get_json(
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: Option<std::time::Duration>,
        ) -> Result<Reply, TransportFailed> {
            Err(TransportFailed)
        }
    }
    pub mod update_backend_operations {
        pub type OperationRequest = crate::Request;
        pub type PrefixCacheQuiescenceReceipt = crate::Request;
        pub type PrefixCacheWriterAdmission = crate::Request;
        pub type PrefixCacheLeaseSettlement = crate::Request;
        pub type UnpublishedSettlementRequest = crate::Request;
        pub type ContainedSettlementRequest = crate::Request;
    }
    pub mod backend_owned_process {
        pub type NativeSpawnRequest = crate::Request;
        pub type NativeIoRequest = crate::Request;
        pub type NativeCancelRequest = crate::Request;
    }
    pub mod agent_turn_custody {
        pub type CustodyBinding = serde_json::Value;
    }
    pub mod update {
        use super::*;
        pub struct UpdateAuthorityImpl;
        pub mod agent_turn_custody_control {
            pub type PrepareRequest = crate::Request;
            pub type AttachRequest = crate::Request;
            pub struct ProveRequest {
                pub workspace_root: std::path::PathBuf,
                pub turn_id: String,
                pub binding: serde_json::Value,
                pub seal_current: bool,
                pub permit_nonce: Option<String>,
            }
        }
        macro_rules! request_methods{($($name:ident),*)=>{$(pub fn $name<T>(&self,_:&T)->Value{json!({"ok":true})})*}}
        impl UpdateAuthorityImpl {
            request_methods!(
                settle_unpublished_backend_operation,
                prepare_turn_custody,
                attach_turn_custody,
                prove_turn_custody,
                spawn_backend_process,
                cancel_backend_process,
                settle_contained_backend_operation,
                settle_current_backend_operation,
                apply_backend_operation,
                admit_prefix_cache_writer,
                settle_prefix_cache_lease
            );
            pub fn backend_process_io<T>(&self, _: &T) -> Value {
                crate::hold_callback(false);
                json!({"ok":true})
            }
            pub fn register_backend_generation_for_process(
                &self,
                _: &str,
                _: Option<uuid::Uuid>,
            ) -> Value {
                json!({"ok":true})
            }
            pub fn retire_backend_generation(&self, _: &str) -> Value {
                json!({"ok":true})
            }
            pub fn stop_backend_generation(&self, _: &str) -> Value {
                json!({"ok":true})
            }
            pub fn record_backend_containment(
                &self,
                _: &crate::contained_process::ContainmentReceipt,
            ) -> Value {
                json!({"ok":true})
            }
            pub fn unpublished_backend_operations(
                &self,
                _: &str,
                _: Option<&(String, String)>,
            ) -> Value {
                json!({"ok":true})
            }
            pub fn reject_untrusted_prefix_cache_cutover(&self) -> Value {
                json!({"ok":false})
            }
            pub fn validate_backend_execution(
                &self,
                _: &str,
                _: &str,
                _: &str,
                _: &str,
                _: &str,
            ) -> bool {
                false
            }
            pub fn notify_backend_activity(&self) {}
        }
    }
    #[path = "../../../../../desktop/src-tauri/src/commands/authorities/backend_lifecycle_control.rs"]
    pub mod backend_lifecycle_control;
}
pub struct Harness {
    control: authorities::backend_lifecycle_control::BackendLifecycleControl,
    pub bootstrap: Value,
    callback_origin: String,
    browser_callbacks: Option<Arc<BrowserCallbacks>>,
}
impl Harness {
    pub fn new() -> Self {
        Self::create("http://127.0.0.1:32123", None)
    }
    pub fn with_browser_dispatch(dispatch: BrowserDispatch, retire: BrowserRetire) -> Self {
        Self::with_browser_dispatch_at("http://127.0.0.1:32123", dispatch, retire)
    }
    pub fn with_browser_dispatch_at(
        origin: &str,
        dispatch: BrowserDispatch,
        retire: BrowserRetire,
    ) -> Self {
        Self::create(
            origin,
            Some(Arc::new(BrowserCallbacks { dispatch, retire })),
        )
    }
    fn create(origin: &str, browser_callbacks: Option<Arc<BrowserCallbacks>>) -> Self {
        let control = authorities::backend_lifecycle_control::BackendLifecycleControl::new(
            Arc::new(authorities::update::UpdateAuthorityImpl),
        );
        let bootstrap = control.rotate_generation(origin).unwrap();
        if let Some(callbacks) = &browser_callbacks {
            register_browser_generation(
                bootstrap["sidecarGeneration"].as_str().unwrap(),
                callbacks,
            );
        }
        Self {
            control,
            bootstrap,
            callback_origin: origin.into(),
            browser_callbacks,
        }
    }
    pub fn handle(&self, headers: &http::HeaderMap, body: &[u8]) -> (u16, Value) {
        self.control.handle(
            "POST",
            "/__codevalanche_native/run-lifecycle/v1",
            headers,
            body,
        )
    }
    pub fn configure(&self) {
        self.control.configure_prompt_queue_wake(
            self.callback_origin.clone(),
            "synthetic launch".into(),
            "synthetic admission".into(),
            Arc::new(proxy::cookies::SessionCookieJar {
                browser_dispatch: self
                    .browser_callbacks
                    .as_ref()
                    .map(|callbacks| callbacks.dispatch.clone()),
            }),
        );
    }
    pub fn stop(&self) {
        self.control.stop()
    }
    pub fn retire(&self, generation: &str) -> Value {
        self.control.retire_generation(generation)
    }
    pub fn rotate(&self) -> Value {
        let bootstrap = self
            .control
            .rotate_generation(&self.callback_origin)
            .unwrap();
        if let Some(callbacks) = &self.browser_callbacks {
            register_browser_generation(
                bootstrap["sidecarGeneration"].as_str().unwrap(),
                callbacks,
            );
        }
        bootstrap
    }
    pub fn signature(&self, status: u16, request: &[u8], answer: &[u8]) -> Option<String> {
        self.control.sign_response(status, request, answer)
    }
    pub fn handle_at(
        &self,
        method: &str,
        path: &str,
        headers: &http::HeaderMap,
        body: &[u8],
    ) -> (u16, Value) {
        self.control.handle(method, path, headers, body)
    }
}
impl Default for Harness {
    fn default() -> Self {
        Self::new()
    }
}
