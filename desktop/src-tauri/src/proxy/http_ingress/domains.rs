//! Per-route domain inputs, computed as Node's route adapters compute them,
//! and the in-process call into the shared route-domain handlers. Every
//! answer is the one Node's adapter builds from the same frame; a frame Node
//! would turn into a throw or a 500 relays instead.
use super::{
    envelope::DomainResponse,
    gate::trim,
    live_state::{LiveKey, LiveStateRegister, HEARTBEAT},
    respelled,
    routes::{NativeRoute, RouteMatch},
    session::AdmittedSession,
    storage_paths,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_desktop_route_domains as handlers;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// The routes answered in-process. Later routes join only when their own
/// parity suites pass.
pub const PHASE_1: [NativeRoute; 6] = [
    NativeRoute::VisualFrame,
    NativeRoute::PageFrame,
    NativeRoute::ThirdPartyNotices,
    NativeRoute::StudioUiState,
    NativeRoute::FeatureFlags,
    NativeRoute::Health,
];

const WORKSPACE_ROOT: &str = "CODEVALANCHE_WORKSPACE_ROOT";
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
const PACKAGED_RESOURCES_PATH: &str = "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH";
const PHONE_COMPANION_OVERRIDE: &str = "CODEVALANCHE_FEATURE_PHONE_COMPANION";
const AGENT_EVENT_LOG_ROOT: &str = "CODEVALANCHE_AGENT_EVENT_LOG_ROOT";
const KERNEL_HOST_PATH: &str = "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH";
/// The values the route adapters read, as `environment` holds them.
const ADAPTER_KEYS: [&str; 5] = [
    WORKSPACE_ROOT,
    USER_DATA_DIR,
    PACKAGED_RESOURCES_PATH,
    PHONE_COMPANION_OVERRIDE,
    AGENT_EVENT_LOG_ROOT,
];
/// The values that decide whether Node hands these routes to the kernel host.
const OWNER_KEYS: [&str; 4] = [
    "NODE_ENV",
    "CODEVALANCHE_SERVICE_MODE",
    "CODEVALANCHE_DESKTOP_API_BACKEND",
    KERNEL_HOST_PATH,
];
/// `CODEVALANCHE_FEATURE_FLAGS_FILE_NAME`.
const FEATURE_FLAGS_FILE_NAME: &str = "feature-flags.json";
const JSON: &str = "application/json";
/// The visual frame's own headers, by the names Fetch `Headers` lower-cases them to.
const FRAME_HEADERS: [&str; 6] = [
    "cache-control",
    "content-security-policy",
    "content-type",
    "cross-origin-resource-policy",
    "referrer-policy",
    "x-content-type-options",
];

pub struct DomainConfig {
    /// Next's working directory, `.next/standalone`.
    pub standalone_dir: Option<PathBuf>,
    /// The sidecar environment values the route adapters read.
    pub environment: BTreeMap<String, String>,
    pub routes: Vec<NativeRoute>,
    /// The kernel host override, trimmed as Node trims it, when it is an
    /// absolute path: Node's first candidate for the host.
    kernel_host: Option<PathBuf>,
}
impl DomainConfig {
    pub fn from_values(environment: &HashMap<&str, &str>, standalone_dir: Option<&Path>) -> Self {
        let value = |key: &str| environment.get(key).copied();
        // `resolveCodevalancheKernelHostPath` resolves a relative override
        // against Next's working directory, not the shell's: only an
        // absolute one names the same file to both.
        let kernel_host = value(KERNEL_HOST_PATH)
            .map(trim)
            .filter(|path| storage_paths::is_js_absolute(path) && Path::new(path).is_absolute())
            .map(PathBuf::from);
        // Node hands these routes to the kernel host, whose handlers are the
        // ones called here, and its proxy serves them outside accounts mode.
        let native_owner = !respelled(environment, &ADAPTER_KEYS)
            && !respelled(environment, &OWNER_KEYS)
            && value("NODE_ENV") == Some("production")
            && value("CODEVALANCHE_SERVICE_MODE").unwrap_or("").is_empty()
            && matches!(
                value("CODEVALANCHE_DESKTOP_API_BACKEND"),
                None | Some("rust")
            )
            && kernel_host.is_some();
        Self {
            standalone_dir: standalone_dir.map(Path::to_path_buf),
            environment: ADAPTER_KEYS
                .into_iter()
                .filter_map(|key| Some((key.to_owned(), value(key)?.to_owned())))
                .collect(),
            routes: if native_owner {
                PHASE_1.to_vec()
            } else {
                Vec::new()
            },
            kernel_host,
        }
    }

    /// Whether Node takes the override as its kernel host right now. It
    /// checks on every request that the override exists and otherwise looks
    /// elsewhere or answers itself; a directory there exists but fails it.
    ///
    /// Accepted residual: the answer comes from the handlers compiled into
    /// the shell, not from that file. A packaged sidecar is pointed at the
    /// host shipped in the same bundle; an override naming another build,
    /// or a host that cannot run (where Node answers 500), is not detected.
    fn kernel_host_present(&self) -> bool {
        self.kernel_host.as_deref().is_some_and(Path::is_file)
    }

    fn value(&self, key: &str) -> Option<&str> {
        self.environment.get(key).map(String::as_str)
    }

    /// Why `route` always relays under this configuration.
    pub fn unservable(&self, route: NativeRoute) -> Option<&'static str> {
        if self.routes.is_empty() {
            return Some("profile_non_canonical");
        }
        (!self.routes.contains(&route)).then_some("route_unknown")
    }
}

