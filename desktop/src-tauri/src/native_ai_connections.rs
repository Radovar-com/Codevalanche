//! AI connection routes at the admitted native HTTP extension boundary.
use crate::proxy::http_ingress::extensions::{
    ExtensionHandler, ExtensionRequest, ExtensionResponse,
};
use codevalanche_ai_connections::qualification::CliActivity;
use codevalanche_ai_connections::{
    domain::AiConnections, native_custody::NativeCustody, routes, secrets::CredentialSnapshot,
    wire::WireRequest, Context, SecretCustody,
};
use http::Method;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_AI_CONNECTIONS";
#[path = "native_ai_connections_activity.rs"]
mod activity;
#[path = "native_ai_connections_scope.rs"]
mod scope;
#[cfg(test)]
#[path = "native_ai_connections_tests/mod.rs"]
mod fn2_tests;

// Open custody only when a domain needs it. A registration alone must not
// create a profile, unlock credentials or change an existing Local State.
struct ProfileCustody(PathBuf);
impl SecretCustody for ProfileCustody {
    // A desktop custody failure is an error, never permission to use the
    // web-only plaintext representation of connector or plugin secrets.
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, value: &str) -> Result<Vec<u8>, String> {
        NativeCustody::open(&self.0, true)?.encrypt(value)
    }
    fn decrypt(&self, value: &[u8]) -> Result<String, String> {
        NativeCustody::open(&self.0, false)?.decrypt(value)
    }
    fn wait_for_unlock_prompt(&self, timeout: std::time::Duration) -> bool {
        codevalanche_account_credential_authority::platform_secrets::wait_for_unlock_prompt(timeout)
    }
}

pub struct NativeAiConnections {
    context: Context,
    owner: Arc<AiConnections>,
    activity: Arc<activity::ActivityPort>,
}
type Reloader = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;
type OwnerKey = (PathBuf, String);
fn owners() -> &'static Mutex<HashMap<OwnerKey, Weak<NativeAiConnections>>> {
    static OWNERS: OnceLock<Mutex<HashMap<OwnerKey, Weak<NativeAiConnections>>>> = OnceLock::new();
    OWNERS.get_or_init(Default::default)
}
pub fn native_reloader(profile: &Path, launch_token: &str) -> Option<Reloader> {
    let owner = owners()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(profile.to_owned(), launch_token.into()))?
        .upgrade()?;
    Some(owner.owner.secret_reloader())
}
#[derive(Clone, Copy)]
pub enum ReloadMode { NativeOnly, NativeAndLegacy }

