use super::{
    iso, process,
    profiles::{self, Provider},
};
use crate::{storage, Context};
use serde_json::{json, Value};
#[cfg(unix)]
use std::time::UNIX_EPOCH;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Clone)]
pub struct Status {
    pub installed: bool,
    pub executable: Option<PathBuf>,
    pub present: bool,
    pub state: &'static str,
    pub account: Option<String>,
    pub plan: Option<String>,
    pub recorded: bool,
    pub fingerprint: Option<String>,
    pub home: PathBuf,
    pub marker: Option<Value>,
}
fn volatile_records() -> &'static Mutex<BTreeMap<PathBuf, Value>> {
    static RECORDS: OnceLock<Mutex<BTreeMap<PathBuf, Value>>> = OnceLock::new();
    RECORDS.get_or_init(Default::default)
}
fn record_shape(value: &Value) -> bool {
    matches!(value["version"].as_u64(), Some(2 | 3))
        && (value["authorityEpoch"].is_null() || value["authorityEpoch"].is_string())
        && value["credentialPath"].is_string()
        && value["credentialFingerprint"].is_string()
        && value["checkedAt"].is_string()
        && matches!(
            value["state"].as_str(),
            Some("verified" | "unverified" | "invalid")
        )
        && (value["version"] == 2
            || value["planRef"].is_null()
            || profiles::text(&value["planRef"]).is_some_and(|s| s.encode_utf16().count() <= 128))
}
fn selected_marker(path: &Path) -> Option<Value> {
    let disk = profiles::read(path);
    let volatile = volatile_records()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(path)
        .cloned();
    let Some(disk) = disk else {
        return if fs::symlink_metadata(path).is_err() {
            volatile
        } else {
            None
        };
    };
    if !record_shape(&disk) {
        return None;
    }
    let Some(volatile) = volatile else {
        return Some(disk);
    };
    let time = |v: &Value| {
        v["checkedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
    };
    let priority = |v: &Value| match v["state"].as_str() {
        Some("invalid") => 2,
        Some("unverified") => 1,
        _ => 0,
    };
    if time(&volatile) > time(&disk)
        || (time(&volatile) == time(&disk) && priority(&volatile) > priority(&disk))
    {
        Some(volatile)
    } else {
        Some(disk)
    }
}
impl Status {
    pub fn signed_in(&self) -> bool {
        self.installed && self.present && self.state == "verified"
    }
}
pub fn fingerprint(path: &Path) -> Option<String> {
    if !profiles::plain_path(path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let m = file.metadata().ok()?;
    if !m.is_file() || m.len() == 0 {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        let mut basic = std::mem::MaybeUninit::<FILE_BASIC_INFO>::uninit();
        // SAFETY: both records are correctly sized outputs and the file owns its handle.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0
            || unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    basic.as_mut_ptr().cast(),
                    std::mem::size_of::<FILE_BASIC_INFO>() as u32,
                )
            } == 0
        {
            return None;
        }
        // SAFETY: successful calls initialized both output records.
        let info = unsafe { info.assume_init() };
        let basic = unsafe { basic.assume_init() };
        if info.nNumberOfLinks != 1 {
            return None;
        }
        let ns = |ticks: i64| (i128::from(ticks) - 116444736000000000i128) * 100;
        return Some(format!(
            "{}:{}:{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            m.len(),
            ns(m.creation_time() as i64),
            ns(m.last_write_time() as i64),
            ns(basic.ChangeTime)
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let birth = m
            .created()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos();
        Some(format!(
            "{}:{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            birth,
            i128::from(m.mtime()) * 1_000_000_000 + i128::from(m.mtime_nsec()),
            i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec())
        ))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = UNIX_EPOCH;
        None
    }
}
pub fn marker_path(ctx: &Context, home: &Path) -> PathBuf {
    let base = ctx
        .env("CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            ctx.env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .and_then(|p| p.parent().map(|p| p.join("claude-auth-verification.json")))
        })
        .or_else(|| {
            ctx.env("USERPROFILE")
                .or_else(|| ctx.env("HOME"))
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(".creator/claude-auth-verification.json"))
        })
        .unwrap_or_else(|| ctx.user_data.join("claude-auth-verification.json"));
    if let Ok(relative) = home.strip_prefix(Provider::Claude.root(ctx)) {
        if let Some(id) = relative.to_str().filter(|id| profiles::valid_id(id)) {
            let stem = base
                .file_stem()
                .and_then(|v| v.to_str())
                .unwrap_or("claude-auth-verification");
            return base.with_file_name(format!(
                "{stem}.{id}.{}",
                base.extension().and_then(|v| v.to_str()).unwrap_or("json")
            ));
        }
    }
    base
}
pub fn detect(ctx: &Context, home: &Path) -> Status {
    let executable = process::executable(ctx, Provider::Claude);
    let path = home.join(".credentials.json");
    let fingerprint = fingerprint(&path).or_else(|| {
        default_keychain_fingerprint(ctx, home, executable.is_some(), platform())
            .map(str::to_string)
    });
    let present = fingerprint.is_some();
    let mut marker = selected_marker(&marker_path(ctx, home));
    let valid = marker.as_ref().is_some_and(|v| {
        matches!(v["version"].as_u64(), Some(2 | 3))
            && v["credentialPath"].as_str() == path.to_str()
            && v["credentialFingerprint"].as_str() == fingerprint.as_deref()
            && v["checkedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .is_some_and(|at| {
                    let age = ctx.now_ms - at.timestamp_millis();
                    (0..=12 * 60 * 60 * 1000).contains(&age)
                })
            && matches!(
                v["state"].as_str(),
                Some("verified" | "unverified" | "invalid")
            )
    });
    if !valid {
        marker = None;
    }
    let state = if !present {
        "missing"
    } else {
        match marker.as_ref().and_then(|v| v["state"].as_str()) {
            Some("verified") => "verified",
            Some("invalid") => "invalid",
            _ => "unverified",
        }
    };
    let plan = marker
        .as_ref()
        .filter(|v| v["version"] == 3)
        .and_then(|v| profiles::text(&v["planRef"]));
    Status {
        installed: executable.is_some(),
        executable,
        present,
        state,
        account: None,
        plan,
        recorded: marker.is_some(),
        fingerprint,
        home: home.to_path_buf(),
        marker,
    }
}
fn platform() -> &'static str {
    codevalanche_platform::node_platform()
}
pub(super) fn default_keychain_fingerprint(
    ctx: &Context,
    home: &Path,
    installed: bool,
    platform: &str,
) -> Option<&'static str> {
    // This non-secret sentinel permits the official probe; only its bound marker
    // can attest a subscription. A named profile never shares the machine keychain.
    (platform == "darwin"
        && installed
        && ctx
            .env("CLAUDE_CONFIG_DIR")
            .is_none_or(|s| crate::trim_ecma(s).is_empty())
        && Provider::Claude.home(ctx).as_deref() == Some(home))
    .then_some("codevalanche.claude-code.default-macos-keychain.v1")
}
pub fn credential_fingerprint(ctx: &Context, home: &Path) -> Option<String> {
    fingerprint(&home.join(".credentials.json")).or_else(|| {
        default_keychain_fingerprint(
            ctx,
            home,
            process::executable(ctx, Provider::Claude).is_some(),
            platform(),
        )
        .map(str::to_string)
    })
}
fn record_write_lock() -> &'static Mutex<()> {
    static WRITER: Mutex<()> = Mutex::new(());
    &WRITER
}