/// The domain answer and the live-state sequence numbers it was computed
/// from, which the caller re-reads before answering.
pub fn serve(
    m: &RouteMatch,
    s: Option<&AdmittedSession>,
    cfg: &DomainConfig,
    live: &LiveStateRegister,
    now: SystemTime,
) -> Result<(DomainResponse, Vec<(LiveKey, u64)>), &'static str> {
    if let Some(reason) = cfg.unservable(m.route) {
        return Err(reason);
    }
    if !cfg.kernel_host_present() {
        return Err("profile_non_canonical");
    }
    if m.route.requires_session() && s.is_none() {
        return Err("session_absent");
    }
    let unleased = |answer| (answer, Vec::new());
    match m.route {
        NativeRoute::VisualFrame => frame_response(handlers::visual_frame()).map(unleased),
        NativeRoute::PageFrame => frame_response(handlers::page_frame()).map(unleased),
        NativeRoute::ThirdPartyNotices => third_party_notices(cfg).map(unleased),
        NativeRoute::StudioUiState => {
            studio_ui_state(cfg, s.ok_or("session_absent")?, now).map(unleased)
        }
        NativeRoute::FeatureFlags => feature_flags(cfg, live),
        NativeRoute::Health => health(cfg, live, now),
        _ => Err("route_unknown"),
    }
}

/// Both isolated documents own exactly the same response headers.
fn frame_response(frame: Value) -> Result<DomainResponse, &'static str> {
    let body = frame["body"].as_str().ok_or("domain_error")?;
    let mut headers = Vec::new();
    for (name, value) in frame["headers"].as_object().ok_or("domain_error")? {
        let name = name.to_ascii_lowercase();
        let name = FRAME_HEADERS
            .into_iter()
            .find(|known| *known == name)
            .ok_or("domain_error")?;
        headers.push((name, value.as_str().ok_or("domain_error")?.to_owned()));
    }
    Ok(DomainResponse {
        status: 200,
        headers,
        body: body.as_bytes().to_vec(),
    })
}

/// `tryReadNativeThirdPartyNotices`: Next's working directory and the
/// packaged resources path, verbatim.
fn third_party_notices(cfg: &DomainConfig) -> Result<DomainResponse, &'static str> {
    let cwd = cfg
        .standalone_dir
        .as_deref()
        .ok_or("profile_non_canonical")?;
    // `process.cwd().toWellFormed()` is the path the kernel host is given.
    cwd.to_str().ok_or("domain_error")?;
    let frame = handlers::third_party_notices(cwd, cfg.value(PACKAGED_RESOURCES_PATH));
    notices_response(&frame)
}

#[path = "../../../../native/rust/codevalanche-native-host/src/desktop_information.rs"]
pub(crate) mod wire;
use wire::{Field, Flag};
pub(crate) type InfoNode = Value;
fn info_string(text: String) -> Value { Value::String(text) }
pub(crate) fn info_object(fields: Vec<(String, Value)>) -> Value {
    Value::Object(fields.into_iter().collect())
}

// Preserve insertion order even in builds without serde_json/preserve_order.
pub(crate) fn ordered_json(fields: Vec<(String, Value)>) -> Vec<u8> {
    use serde::{ser::SerializeMap, Serializer};
    let mut bytes = Vec::new();
    let mut out = serde_json::Serializer::new(&mut bytes);
    let written = out.serialize_map(Some(fields.len())).and_then(|mut map| {
        fields.iter().try_for_each(|(key, value)| map.serialize_entry(key, value))?;
        map.end()
    });
    // Text keys and JSON values always encode; half an object is never sent.
    written.map(|()| bytes).unwrap_or_default()
}

const NOTICES_UNAVAILABLE: &str = "third_party_notices_unavailable";
wire::tags! { NoticesError { Unavailable => NOTICES_UNAVAILABLE } }
wire::record! { NoticesMissing {
    required ok: Flag<false> => "ok",
    required error: NoticesError => "error",
}}