/// Native payloads require their native owner, never an absent HTTP backend.
/// A sidecar payload still requires acknowledgement from both live consumers.
pub fn compose_reloader(profile: &Path, launch_token: &str, legacy: Reloader, mode: ReloadMode) -> Reloader {
    match (mode, native_reloader(profile, launch_token)) {
        (ReloadMode::NativeOnly, Some(native)) => native,
        (ReloadMode::NativeOnly, None) => Arc::new(|_, _| false),
        (ReloadMode::NativeAndLegacy, Some(native)) => Arc::new(move |kind, provider| {
            let native_ok = native(kind, provider);
            let legacy_ok = legacy(kind, provider);
            native_ok && legacy_ok
        }),
        (ReloadMode::NativeAndLegacy, None) => legacy,
    }
}
/// The native agent runtime installs its live authority in process. Dropping it
/// authority immediately makes activity unknown; no PID census means idle.
pub fn attach_cli_activity(
    profile: &Path,
    launch_token: &str,
    activity: &Arc<dyn CliActivity>,
) -> bool {
    let Some(owner) = owners()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(profile.to_owned(), launch_token.into()))
        .and_then(Weak::upgrade)
    else {
        return false;
    };
    owner.activity.attach(activity);
    true
}
pub fn mark_studio_interactive(profile: &Path, launch_token: &str) {
    if let Some(owner) = owners()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(profile.to_owned(), launch_token.into()))
        .and_then(Weak::upgrade)
    {
        owner.owner.mark_studio_interactive();
    }
}
impl NativeAiConnections {
    /// The same owner and profile context for FN-3's in-process AI port
    /// (`Fn2AiPort`), so a run reads exactly what these routes serve.
    pub fn agent_parts(&self) -> (Arc<AiConnections>, Context) {
        let mut context = self.context.clone();
        context.now_ms = now_ms();
        (self.owner.clone(), context)
    }
    /// Native consumers receive the same generation-bound credentials as HTTP.
    pub fn snapshot(&self) -> CredentialSnapshot {
        let mut context = self.context.clone();
        context.now_ms = now_ms();
        self.owner
            .snapshot(&context)
            .expect("owner bound to its profile")
    }
}
/// Which step of a new Codex's trial start failed: the person's answer is the
/// same for all of them. Fixed words and times, no path.
fn log_codex_trial(failure: &codevalanche_ai_connections::local_ai::runtime_packs::CodexTrialFailure) {
    crate::logging::log(
        crate::logging::Level::Warn,
        "codex update trial failed",
        Some(serde_json::json!({
            "step": failure.step,
            "code": failure.code,
            "stepMs": failure.step_ms,
            "trialMs": failure.trial_ms,
            "limitMs": failure.limit_ms,
        })),
    );
}
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}
pub fn build(values: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if crate::playlist_mode::mission_fixture_active() {
        return Some(Arc::new(PlaylistMissionModels));
    }
    prepare(values).map(|owner| owner as Arc<dyn ExtensionHandler>)
}
pub fn prepare(values: &HashMap<&str, &str>) -> Option<Arc<NativeAiConnections>> {
    let profile = PathBuf::from(*values.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?);
    let key = (
        profile.clone(),
        values
            .get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
            .copied()
            .unwrap_or("")
            .to_owned(),
    );
    let mut owners = owners().lock().unwrap_or_else(|e| e.into_inner());
    owners.retain(|_, owner| owner.strong_count() != 0);
    if let Some(owner) = owners.get(&key).and_then(Weak::upgrade) {
        return Some(owner);
    }
    let mut env: BTreeMap<String, String> = values
        .iter()
        .map(|(key, value)| ((*key).into(), (*value).into()))
        .collect();
    #[cfg(windows)]
    for (_, name) in codevalanche_ai_connections::native_custody::secrets_store::PROVIDER_ENV_VARS {
        let value = env.get(*name).cloned().or_else(|| {
            env.iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        });
        env.retain(|key, _| key.as_str() == *name || !key.eq_ignore_ascii_case(name));
        if let Some(value) = value {
            env.insert((*name).into(), value);
        }
    }
    #[cfg(not(all(feature = "account-idle-probe", debug_assertions)))]
    let transport = codevalanche_ai_connections::transport::NativeTransport::from_environment(&env).ok()?;
    #[cfg(all(feature = "account-idle-probe", debug_assertions))]
    let transport = crate::fn7_auth::idle_probe::OfflineProviders;
    let mut context = Context::new(
        profile.clone(),
        env,
        now_ms(),
        Arc::new(transport),
        Arc::new(ProfileCustody(profile.clone())),
    )
    .ok()?;
    // N78: the plan is also used outside a resting project, so its budget is looked
    // at when a new reading is stored, not at the project's next activity.
    context.on_plan_reading = Some(crate::native_composition::missions::wake_poll);
    context.on_codex_trial_failed = Some(log_codex_trial);
    let activity = Arc::new(activity::ActivityPort::default());
    let mut connections = AiConnections::new(&context)
        .with_activity(activity.clone())
        .with_acp_source(Arc::new(crate::native_route_extensions::acp_connections::live_source()));
    // Without Node the shell holds the one runtime authority, and the verify route reads it.
    if values.get(super::connections_runtime::FLAG).copied() == Some("1")
        && values
            .get("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE")
            .is_none_or(|path| path.is_empty())
    {
        let launch = values.get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN").copied().unwrap_or("");
        connections = connections.with_runtime_authority(super::connections_runtime::authority_for(&profile, launch));
    }
    let owner = Arc::new(connections);
    let native = Arc::new(NativeAiConnections {
        context,
        owner,
        activity,
    });
    // 27 Nov 2026: what the Local AI screen shows (a transfer's progress, the engine going up or
    // down) is announced on the state-notification stream (`local-ai`), so the screen stops asking
    // every five seconds. The announcement carries nothing: the screen reads its status as before.
    let signals = profile.join(".state-notifications");
    codevalanche_ai_connections::local_ai::engine::EngineRuntime::shared().on_state_change(Arc::new(move || {
        let _ = crate::native_composition::agents_automations::publish_state_notification(&signals, crate::proxy::state_notifications::LOCAL_AI_SOURCE);
    }));
    // A change to a known legacy default retires the models answers computed
    // under the old one (`retireCodevalancheDesktopModelsRouteStaleAnswers`).
    let models = Arc::downgrade(&native.owner);
    codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared().on_models_authority_change(Arc::new(move || {
        if let Some(owner) = models.upgrade() {
            owner.retire_models();
        }
    }));
    owners.insert(key, Arc::downgrade(&native));
    Some(native)
}
impl ExtensionHandler for NativeAiConnections {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[
            ("GET", "desktop.settings_read"),
            ("HEAD", "desktop.settings_read"),
            ("POST", "desktop.settings_write"),
            ("DELETE", "desktop.settings_write"),
            // The router answers these itself on a route that does not export them.
            ("OPTIONS", "desktop.settings_read"),
            ("PUT", "desktop.settings_write"),
            ("PATCH", "desktop.settings_write"),
        ]
    }
    fn matches(&self, path: &str) -> bool {
        routes::lookup(path).is_some()
            || codevalanche_ai_connections::flows::http::owns_setup(path)
            // A new login profile leaves room for the API connections the runtime authority lists; where Node holds it, Node answers.
            || codevalanche_ai_connections::flows::http::owns_login(path) && self.owner.serves_verification()
            || codevalanche_ai_connections::configured::owns(path)
                // The model-list check reads the runtime authority; where Node holds it, Node answers.
                && (!codevalanche_ai_connections::configured::verification::owns(path)
                    || self.owner.serves_verification())
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if matches!(*method, Method::POST | Method::DELETE | Method::PUT | Method::PATCH) {
            1024 * 1024
        } else {
            0
        }
    }
    fn max_body_at(&self, path: &str, method: &Method, action: &'static str) -> usize {
        // The configuration route reads its body without a bound of its own.
        if *method == Method::POST
            && (codevalanche_ai_connections::configured::owns(path)
                || codevalanche_ai_connections::flows::http::owns_setup(path)
                || codevalanche_ai_connections::flows::http::owns_login(path))
        {
            return crate::proxy::http_ingress::extensions::BODY_CEILING;
        }
        self.max_body(method, action)
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let mut context = self.context.clone();
        context.now_ms = now_ms();
        let headers: Vec<_> = request
            .headers
            .iter()
            .map(|(key, value)| {
                value
                    .to_str()
                    .map(|value| (key.as_str(), value))
                    .map_err(|_| "ai_header_invalid")
            })
            .collect::<Result<_, _>>()?;
        let response = self
            .owner
            .handle_wire_with_session(
                &context,
                &WireRequest {
                    method: request.method.as_str(),
                    path: request.uri.path(),
                    raw_query: request.uri.query().unwrap_or(""),
                    headers: &headers,
                    body: request.body,
                },
                scope::authority(
                    &context.env,
                    &request.session.tenant_id,
                    &request.session.user_id,
                ),
                &request.session.tenant_id,
                &request.session.user_id,
                crate::proxy::http_ingress::client_gone::current(),
            )
            .ok_or("ai_route_not_owned")?;
        Ok(ExtensionResponse {
            status: response.status,
            headers: response.headers.into_iter().collect(),
            body: response.body,
        })
    }
}

