//! The phase-2 routes (release-history, Profile, AI usage, models) answered by
//! the kernel host Node's backends call, run as a bounded child pool of the
//! shell. The shell sends the requests those backends send, built from the
//! `icuProfile` Node publishes, and answers the kernel's continuation itself:
//! labels in the shell's own order (`icu_subset::shell_order_groups`), whatever
//! the Windows region. Every other runtime question outside the pinned ICU
//! subset, frame or status relays before the first response byte.
use super::{
    client_gone,
    envelope::DomainResponse,
    gate::trim,
    icu_subset,
    live_state::{LiveKey, LiveStateRegister},
    models_native::ModelsConfig,
    respelled,
    routes::{NativeRoute, RouteMatch},
    session::{parse_strict_json, AdmittedSession},
    storage_paths,
};
use http::Uri;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// The phase-2 routes answered here; each joined once its vectors passed.
pub const PHASE_2: [NativeRoute; 4] = [
    NativeRoute::ReleaseHistory,
    NativeRoute::Profile,
    NativeRoute::AiUsage,
    NativeRoute::Models,
];

const KERNEL_HOST_PATH: &str = "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH";

#[cfg(test)]
#[path = "kernel_release_tests.rs"]
mod release_tests;
#[cfg(test)]
#[path = "kernel_pool_tests.rs"]
mod pool_tests;
/// The values that decide whether Node hands these routes to the kernel host.
const OWNER_KEYS: [&str; 4] = [
    "NODE_ENV",
    "CODEVALANCHE_SERVICE_MODE",
    "CODEVALANCHE_DESKTOP_API_BACKEND",
    KERNEL_HOST_PATH,
];
/// `nativeChildEnvironment` (lib/desktop/platform/nativeEnvironment.ts): the
/// only variables Node hands a native helper.
#[cfg(windows)]
const CHILD_ENV: [&str; 6] = ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"];
#[cfg(not(windows))]
const CHILD_ENV: [&str; 4] = ["HOME", "TMPDIR", "LANG", "LC_ALL"];
/// The hello Node's kernel client opens with (`NATIVE_PROTOCOL_VERSION`,
/// `CODEVALANCHE_KERNEL_API_VERSION`, `CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION`).
const PROTOCOL_VERSION: u64 = 1;
const API_VERSION: u64 = 1;
const BULK_PROTOCOL_VERSION: u64 = 2;
/// The protocol's frame bound. A larger request needs the bulk transfer
/// Node's client speaks, so it relays.
const MAX_REQUEST_FRAME: usize = 1024 * 1024;
/// Replies and bodies held in shell memory; a larger one relays.
const MAX_REPLY_FRAME: usize = 64 * 1024 * 1024;
const MAX_SESSIONS: usize = 2;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// LocalDev entitlements: fixed global roles, and `projectRoles: {}`, whose
/// visible truthy keys `visibleProjectRoleKeys` walks off `Object.prototype`
/// (`kernelRequests` of the AI usage vectors).
const GLOBAL_ROLES: [&str; 2] = ["owner", "tenant_admin"];
const PROJECT_ROLE_KEYS: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];
/// `USAGE_STRING_MARKER` (aiUsageBackend.ts).
const USAGE_STRING_MARKER: char = '\u{f0000}';
const JSON_TYPE: &str = "application/json";