pub fn record(ctx: &Context, status: &Status, state: &str, plan: Option<&str>) -> bool {
    let _writer = record_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    if !ctx.secret_authority_current()
        || status.fingerprint.is_none()
        || credential_fingerprint(ctx, &status.home) != status.fingerprint
    {
        return false;
    }
    let path = marker_path(ctx, &status.home);
    let credential = status.home.join(".credentials.json");
    if state == "verified" && selected_marker(&path).is_some_and(|latest| {
        latest["credentialPath"].as_str() == credential.to_str()
            && latest["credentialFingerprint"].as_str() == status.fingerprint.as_deref()
            && latest["state"] != "verified"
            && status.marker.as_ref() != Some(&latest)
    }) {
        return false;
    }
    let value = json!({"version":3,"authorityEpoch":null,"credentialPath":credential,"credentialFingerprint":status.fingerprint,"state":state,"checkedAt":iso(ctx.now_ms),"planRef":plan});
    let written = storage::write_json_atomic(&path, &value).is_ok();
    let mut records = volatile_records().lock().unwrap_or_else(|e| e.into_inner());
    if written {
        records.remove(&path);
    } else {
        records.insert(path, value);
        while records.len() > 128 {
            let first = records.keys().next().cloned().unwrap();
            records.remove(&first);
        }
    }
    drop(records);
    ctx.secret_authority_current()
        && credential_fingerprint(ctx, &status.home) == status.fingerprint
}
/// Q53 (`recordCodevalancheDesktopClaudeCliRunRefusal`): the CLI itself
/// refused the subscription credential a run started with. The refusal goes
/// where every surface reads the sign-in state from, so AI Providers stops
/// saying "Connected" for a dead session, and the next probe answers
/// "the sign-in expired" (`refusedByRun`). Bound to the credential the run
/// started with: if it changed under the run, nothing is written. A still
/// valid verified record keeps its plan. Total: never panics.
pub fn record_run_refusal(ctx: &Context, home: &Path, expected_fingerprint: Option<&str>) -> bool {
    let _writer = record_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    if !ctx.secret_authority_current() {
        return false;
    }
    let Some(expected) = expected_fingerprint else {
        return false;
    };
    let Some(current) = credential_fingerprint(ctx, home) else {
        return false;
    };
    if current != expected {
        return false;
    }
    let status = detect(ctx, home);
    // `readCurrentClaudeCliVerificationPlanRef`: a verified, current record's plan.
    let plan = (status.state == "verified" && status.fingerprint.as_deref() == Some(expected))
        .then(|| status.plan.clone())
        .flatten();
    let value = json!({"version":3,"authorityEpoch":null,"credentialPath":home.join(".credentials.json"),"credentialFingerprint":current,"state":"invalid","checkedAt":iso(ctx.now_ms),"planRef":plan,"refusedByRun":true});
    let path = marker_path(ctx, home);
    let written = storage::write_json_atomic(&path, &value).is_ok();
    let mut records = volatile_records().lock().unwrap_or_else(|e| e.into_inner());
    if written {
        records.remove(&path);
    } else {
        records.insert(path, value);
        while records.len() > 128 {
            let first = records.keys().next().cloned().unwrap();
            records.remove(&first);
        }
    }
    true
}
const PROBE_REUSE: std::time::Duration = std::time::Duration::from_secs(5);
// Active runs verify credential file fingerprint, executable identity,
// account marker, and secret authority epoch on every call, so reusing the
// CLI `auth status` verdict for 60s eliminates ~200ms per warm turn while
// still catching any logout, switch, or credential modification in 0ms.
const RUN_PROBE_REUSE: std::time::Duration = std::time::Duration::from_secs(60);