fn notices_response(frame: &Value) -> Result<DomainResponse, &'static str> {
    match (frame["status"].as_u64(), frame["error"].as_str()) {
        // `Response.json({ ok: false, error })`, keys in insertion order.
        (Some(404), Some(NOTICES_UNAVAILABLE)) => Ok(DomainResponse {
            status: wire::status(404),
            headers: vec![
                ("cache-control", "no-store".into()),
                ("content-type", JSON.into()),
            ],
            body: ordered_json(NoticesMissing { ok: Flag, error: NoticesError::Unavailable }.members()),
        }),
        (Some(200), None) => {
            let bytes = STANDARD
                .decode(frame["bodyBase64"].as_str().ok_or("domain_error")?)
                .map_err(|_| "domain_error")?;
            // `Buffer.toString("utf8")` replaces each malformed sequence.
            let text = String::from_utf8_lossy(&bytes).into_owned();
            Ok(DomainResponse {
                status: wire::status(200),
                headers: vec![
                    ("cache-control", "no-store".into()),
                    ("content-type", "text/plain; charset=utf-8".into()),
                ],
                body: text.into_bytes(),
            })
        }
        _ => Err("domain_error"),
    }
}

#[test]
fn information_notices() {
    use serde_json::json;
    let missing = || {
        let reply = notices_response(&json!({"status":404,"error":NOTICES_UNAVAILABLE})).unwrap();
        assert_eq!(reply.headers, [("cache-control", "no-store".to_owned()), ("content-type", JSON.to_owned())]);
        reply
    };
    assert_eq!(missing().body, br#"{"ok":false,"error":"third_party_notices_unavailable"}"#);
    let failed = wire::verify_message("notices", 404, NoticesMissing::schema(), 2, || {
        let reply = missing();
        (reply.status, serde_json::from_slice(&reply.body).unwrap())
    });
    let text = || {
        let reply = notices_response(&json!({"status":200,"bodyBase64":STANDARD.encode(b"x\xff\n")})).unwrap();
        assert_eq!(reply.headers, [("cache-control", "no-store".to_owned()),
            ("content-type", "text/plain; charset=utf-8".to_owned())]);
        (reply.status, Value::String(String::from_utf8(reply.body).unwrap()))
    };
    assert_eq!(text().1, "x\u{fffd}\n");
    let total = failed + wire::verify_message("text", 200, String::schema(), 0, text);
    assert_eq!(total, 8);
    assert!(notices_response(&json!({"status":200,"bodyBase64":"!"})).is_err());
    assert!(notices_response(&json!({"status":404,"error":"other"})).is_err());
    let route = NativeRoute::ThirdPartyNotices;
    println!("\nCV_INFO_ROUTE {}", json!({"id":"notices","mutations":total,"method":"GET","path":route.path(),
        "action":route.action(),"requestBytes":0,"responses":{"200":String::schema(),"404":NoticesMissing::schema()},
        "limits":{"fileBytes":handlers::desktop_third_party_notices::MAX_BYTES},"deadlines":{"nativeMs":null}}));
}

/// `tryExecuteNativeStudioAppUiState` for GET. Only the passthrough success
/// is answered; every other frame is a 500 or a re-serialized body in Node.
fn studio_ui_state(
    cfg: &DomainConfig,
    session: &AdmittedSession,
    now: SystemTime,
) -> Result<DomainResponse, &'static str> {
    let cwd = cfg.standalone_dir.as_deref().unwrap_or(Path::new(""));
    let tenant_root =
        storage_paths::tenant_storage_root(cfg.value(WORKSPACE_ROOT), cwd, &session.tenant_id)?;
    let tenant: Vec<u16> = session.tenant_id.encode_utf16().collect();
    let user: Vec<u16> = session.user_id.encode_utf16().collect();
    let frame = handlers::studio_app_ui_state_get(&tenant_root, &tenant, &user, &iso_now(now)?);
    let body = frame["bodyJson"].as_str().ok_or("domain_error")?;
    if frame["status"].as_u64() != Some(200)
        || frame.get("schemaException").is_some()
        || !body.starts_with("{\"ok\":true,")
    {
        return Err("domain_error");
    }
    let mut headers = vec![("content-type", JSON.to_owned())];
    match frame["noStore"].as_bool() {
        Some(true) => headers.push(("cache-control", "no-store, max-age=0".into())),
        Some(false) => {}
        None => return Err("domain_error"),
    }
    Ok(DomainResponse {
        status: 200,
        headers,
        body: body.as_bytes().to_vec(),
    })
}