pub struct KernelConfig {
    /// The kernel host the sidecar was told to use, trimmed as Node trims it,
    /// when it is an absolute path.
    host_path: Option<String>,
    child_env: Vec<(String, String)>,
    routes: Vec<NativeRoute>,
    pub models: ModelsConfig,
    /// The zone Node reads a date without an offset in: its `TZ`, else the
    /// system's. The sidecar starts with this same environment.
    local_zone: String,
}
impl KernelConfig {
    pub fn from_values(environment: &HashMap<&str, &str>) -> Self {
        let value = |key: &str| environment.get(key).copied();
        // `resolveCodevalancheKernelHostPath` resolves a relative override
        // against Next's working directory and the shell would spawn it
        // against its own: only an absolute one names the same file to both.
        let host_path = value(KERNEL_HOST_PATH)
            .map(trim)
            .filter(|path| storage_paths::is_js_absolute(path) && Path::new(path).is_absolute())
            .map(str::to_owned);
        // Node hands these routes to the kernel host only with the native
        // backend selected, and its proxy serves them outside accounts mode.
        let native_owner = !respelled(environment, &OWNER_KEYS)
            && value("NODE_ENV") == Some("production")
            && value("CODEVALANCHE_SERVICE_MODE").unwrap_or("").is_empty()
            && matches!(
                value("CODEVALANCHE_DESKTOP_API_BACKEND"),
                None | Some("rust")
            )
            && host_path.is_some();
        let mut child_env: Vec<(String, String)> = Vec::new();
        let mut names: Vec<(&str, &str)> = environment.iter().map(|(k, v)| (*k, *v)).collect();
        names.sort();
        for (name, value) in names {
            let upper = name.to_ascii_uppercase();
            if CHILD_ENV.contains(&upper.as_str())
                && !child_env
                    .iter()
                    .any(|(seen, _)| seen.eq_ignore_ascii_case(name))
            {
                child_env.push((name.to_owned(), value.to_owned()));
            }
        }
        Self {
            host_path,
            child_env,
            routes: if native_owner {
                PHASE_2.to_vec()
            } else {
                Vec::new()
            },
            models: ModelsConfig::from_values(environment),
            local_zone: icu_subset::local_zone(value("TZ")),
        }
    }

    /// Why `route` always relays under this configuration.
    pub fn unservable(&self, route: NativeRoute) -> Option<&'static str> {
        if self.routes.is_empty() {
            return Some("profile_non_canonical");
        }
        if !self.routes.contains(&route) {
            return Some("route_unknown");
        }
        (route == NativeRoute::Models)
            .then(|| self.models.unservable())
            .flatten()
    }
}

/// The phase-2 answer, and the `icuProfile` sequence it was computed from.
pub fn serve(
    m: &RouteMatch,
    s: &AdmittedSession,
    uri: &Uri,
    cfg: &KernelConfig,
    live: &LiveStateRegister,
    now: SystemTime,
) -> Result<(DomainResponse, Vec<(LiveKey, u64)>), &'static str> {
    if let Some(reason) = cfg.unservable(m.route) {
        return Err(reason);
    }
    let read = live
        .read(LiveKey::IcuProfile, Instant::now())
        .ok_or("live_state_unsettled")?;
    let profile = &read.value;
    // The models catalogue asks the runtime nothing; the others are answered
    // only for the runtime the subset was proven on.
    if profile["protocolVersion"] != 1
        || (m.route != NativeRoute::Models && !icu_subset::runtime_pinned(&profile["runtime"]))
    {
        return Err("icu_out_of_subset");
    }
    // The binary Node resolved must be the one the shell itself configured.
    let host = match (profile["kernelHostPath"].as_str(), cfg.host_path.as_deref()) {
        (Some(published), Some(configured)) if published == configured => configured,
        _ => return Err("profile_non_canonical"),
    };
    let kernel = Kernel {
        host,
        env: &cfg.child_env,
    };
    let now_ms = now
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "domain_error")?
        .as_millis();
    let now_ms = i64::try_from(now_ms).map_err(|_| "domain_error")?;
    let response = match m.route {
        NativeRoute::ReleaseHistory => release_history(&kernel, profile, &cfg.local_zone),
        NativeRoute::Profile => usage(&kernel, UsageRoute::Profile, s, uri, profile, now_ms, &cfg.local_zone),
        NativeRoute::AiUsage => usage(&kernel, UsageRoute::AiUsage, s, uri, profile, now_ms, &cfg.local_zone),
        NativeRoute::Models => models(&kernel, &cfg.models),
        _ => Err("route_unknown"),
    }?;
    Ok((response, vec![(LiveKey::IcuProfile, read.seq)]))
}