#[derive(Default)]
struct ProbeFlight {
    proof: Option<(std::time::Instant, i64, Status, String)>,
    last_verified_account: Option<(String, String)>,
}
fn probe_flights() -> &'static Mutex<BTreeMap<String, Arc<Mutex<ProbeFlight>>>> {
    static FLIGHTS: OnceLock<Mutex<BTreeMap<String, Arc<Mutex<ProbeFlight>>>>> = OnceLock::new();
    FLIGHTS.get_or_init(Default::default)
}
pub fn probe(ctx: &Context, home: &Path) -> (Status, String) {
    probe_with_window(ctx, home, Some(PROBE_REUSE), None, &cli_status)
}
/// Windows runs share a short proof of the same account and credential.
/// Other platforms still ask the CLI for every run, including macOS where
/// the keychain sentinel cannot identify an account change.
pub fn probe_for_run(ctx: &Context, home: &Path) -> (Status, String) {
    probe_for_run_using(ctx, home, &cli_status)
}
fn probe_for_run_using(ctx: &Context, home: &Path, run_status: &AuthStatus<'_>) -> (Status, String) {
    probe_with_window(ctx, home, cfg!(windows).then_some(RUN_PROBE_REUSE), None, run_status)
}
/// [`probe_for_run`] asking the CLI from `cwd` (the server's own, for native setup).
pub fn probe_for_run_in(ctx: &Context, home: &Path, cwd: &Path) -> (Status, String) {
    probe_with_window(ctx, home, None, Some(cwd), &cli_status)
}
type AuthStatus<'a> = dyn Fn(&Context, &Path, &Path, Option<&Path>) -> Result<(bool, String), String> + 'a;