struct PlaylistMissionModels;

impl ExtensionHandler for PlaylistMissionModels {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read"), ("HEAD", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        routes::lookup(path).is_some()
            || codevalanche_ai_connections::flows::http::owns_setup(path)
            || codevalanche_ai_connections::flows::http::owns_login(path)
            || codevalanche_ai_connections::configured::owns(path)
    }
    fn max_body(&self, _: &Method, _: &'static str) -> usize { 0 }

    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let (status, body) = match playlist_mission_route(request.method, request.uri.path()) {
            PlaylistMissionRoute::Models => {
                let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339)
                    .map_err(|_| "playlist_mission_time_invalid")?;
                (200, crate::playlist_mode::mission_ai::models_response(&now))
            }
            PlaylistMissionRoute::NoServices => (200, playlist_mission_no_services()),
            PlaylistMissionRoute::Refused => (403, serde_json::json!({"ok": false, "error": "playlist_mission_provider_route_refused"})),
        };
        Ok(ExtensionResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into()), ("cache-control".into(), "no-store".into())],
            body: serde_json::to_vec(&body).map_err(|_| "playlist_mission_models_invalid")?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PlaylistMissionRoute {
    Models,
    /// COR-F (execuție 36): a mission rehearsal connects no service, so its
    /// conversations read "no service activity", never a failed load.
    NoServices,
    Refused,
}