// ---------------------------------------------------------------------------
// Release history (`tryReadNativeDesktopReleaseHistory`)
// ---------------------------------------------------------------------------

fn release_history(kernel: &Kernel, profile: &Value, local_zone: &str) -> Result<DomainResponse, &'static str> {
    let published = &profile["releaseHistory"];
    let invalid = "live_state_unsettled";
    let mut input = serde_json::Map::new();
    input.insert(
        "cwd".into(),
        published["cwd"].as_str().ok_or(invalid)?.into(),
    );
    input.insert(
        "currentVersion".into(),
        published["currentVersion"].as_str().ok_or(invalid)?.into(),
    );
    let units = published["currentVersionUnits"].as_array().ok_or(invalid)?;
    if !units
        .iter()
        .all(|unit| unit.as_u64().is_some_and(|unit| unit <= 0xffff))
    {
        return Err(invalid);
    }
    input.insert("currentVersionUnits".into(), Value::Array(units.clone()));
    match published.get("userDataDir") {
        None => {}
        Some(Value::String(dir)) => {
            input.insert("userDataDir".into(), dir.as_str().into());
        }
        Some(_) => return Err(invalid),
    }
    if !published["datePresentation"].is_object() {
        return Err(invalid);
    }
    input.insert(
        "datePresentation".into(),
        published["datePresentation"].clone(),
    );

    let mut session = kernel.checkout("workspace_read")?;
    let request = |session: &mut Lease, input: Value| {
        session.request("desktopReleaseHistoryRead", input, "desktopReleaseHistory")
    };
    let mut frame = request(&mut session, Value::Object(input))?;
    if frame["phase"] == "dateValidation" {
        let candidates = frame["dateCandidates"].as_object().ok_or("domain_error")?;
        if !frame["snapshot"].is_object() {
            return Err("domain_error");
        }
        // Invalid audit dates invalidate their collection through the native
        // continuation; they must not hide the installed version or changelog.
        let mut validity = serde_json::Map::new();
        for group in ["install", "checks"] {
            let mut flags = Vec::new();
            for units in candidates
                .get(group)
                .and_then(Value::as_array)
                .ok_or("domain_error")?
            {
                let units = units
                    .as_array()
                    .ok_or("domain_error")?
                    .iter()
                    .map(|unit| unit.as_u64().and_then(|unit| u16::try_from(unit).ok()))
                    .collect::<Option<Vec<u16>>>()
                    .ok_or("domain_error")?;
                let valid = String::from_utf16(&units).ok().and_then(|text| icu_subset::date_ms_in(&text, local_zone)).is_some();
                flags.push(Value::Bool(valid));
            }
            validity.insert(group.into(), Value::Array(flags));
        }
        frame = request(
            &mut session,
            json!({"operation": "finalize", "snapshot": frame["snapshot"], "dateValidity": validity}),
        )?;
    }
    history_response(&frame)
}

const HISTORY_STATUSES: [u64; 3] = [200, 422, 503];

// Preserve the host's JS serialization, including unpaired UTF-16 units.
fn history_response(frame: &Value) -> Result<DomainResponse, &'static str> {
    let status = frame["status"].as_u64().ok_or("domain_error")?;
    let body = frame["bodyJson"].as_str().ok_or("domain_error")?;
    if !HISTORY_STATUSES.contains(&status) {
        return Err("domain_error");
    }
    Ok(DomainResponse {
        status: status as u16,
        headers: vec![
            ("cache-control", "no-store".into()),
            ("content-type", JSON_TYPE.into()),
        ],
        body: body.as_bytes().to_vec(),
    })
}