#[cfg_attr(not(test), allow(dead_code))]
fn probe_with(ctx: &Context, home: &Path, reuse: bool, cwd: Option<&Path>, run_status: &AuthStatus<'_>) -> (Status, String) {
    probe_with_window(ctx, home, reuse.then_some(PROBE_REUSE), cwd, run_status)
}

fn probe_with_window(ctx: &Context, home: &Path, reuse: Option<std::time::Duration>, cwd: Option<&Path>, run_status: &AuthStatus<'_>) -> (Status, String) {
    if !ctx.secret_authority_current() {
        return stale_probe(detect(ctx, home));
    }
    let executable = process::owned_executable(ctx, Provider::Claude).map(|owned| owned.identity());
    let key = serde_json::to_string(&(
        ctx.user_data.as_path(),
        home,
        cwd,
        &executable,
        ctx.env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH"),
        ctx.env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH"),
        marker_path(ctx, home),
    ))
    .expect("native proof key");
    let slot = {
        let mut flights = probe_flights().lock().unwrap_or_else(|e| e.into_inner());
        let slot = flights.entry(key).or_default().clone();
        while flights.len() > 32 {
            let Some(first) = flights.iter().find(|(_, flight)| Arc::strong_count(flight) == 1).map(|(key, _)| key.clone()) else { break };
            flights.remove(&first);
        }
        slot
    };
    let mut flight = slot.lock().unwrap_or_else(|e| e.into_inner());
    // Another waiter may have renewed the credential or invalidated the proof.
    let mut status = detect(ctx, home);
    if !ctx.secret_authority_current() {
        return stale_probe(status);
    }
    if let Some(reuse_window) = reuse.filter(|_| status.installed && status.present) {
        if let Some((at, at_ctx_ms, proof, message)) = &flight.proof {
            let ctx_fresh = ctx.now_ms >= *at_ctx_ms
                && ctx.now_ms.saturating_sub(*at_ctx_ms) < reuse_window.as_millis() as i64;
            if at.elapsed() < reuse_window
                && ctx_fresh
                && status.fingerprint == proof.fingerprint
                && status.executable == proof.executable
                && proof.marker.is_some()
                && selected_marker(&marker_path(ctx, home)) == proof.marker
                && executable == process::owned_executable(ctx, Provider::Claude).map(|owned| owned.identity())
            {
                return (proof.clone(), message.clone());
            }
        }
    }

    let observed = status.fingerprint.clone();
    let mut result = probe_live(ctx, home, status, cwd, run_status);
    if ctx.secret_authority_current() && credential_fingerprint(ctx, home) != observed {
        status = detect(ctx, home);
        result = probe_live(ctx, home, status, cwd, run_status);
    }
    let current = detect(ctx, home);
    if !ctx.secret_authority_current() {
        flight.proof = None;
        return stale_probe(current);
    }
    let credential_changed = current.fingerprint != result.0.fingerprint;
    // Logout can replace the verified marker after this probe starts, while the
    // credential file still exists. Its timestamp may be newer than ctx.now_ms.
    let verification_invalidated = result.0.signed_in() && !current.signed_in();
    if credential_changed || current.state == "invalid" || verification_invalidated {
        flight.proof = None;
        flight.last_verified_account = None;
        if credential_changed {
            return (unverified_probe(current), "Claude credentials changed during verification. Refresh status again.".into());
        }
        if verification_invalidated {
            return (current, "Claude authentication state changed during verification. Refresh status again.".into());
        }
        return (current, result.1);
    }

    flight.proof = None;
    if result.0.signed_in() {
        if let (Some(fingerprint), Some(account)) = (&result.0.fingerprint, &result.0.account) {
            flight.last_verified_account = Some((fingerprint.clone(), account.clone()));
            result.0.marker = current.marker;
            flight.proof = Some((std::time::Instant::now(), ctx.now_ms, result.0.clone(), result.1.clone()));
        } else if let Some((fingerprint, account)) = &flight.last_verified_account {
            if result.0.fingerprint.as_ref() == Some(fingerprint) {
                result.0.account = Some(account.clone());
            }
        }
    } else {
        flight.last_verified_account = None;
    }
    result
}

fn unverified_probe(mut status: Status) -> Status {
    status.state = if status.present { "unverified" } else { "missing" };
    status.account = None;
    status.plan = None;
    status
}