/// `tryExecuteNativeFeatureFlags` for GET. Node reads the remote kill switch
/// before the call and again at return; the register is read the same way,
/// and an answer is given only when both reads are one settled value.
fn feature_flags(
    cfg: &DomainConfig,
    live: &LiveStateRegister,
) -> Result<(DomainResponse, Vec<(LiveKey, u64)>), &'static str> {
    let key = LiveKey::PhoneCompanionRemoteDisabled;
    let before = live
        .read(key, Instant::now())
        .ok_or("live_state_unsettled")?;
    let remotely_disabled = before.value.as_bool().ok_or("live_state_unsettled")?;
    let flags_path = feature_flags_path(cfg.value(USER_DATA_DIR))?;
    let frame = handlers::feature_flags_get(
        flags_path.as_deref(),
        cfg.value(PHONE_COMPANION_OVERRIDE),
        remotely_disabled,
    );
    if frame["status"].as_u64() != Some(200) || frame["noStore"] != Value::Bool(true) {
        return Err("domain_error");
    }
    let after = live.read(key, Instant::now()).ok_or("state_changed")?;
    if after != before {
        return Err("state_changed");
    }
    let body = if remotely_disabled {
        &frame["remoteDisabledBodyJson"]
    } else {
        &frame["remoteEnabledBodyJson"]
    };
    let body = body.as_str().ok_or("domain_error")?;
    Ok((
        DomainResponse {
            status: 200,
            headers: vec![
                ("cache-control", "no-store, max-age=0".into()),
                ("content-type", JSON.into()),
            ],
            body: body.as_bytes().to_vec(),
        },
        vec![(key, after.seq)],
    ))
}

/// `resolveCodevalancheDesktopFeatureFlagsPath`: the trimmed user data
/// directory when it is absolute, resolved, joined with the file name.
pub fn feature_flags_path(user_data_dir: Option<&str>) -> Result<Option<PathBuf>, &'static str> {
    let Some(root) = user_data_dir.map(trim).filter(|root| !root.is_empty()) else {
        return Ok(None);
    };
    if !storage_paths::is_js_absolute(root) {
        return Ok(None);
    }
    let root = storage_paths::resolve(Path::new(""), root)?;
    Ok(Some(root.join(FEATURE_FLAGS_FILE_NAME)))
}

/// How recently Node must have sent the value health reads: two heartbeats,
/// so one late or lost heartbeat still answers natively.
pub const HEALTH_MAX_AGE: Duration = HEARTBEAT.saturating_mul(2);

/// The health route: liveness plus the agent journal's preparation state,
/// which only Node's process holds. It is answered only while that process
/// is the current publisher and sent the value it reads at most
/// [`HEALTH_MAX_AGE`] ago; a dormant Node is woken by the relay.
///
/// So it can still answer `pass` for a Node that no longer would: one that
/// died, until the supervisor sees the exit and ends the generation (it polls
/// every 250 ms, `EXIT_POLL_INTERVAL`), and one alive but wedged, until its
/// last heartbeat is older than [`HEALTH_MAX_AGE`] (about two heartbeats,
/// never the whole lease), while a relayed request would get no answer.
fn health(
    cfg: &DomainConfig,
    live: &LiveStateRegister,
    now: SystemTime,
) -> Result<(DomainResponse, Vec<(LiveKey, u64)>), &'static str> {
    let read_at = Instant::now();
    let configured = cfg
        .value(AGENT_EVENT_LOG_ROOT)
        .is_some_and(|root| !trim(root).is_empty());
    let (journal, used) = if configured {
        let key = LiveKey::JournalPreparation;
        let read = live
            .read_fresh(key, read_at, HEALTH_MAX_AGE)
            .ok_or("live_state_unsettled")?;
        let journal = read
            .value
            .as_str()
            .ok_or("live_state_unsettled")?
            .to_owned();
        (journal, (key, read.seq))
    } else {
        // `not_configured` comes from the environment; any settled key shows
        // the generation's Node is up.
        let (key, read) = LiveKey::ALL
            .into_iter()
            .find_map(|key| Some((key, live.read_fresh(key, read_at, HEALTH_MAX_AGE)?)))
            .ok_or("live_state_unsettled")?;
        ("not_configured".to_owned(), (key, read.seq))
    };
    let frame = handlers::health(&iso_now(now)?, &journal);
    let body = frame["bodyJson"].as_str().ok_or("domain_error")?;
    Ok((
        DomainResponse {
            status: 200,
            headers: vec![("content-type", JSON.into())],
            body: body.as_bytes().to_vec(),
        },
        vec![used],
    ))
}

/// `new Date().toISOString()` for the years it spells with four digits.
fn iso_now(now: SystemTime) -> Result<String, &'static str> {
    let ms = now
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "domain_error")?
        .as_millis();
    let at = time::OffsetDateTime::from_unix_timestamp_nanos(
        i128::try_from(ms).map_err(|_| "domain_error")? * 1_000_000,
    )
    .map_err(|_| "domain_error")?;
    if at.year() > 9999 {
        return Err("domain_error");
    }
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.millisecond()
    ))
}