#[test]
fn information_history_route() {
    let raw = r#"{"currentVersion":"\ud83e"}"#;
    for status in HISTORY_STATUSES {
        let reply = history_response(&json!({"status":status,"bodyJson":raw})).unwrap();
        assert_eq!(u64::from(reply.status), status);
        assert_eq!(reply.body, raw.as_bytes());
        assert_eq!(reply.headers, [("cache-control", "no-store".to_owned()), ("content-type", JSON_TYPE.to_owned())]);
    }
    assert!(history_response(&json!({"status":201,"bodyJson":raw})).is_err());
    assert!(history_response(&json!({"status":200})).is_err());
    let route = NativeRoute::ReleaseHistory;
    println!("\nCV_INFO_ROUTE {}", json!({"id":"history","method":"GET","path":route.path(),
        "action":route.action(),"requestBytes":0,"statuses":HISTORY_STATUSES,
        "deadlines":{"kernelRequestMs":REQUEST_TIMEOUT.as_millis(),"kernelHandshakeMs":HANDSHAKE_TIMEOUT.as_millis()}}));
}

// ---------------------------------------------------------------------------
// Models (`tryReadNativeModelsCatalog`)
// ---------------------------------------------------------------------------

fn models(kernel: &Kernel, cfg: &ModelsConfig) -> Result<DomainResponse, &'static str> {
    let input = cfg.input()?.clone();
    let mut session = kernel.checkout("text_compute")?;
    let frame = session.request("modelsCatalog", input, "modelsCatalog")?;
    drop(session);
    let answer = cfg.answer(&frame)?;
    // A key saved while the catalogue was computed may already be Node's.
    cfg.input().map_err(|_| "state_changed")?;
    Ok(answer)
}

// ---------------------------------------------------------------------------
// Profile and AI usage (`withNativeUsageTransport`)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
enum UsageRoute {
    Profile,
    AiUsage,
}