fn stale_probe(status: Status) -> (Status, String) {
    (unverified_probe(status), super::STALE.into())
}
fn cli_status(ctx: &Context, executable: &Path, home: &Path, cwd: Option<&Path>) -> Result<(bool, String), String> {
    process::run_in(ctx, executable, Provider::Claude, Some(home), cwd, &["auth", "status", "--json"], 10_000)
}

fn probe_live(ctx: &Context, home: &Path, mut status: Status, cwd: Option<&Path>, run_status: &AuthStatus<'_>) -> (Status, String) {
    if !status.installed {
        return (status, "Claude Code CLI is not installed.".into());
    }
    if !status.present {
        return (
            status,
            "Claude Code has no saved subscription session. Sign in first.".into(),
        );
    }
    let output = run_status(ctx, status.executable.as_ref().unwrap(), home, cwd);
    if !ctx.secret_authority_current() {
        status.state = "unverified";
        return (status, super::STALE.into());
    }
    if credential_fingerprint(ctx, home) != status.fingerprint {
        let mut current = detect(ctx, home);
        current.state = if current.present {
            "unverified"
        } else {
            "missing"
        };
        current.plan = None;
        return (
            current,
            "Claude credentials changed during verification. Refresh status again.".into(),
        );
    }
    let Ok((success, text)) = output else {
        return (
            status,
            "Claude authentication status did not answer. Codevalanche will check again shortly."
                .into(),
        );
    };
    let parsed: Value = crate::json_compat::from_str(&text).unwrap_or(Value::Null);
    if success
        && parsed["loggedIn"] == true
        && parsed["authMethod"] == "claude.ai"
        && parsed["apiProvider"] == "firstParty"
    {
        if status
            .marker
            .as_ref()
            .is_some_and(|v| v["state"] == "invalid" && v["refusedByRun"] == true)
        {
            return(status,"Claude refused the saved session during a run: the sign-in expired. Sign in to Claude Code again.".into());
        }
        let plan = profiles::text(&parsed["subscriptionType"]).filter(|p| p.chars().count() <= 128);
        if record(ctx, &status, "verified", plan.as_deref()) {
            status.state = "verified";
            status.recorded = true;
            status.plan = plan;
            status.account = profiles::text(&parsed["email"]).map(|s| s.to_lowercase());
            return (
                status,
                "Claude subscription verified by the local Claude Code authentication status."
                    .into(),
            );
        }
        status.state = "unverified";
        status.plan = None;
        return (
            status,
            "Claude credentials changed during verification. Refresh status again.".into(),
        );
    }
    if parsed["loggedIn"] == false {
        record(ctx, &status, "invalid", status.plan.as_deref());
        status.state = "invalid";
        status.recorded = true;
        return(status,"Claude Code reports that the saved session is signed out. Reconnect Claude Code, then refresh status.".into());
    }
    if success && parsed["loggedIn"] == true {
        record(ctx, &status, "unverified", status.plan.as_deref());
        status.state = "unverified";
        status.recorded = true;
        return(status,"Claude authentication status could not be verified locally. Reconnect Claude Code, then retry.".into());
    }
    (
        status,
        "Claude authentication status did not answer. Codevalanche will check again shortly."
            .into(),
    )
}
pub fn body(ctx: &Context, status: &Status, version: bool) -> Value {
    let signed = status.signed_in();
    let version = if version && signed {
        status
            .executable
            .as_ref()
            .and_then(|p| {
                process::run(
                    ctx,
                    p,
                    Provider::Claude,
                    Some(&status.home),
                    &["--version"],
                    10_000,
                )
                .ok()
            })
            .filter(|o| o.0)
            .and_then(|o| codevalanche_cli_discovery::parse_cli_version("claude-code", &o.1))
    } else {
        None
    };
    let account = signed.then(|| status.account.clone()).flatten();
    json!({"ok":true,"installed":status.installed,"signedIn":signed,"credentialPresent":status.present,"verificationState":status.state,"executable":status.executable,"version":version,"accountRef":account,"connectionId":account.as_ref().map(|a|profiles::connection_id("anthropic-cli",a)),"plan":if signed{status.plan.clone()}else{None},"verificationPending":status.installed&&status.present&&status.state=="unverified"&&!status.recorded})
}

#[cfg(test)]
#[path = "claude_probe_tests.rs"]
mod probe_tests;