fn playlist_mission_route(method: &Method, path: &str) -> PlaylistMissionRoute {
    let read = matches!(*method, Method::GET | Method::HEAD);
    match routes::lookup(path).map(|route| route.path) {
        Some("/api/codevalanche-desktop/models") if read => PlaylistMissionRoute::Models,
        Some("/api/codevalanche-desktop/connected-services") if read => PlaylistMissionRoute::NoServices,
        _ => PlaylistMissionRoute::Refused,
    }
}

/// The real `/connected-services` answer (`services::history::connected_services`)
/// with nothing connected and no action taken.
fn playlist_mission_no_services() -> serde_json::Value {
    serde_json::json!({"ok": true, "available": [], "actions": []})
}

#[cfg(test)]
mod playlist_mission_tests {
    use super::*;

    #[test]
    fn a_mission_rehearsal_reads_no_connected_services_and_refuses_other_provider_routes() {
        let services = "/api/codevalanche-desktop/connected-services";
        assert_eq!(playlist_mission_route(&Method::GET, services), PlaylistMissionRoute::NoServices);
        assert_eq!(playlist_mission_route(&Method::HEAD, services), PlaylistMissionRoute::NoServices);
        assert_eq!(playlist_mission_no_services(), serde_json::json!({"ok": true, "available": [], "actions": []}));
        assert_eq!(playlist_mission_route(&Method::GET, "/api/codevalanche-desktop/models"), PlaylistMissionRoute::Models);
        for (method, path) in [
            (Method::POST, services),
            (Method::GET, "/api/codevalanche-desktop/connectors"),
            (Method::GET, "/api/codevalanche-desktop/plugins"),
            (Method::GET, "/api/codevalanche-desktop/codex/accounts"),
        ] {
            assert_eq!(playlist_mission_route(&method, path), PlaylistMissionRoute::Refused, "{method} {path}");
        }
    }
}

#[cfg(test)]
mod custody_tests {
    use super::{ProfileCustody, SecretCustody};

    /// An unavailable custody would let the stores write a secret in the clear.
    #[test]
    fn a_profile_whose_key_cannot_be_opened_refuses_and_is_never_counted_as_without_custody() {
        let custody = ProfileCustody("relative-profile".into());
        assert!(custody.available());
        assert_eq!(custody.encrypt("synthetic"), Err("profile_path_invalid".into()));
        assert_eq!(custody.decrypt(b"synthetic"), Err("profile_path_invalid".into()));
    }
}