fn usage(
    kernel: &Kernel,
    route: UsageRoute,
    s: &AdmittedSession,
    uri: &Uri,
    profile: &Value,
    now_ms: i64,
    local_zone: &str,
) -> Result<DomainResponse, &'static str> {
    let ledger = profile["usage"]["ledgerRootPath"]
        .as_str()
        .ok_or("live_state_unsettled")?;
    let pairs = query_pairs(uri.query().unwrap_or(""))?;
    let first = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    };
    let query: Vec<Value> = pairs
        .iter()
        .map(|(key, value)| json!([key, encode_usage_string(value)]))
        .collect();
    let (kind, result, mut input, calendar_zone) = match route {
        UsageRoute::Profile => {
            // `query.get("timeZone")?.trim() || "UTC"` and its formatter.
            let zone = first("timeZone").map(trim).filter(|zone| !zone.is_empty()).unwrap_or("UTC");
            let today = codevalanche_native_host::desktop_calendar::fields(now_ms, zone);
            let input = json!({
                "rootPath": ledger,
                "query": query,
                "subject": {"tenantId": encode_usage_string(&s.tenant_id), "userId": encode_usage_string(&s.user_id)},
                "timeZonePrimitive": {"valid": today.is_some(), "today": today.as_deref().and_then(|fields| fields.get(..10)).unwrap_or("")},
            });
            ("usageProfileRead", "usageProfile", input, Some(zone.to_owned()))
        }
        UsageRoute::AiUsage => {
            // `new Date(query.get(key) ?? "")`, as `toISOString()` when finite.
            let date = |key: &str| -> Result<Value, &'static str> {
                match first(key).unwrap_or("") {
                    "" => Ok(Value::Null),
                    text => icu_subset::date_ms_in(text, local_zone)
                        .and_then(icu_subset::iso_string)
                        .map(Value::from)
                        .ok_or("icu_out_of_subset"),
                }
            };
            let input = json!({
                "rootPath": ledger,
                "query": query,
                "subject": {
                    "tenantId": encode_usage_string(&s.tenant_id), "userId": encode_usage_string(&s.user_id),
                    "roles": GLOBAL_ROLES, "projectIds": PROJECT_ROLE_KEYS,
                },
                "datePrimitives": {"from": date("from")?, "to": date("to")?},
            });
            ("aiUsageRead", "aiUsage", input, None)
        }
    };
    let directory = TransportDirectory::create()?;
    input["transportDirectory"] = directory.path_value()?;
    let mut session = kernel.checkout("workspace_write")?;
    let mut request = |input: Value| -> Result<Value, &'static str> {
        let frame = session.request(kind, input, result)?;
        if frame.get("transportError").is_some_and(Value::is_string) {
            return Err("domain_error");
        }
        Ok(frame)
    };
    let mut frame = request(input)?;
    if frame["continuationFile"] == true {
        let mut primitives = Vec::new();
        if route == UsageRoute::Profile {
            for timestamp in directory.values("timestamps")? {
                // `formatToParts(new Date(timestamp))` throws on an invalid
                // date, which Node turns into a 500.
                let instant = icu_subset::date_ms_in(&timestamp, local_zone).ok_or("native_calendar_invalid")?;
                let fields = codevalanche_native_host::desktop_calendar::fields(instant, calendar_zone.as_deref().unwrap_or("UTC")).ok_or("native_calendar_invalid")?;
                primitives.push(json!({"kind": "calendar", "value": [timestamp, fields]}));
            }
        }
        let values = directory.values("collation")?;
        for group in icu_subset::shell_order_groups(values) {
            primitives.push(json!({"kind": "collation", "value": group}));
        }
        directory.write_primitives(&primitives)?;
        frame = request(
            json!({"continuationFile": true, "transportDirectory": directory.path_value()?}),
        )?;
    }
    // `transport.response`: a 500 is Node's own error answer and relays.
    let status = frame["status"].as_u64().ok_or("domain_error")?;
    if ![200, 400, 404].contains(&status) || frame["bodyFile"] != true {
        return Err("domain_error");
    }
    if frame["jsonParseDiagnosticFile"] == true {
        // Node swaps the body for its own parse error only when the
        // diagnostic does not parse; strict JSON always does.
        parse_strict_json(&directory.read("diagnostic.json")?).ok_or("domain_error")?;
    }
    let mut headers = Vec::new();
    if route == UsageRoute::Profile {
        headers.push(("cache-control", "no-store, max-age=0".to_owned()));
    }
    headers.push(("content-type", JSON_TYPE.to_owned()));
    Ok(DomainResponse {
        status: status as u16,
        headers,
        body: directory.read("body.json")?,
    })
}

/// `new URL(request.url).searchParams` for a printable ASCII query: the URL
/// parser keeps every such byte, and the form decoding below is the one
/// `URLSearchParams` applies. A value that is not UTF-8 once decoded relays.
pub fn query_pairs(query: &str) -> Result<Vec<(String, String)>, &'static str> {
    if !query.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("icu_out_of_subset");
    }
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            Ok((form_decode(key)?, form_decode(value)?))
        })
        .collect()
}

fn form_decode(value: &str) -> Result<String, &'static str> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |at: usize| {
            bytes
                .get(at)
                .and_then(|byte| char::from(*byte).to_digit(16))
        };
        match (bytes[index], hex(index + 1), hex(index + 2)) {
            (b'%', Some(high), Some(low)) => {
                decoded.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
            (b'+', _, _) => decoded.push(b' '),
            (byte, _, _) => decoded.push(byte),
        }
        index += 1;
    }
    String::from_utf8(decoded).map_err(|_| "icu_out_of_subset")
}

/// `encodeUsageString` for a well-formed string: only the marker itself is escaped.
fn encode_usage_string(value: &str) -> String {
    value.replace(USAGE_STRING_MARKER, "\u{f0000}m")
}

/// The private per-request directory the usage kernels exchange files through.
struct TransportDirectory(PathBuf);
impl TransportDirectory {
    fn create() -> Result<Self, &'static str> {
        let path = std::env::temp_dir().join(format!(
            "codevalanche-usage-transport-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).map_err(|_| "domain_error")?;
        Ok(Self(path))
    }

    fn path_value(&self) -> Result<Value, &'static str> {
        Ok(self.0.to_str().ok_or("domain_error")?.into())
    }

    fn read(&self, name: &str) -> Result<Vec<u8>, &'static str> {
        let file = fs::File::open(self.0.join(name)).map_err(|_| "domain_error")?;
        let mut bytes = Vec::new();
        file.take(MAX_REPLY_FRAME as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "domain_error")?;
        if bytes.len() > MAX_REPLY_FRAME {
            return Err("domain_error");
        }
        Ok(bytes)
    }

    /// `transport.values`: one JSON string per line.
    fn values(&self, name: &str) -> Result<Vec<String>, &'static str> {
        let bytes = self.read(&format!("{name}.jsonl"))?;
        let mut values = Vec::new();
        for line in bytes.split(|byte| *byte == b'\n') {
            if line.is_empty() {
                continue;
            }
            match parse_strict_json(line) {
                Some(Value::String(value)) => values.push(value),
                _ => return Err("domain_error"),
            }
        }
        Ok(values)
    }

    fn write_primitives(&self, rows: &[Value]) -> Result<(), &'static str> {
        let mut text = String::new();
        for row in rows {
            text.push_str(&row.to_string());
            text.push('\n');
        }
        codevalanche_fs_journal::atomic::write_scratch_file(&self.0.join("primitives.jsonl"), text.as_bytes())
            .map_err(|_| "domain_error")
    }
}
impl Drop for TransportDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// ---------------------------------------------------------------------------
// The kernel host child pool
// ---------------------------------------------------------------------------

struct Kernel<'a> {
    host: &'a str,
    env: &'a [(String, String)],
}
impl Kernel<'_> {
    /// A session granted `capability`: an idle one, or a new one once the
    /// pool has room. A full pool queues until the request's deadline and is
    /// `kernel_busy` only after that (see [`acquire_slot`]).
    fn checkout(&self, capability: &'static str) -> Result<Lease, &'static str> {
        let key = (self.host.to_owned(), capability);
        let gone = client_gone::current();
        if let Some(session) = acquire_slot(&key)? {
            return Ok(Lease {
                key,
                session: Some(session),
                healthy: true,
                gone,
            });
        }
        let mut lease = Lease {
            key,
            session: None,
            healthy: false,
            gone,
        };
        lease.session = Some(Session::spawn(self.host, capability, self.env)?);
        lease.healthy = true;
        Ok(lease)
    }
}

#[derive(Default)]
struct Pool {
    idle: Vec<Session>,
    busy: usize,
    /// Callers queued for a slot of this pool.
    waiting: usize,
    /// Signalled whenever a lease of this pool gives its slot back.
    freed: Arc<Condvar>,
}

type PoolKey = (String, &'static str);


/// How long a call made outside an ingress request (which sets no deadline)
/// waits for a slot.
const SLOT_WAIT_OUTSIDE_REQUEST: Duration = Duration::from_secs(10);
/// How often a queued or running call looks whether its page went away.
const ABANDON_CHECK: Duration = Duration::from_millis(100);

/// Takes a slot of `key`'s pool: `Some` reuses an idle session, `None` means
/// the caller spawns one. A busy pool is waited on until the deadline of the
/// request this thread serves ([`client_gone::deadline`]), so the request
/// never waits longer here than the ingress already allowed it in total; a
/// request whose page went away leaves the queue instead.
fn acquire_slot(key: &PoolKey) -> Result<Option<Session>, &'static str> {
    let gone = client_gone::current();
    let deadline = client_gone::deadline().unwrap_or_else(|| Instant::now() + SLOT_WAIT_OUTSIDE_REQUEST);
    let mut pools = pools();
    loop {
        if gone.load(Ordering::Acquire) {
            return Err("client_gone");
        }
        let pool = pools.entry(key.clone()).or_default();
        while let Some(session) = pool.idle.pop() {
            if session.idle_since.elapsed() < IDLE_TIMEOUT {
                pool.busy += 1;
                return Ok(Some(session));
            }
            session.close();
        }
        if pool.busy < MAX_SESSIONS {
            pool.busy += 1;
            return Ok(None);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("kernel_busy");
        }
        pool.waiting += 1;
        let freed = pool.freed.clone();
        pools = freed
            .wait_timeout(pools, left.min(ABANDON_CHECK))
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .0;
        if let Some(pool) = pools.get_mut(key) {
            pool.waiting -= 1;
        }
    }
}

fn pools() -> std::sync::MutexGuard<'static, HashMap<PoolKey, Pool>> {
    static POOLS: OnceLock<Mutex<HashMap<PoolKey, Pool>>> = OnceLock::new();
    POOLS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Closes idle sessions once they have waited `IDLE_TIMEOUT`, while any wait.
fn reap_idle_sessions() {
    static REAPING: AtomicBool = AtomicBool::new(false);
    if REAPING.swap(true, Ordering::AcqRel) {
        return;
    }
    let spawned = thread::Builder::new()
        .name("kernel-pool-reaper".into())
        .spawn(|| loop {
            thread::sleep(IDLE_TIMEOUT / 4);
            let mut pools = pools();
            for pool in pools.values_mut() {
                let (live, expired) = std::mem::take(&mut pool.idle)
                    .into_iter()
                    .partition(|session| session.idle_since.elapsed() < IDLE_TIMEOUT);
                pool.idle = live;
                expired.into_iter().for_each(Session::close);
            }
            pools.retain(|_, pool| pool.busy > 0 || pool.waiting > 0 || !pool.idle.is_empty());
            if pools.values().all(|pool| pool.idle.is_empty()) {
                REAPING.store(false, Ordering::Release);
                return;
            }
        });
    if spawned.is_err() {
        REAPING.store(false, Ordering::Release);
    }
}

/// A checked-out session; it returns to the pool only after a clean exchange.
struct Lease {
    key: PoolKey,
    session: Option<Session>,
    healthy: bool,
    /// Raised when the page that asked went away.
    gone: Arc<AtomicBool>,
}
impl Lease {
    fn request(&mut self, kind: &str, input: Value, result: &str) -> Result<Value, &'static str> {
        let session = self.session.as_mut().ok_or("kernel_unavailable")?;
        let id = session.next_id;
        let mut line = serde_json::to_vec(&json!({"id": id, "type": kind, "input": input}))
            .map_err(|_| "domain_error")?;
        line.push(b'\n');
        if line.len() > MAX_REQUEST_FRAME {
            return Err("kernel_frame_too_large");
        }
        session.next_id += 1;
        self.healthy = false;
        session
            .stdin
            .write_all(&line)
            .and_then(|()| session.stdin.flush())
            .map_err(|_| "kernel_unavailable")?;
        // A page that went away ends the call here: the session, mid-request,
        // is closed with the lease and its slot is free for the next caller.
        let reply = session.receive_unless(REQUEST_TIMEOUT, &self.gone)?;
        if reply["id"] != id {
            return Err("kernel_protocol");
        }
        self.healthy = true;
        if reply["status"] != "ok" || reply["result"] != result {
            return Err("domain_error");
        }
        match reply.get("response") {
            Some(response @ Value::Object(_)) => Ok(response.clone()),
            _ => Err("domain_error"),
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let session = self.session.take();
        let mut pools = pools();
        let pool = pools.entry(self.key.clone()).or_default();
        pool.busy = pool.busy.saturating_sub(1);
        pool.freed.notify_all();
        match session {
            Some(mut session) if self.healthy => {
                session.idle_since = Instant::now();
                pool.idle.push(session);
                drop(pools);
                reap_idle_sessions();
            }
            Some(session) => {
                drop(pools);
                session.close();
            }
            None => {}
        }
    }
}

struct Session {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<Option<Vec<u8>>>,
    next_id: u64,
    idle_since: Instant,
}
impl Session {
    fn spawn(host: &str, capability: &str, env: &[(String, String)]) -> Result<Self, &'static str> {
        let mut command = Command::new(host);
        command
            .args(["--kernel", "--capability", capability])
            .env_clear()
            .envs(env.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = codevalanche_platform::spawn_background(&mut command)
            .map_err(|_| "kernel_unavailable")?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("kernel_unavailable");
        };
        let (sender, lines) = mpsc::channel();
        let reader = thread::Builder::new()
            .name("kernel-pool-reader".into())
            .spawn(move || {
                let mut stdout = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    let read = (&mut stdout)
                        .take(MAX_REPLY_FRAME as u64 + 1)
                        .read_until(b'\n', &mut line);
                    let complete = matches!(read, Ok(n) if n > 0) && line.last() == Some(&b'\n');
                    if !complete {
                        let _ = sender.send(None);
                        return;
                    }
                    line.pop();
                    if sender.send(Some(line)).is_err() {
                        return;
                    }
                }
            });
        let mut session = Self {
            child,
            stdin,
            lines,
            next_id: 1,
            idle_since: Instant::now(),
        };
        if reader.is_err() {
            session.close();
            return Err("kernel_unavailable");
        }
        match session.handshake(capability) {
            Ok(()) => Ok(session),
            Err(reason) => {
                session.close();
                Err(reason)
            }
        }
    }

    /// The hello Node's client sends, and the same fail-closed reading of the ack.
    fn handshake(&mut self, capability: &str) -> Result<(), &'static str> {
        let hello = json!({
            "type": "hello", "protocolVersion": PROTOCOL_VERSION, "apiVersion": API_VERSION,
            "bulkProtocolVersion": BULK_PROTOCOL_VERSION, "client": "codevalanche-desktop-shell",
        });
        self.stdin
            .write_all(format!("{hello}\n").as_bytes())
            .and_then(|()| self.stdin.flush())
            .map_err(|_| "kernel_unavailable")?;
        let ack = self.receive(HANDSHAKE_TIMEOUT)?;
        let granted = ack["capabilities"]
            .as_array()
            .is_some_and(|granted| granted.iter().any(|name| name == capability));
        if ack["type"] != "hello_ack"
            || ack["protocolVersion"] != PROTOCOL_VERSION
            || ack["apiVersion"] != API_VERSION
            || ack["bulkProtocolVersion"] != BULK_PROTOCOL_VERSION
            || !granted
        {
            return Err("kernel_protocol");
        }
        Ok(())
    }

    /// [`Session::receive`], given up as `client_gone` once `gone` is raised.
    fn receive_unless(&mut self, timeout: Duration, gone: &AtomicBool) -> Result<Value, &'static str> {
        let deadline = Instant::now() + timeout;
        loop {
            if gone.load(Ordering::Acquire) {
                return Err("client_gone");
            }
            let left = deadline.saturating_duration_since(Instant::now());
            match self.lines.recv_timeout(left.min(ABANDON_CHECK)) {
                Ok(Some(line)) => return serde_json::from_slice(&line).map_err(|_| "kernel_protocol"),
                Ok(None) | Err(RecvTimeoutError::Disconnected) => return Err("kernel_unavailable"),
                Err(RecvTimeoutError::Timeout) if left <= ABANDON_CHECK => return Err("kernel_timeout"),
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }

    fn receive(&mut self, timeout: Duration) -> Result<Value, &'static str> {
        match self.lines.recv_timeout(timeout) {
            Ok(Some(line)) => serde_json::from_slice(&line).map_err(|_| "kernel_protocol"),
            Ok(None) | Err(RecvTimeoutError::Disconnected) => Err("kernel_unavailable"),
            Err(RecvTimeoutError::Timeout) => Err("kernel_timeout"),
        }
    }

    /// Ends the host: it exits on its own when stdin closes, and is killed
    /// if it has not.
    fn close(mut self) {
        drop(self.stdin);
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}
