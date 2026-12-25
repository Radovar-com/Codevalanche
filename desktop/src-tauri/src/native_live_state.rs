//! FN-8: the live state Node used to publish, published by the shell when the
//! installed payload carries no Node.
//!
//! The 131 built-in table answers health, feature-flags, release-history,
//! Profile, AI usage and models from the proxy's live-state register
//! (`proxy/http_ingress/live_state.rs`), which only a Node generation filled.
//! The built-in table keeps those GETs (an extension row is never consulted
//! for them, `native.rs`), so in a payload without Node the shell itself is the
//! publisher: it opens its own generation on that register (pid = the shell's)
//! and settles each key from the same source Node reads, computed in Rust.
//! A key the shell cannot compute the way Node does stays unpublished, and
//! only the routes that read it relay (and are refused, there being no Node).
//!
//! * `phoneCompanionRemoteDisabled`: the remote kill switch, read as FN-7's
//!   owners read it (the profile's live update authority, else
//!   its persisted statement, as `native_route_rust_domains` reads it for the
//!   diagnostic pack).
//! * `journalPreparation`: Node's `journalSource`. While the shell's agent
//!   runtime holds the run journal (`CODEVALANCHE_NATIVE_AGENT_RUNTIME_OWNER`,
//!   `isCodevalancheAgentRuntimeNativeOwned`) Node never starts a preparation
//!   and publishes `not_started`; so does the shell. While Node would own the
//!   journal its state exists only in Node: unpublished, health relays.
//! * `icuProfile`: `readCodevalancheDesktopIcuProfile` for the bundled Node
//!   the shell's ICU subset was pinned against (24.18.1). The default
//!   collator is published only when the default locale, read where ICU reads
//!   it, is one of the subset's locales; otherwise `null`, and only a
//!   collation of two or more values relays.
//!
//! Residual: Node fences a kill-switch flip before applying it; the shell sees
//! the flip on its next tick ([`TICK`]), so feature-flags can answer the
//! previous `remotelyDisabled` for at most that long.
use crate::proxy::http_ingress::{
    icu_subset,
    live_state::{self, LiveKey, LiveStateRegister, KEY_COUNT, LEASE},
    storage_paths,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

/// Turns the shell's publisher on (`native_defaults`). It only ever runs in a
/// payload without Node, where no Node generation can exist.
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_NATIVE_LIVE_STATE";
/// How often the sources are re-read and the held keys leased.
pub const TICK: Duration = Duration::from_millis(2_500);
/// `process.versions.tz` of the pinned runtime (tests/fixtures/fn8/live-state-vectors.json).
pub const TZ_DATA_VERSION: &str = "2026b";
/// `codevalancheDesktopReleaseHistoryDatePresentation` for the shipped default
/// presentation, which is the only one the sidecar ever holds (the
/// localization runtime that publishes another one is client code).
const DEFAULT_MONTHS: [&str; 12] = [
    "January {day}, {year}",
    "February {day}, {year}",
    "March {day}, {year}",
    "April {day}, {year}",
    "May {day}, {year}",
    "June {day}, {year}",
    "July {day}, {year}",
    "August {day}, {year}",
    "September {day}, {year}",
    "October {day}, {year}",
    "November {day}, {year}",
    "December {day}, {year}",
];
/// The zone names ICU reports as `UTC`.
const UTC_ALIASES: [&str; 8] = [
    "Etc/UTC",
    "Etc/UCT",
    "Etc/Universal",
    "Etc/Zulu",
    "UCT",
    "Universal",
    "Zulu",
    "UTC",
];

/// The values Node computes from its environment, computed from the
/// environment the sidecar would have been started with.
#[derive(Clone)]
pub struct Sources {
    env: BTreeMap<String, String>,
    /// Next's working directory (`process.cwd()`).
    cwd: PathBuf,
    /// The system time zone as the runtime would read it; `None` relays
    /// release-history only.
    system_zone: Option<String>,
}

impl Sources {
    pub fn new(env: BTreeMap<String, String>, cwd: PathBuf) -> Self {
        let system_zone = system_time_zone(&env);
        Self {
            env,
            cwd,
            system_zone,
        }
    }

    #[cfg(test)]
    pub fn with_zone(mut self, zone: Option<&str>) -> Self {
        self.system_zone = zone.map(str::to_owned);
        self
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.env.get(key).map(String::as_str)
    }

    pub fn read(&self, key: LiveKey) -> Option<Value> {
        match key {
            LiveKey::JournalPreparation => self.journal_preparation(),
            LiveKey::PhoneCompanionRemoteDisabled => self.phone_companion_remote_disabled(),
            LiveKey::IcuProfile => self.icu_profile(),
            // Only Node holds an online account's session; without Node there
            // is none, and a cookie that names one relays (and is refused).
            LiveKey::SupabaseSessions => None,
        }
    }

    /// `isCodevalancheFeatureRemotelyDisabled("phoneCompanion")`, from the
    /// profile's kill-switch authority; without a profile nothing is read.
    pub fn phone_companion_remote_disabled(&self) -> Option<Value> {
        let profile = self.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(js_trim).filter(|dir| !dir.is_empty())?;
        let profile = Path::new(profile);
        profile.is_absolute().then(|| {
            Value::Bool(feature_disabled(profile, crate::feature_flags::PHONE_COMPANION))
        })
    }

    /// `journalSource`: nothing for `not_configured`; `not_started` while the
    /// shell's runtime owns the journal; nothing while Node would own it.
    pub fn journal_preparation(&self) -> Option<Value> {
        let configured = self.get("CODEVALANCHE_AGENT_EVENT_LOG_ROOT").is_some_and(|root| !js_trim(root).is_empty());
        if !configured || self.get("CODEVALANCHE_SERVICE_MODE") == Some("accounts") {
            return None;
        }
        self.agent_runtime_native_owned().then(|| json!("not_started"))
    }

    const LEGACY_API_BACKEND: &str = "CODEVALANCHE_DESKTOP_API_BACKEND";

    /// `isCodevalancheAgentRuntimeNativeOwned`.
    pub fn agent_runtime_native_owned(&self) -> bool {
        self.get("CODEVALANCHE_NATIVE_AGENT_RUNTIME_OWNER") == Some("rust")
            && self.get("CODEVALANCHE_DESKTOP_RUST_AGENT_RUNTIME") == Some("1")
            && self.get("CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES") == Some("1")
            && self.get(Self::LEGACY_API_BACKEND) != Some("node")
    }

    /// `readCodevalancheDesktopIcuProfile`.
    pub fn icu_profile(&self) -> Option<Value> {
        if self.get(Self::LEGACY_API_BACKEND) == Some("node") {
            return None;
        }
        let kernel_host_path = self.kernel_host_path()?;
        let ledger_root_path = self.ledger_root_path()?;
        let cwd = self.cwd.to_str()?;
        let mut release_history = serde_json::Map::new();
        release_history.insert("cwd".into(), cwd.into());
        // `CODEVALANCHE_DESKTOP_CURRENT_VERSION || npm_package_version || package.json`;
        // the shell always sets the first, so the package fallback is not guessed.
        let version = [self.get("CODEVALANCHE_DESKTOP_CURRENT_VERSION"), self.get("npm_package_version")]
            .into_iter()
            .flatten()
            .find(|value| !value.is_empty());
        let mut profile = json!({
            "protocolVersion": 1,
            "runtime": {
                "node": icu_subset::ICU_NODE,
                "icu": icu_subset::ICU_VERSION,
                "unicode": icu_subset::UNICODE_VERSION,
                "cldr": icu_subset::CLDR_VERSION,
                "tz": TZ_DATA_VERSION,
            },
            "collator": self.collator(),
            "kernelHostPath": kernel_host_path,
        });
        if let (Some(version), Some(zone)) = (version, self.system_zone.as_deref()) {
            release_history.insert("currentVersion".into(), version.into());
            release_history.insert("currentVersionUnits".into(), version.encode_utf16().collect::<Vec<_>>().into());
            if let Some(dir) = self.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|dir| !dir.is_empty()) {
                release_history.insert("userDataDir".into(), dir.into());
            }
            release_history.insert(
                "datePresentation".into(),
                json!({"months": DEFAULT_MONTHS, "digits": ["0","1","2","3","4","5","6","7","8","9"], "timeZone": zone}),
            );
        }
        // Without them the release-history route reads an incomplete input
        // and relays; the other three routes do not read it.
        profile["releaseHistory"] = Value::Object(release_history);
        // After releaseHistory, in Node's key order: the published bytes match.
        profile["usage"] = json!({"ledgerRootPath": ledger_root_path});
        Some(profile)
    }

    /// `resolveCodevalancheKernelHostPath`: the override, the packaged
    /// resources, the checkout, the first that exists. Only the override is
    /// ever answered natively (`KernelConfig` compares the two).
    fn kernel_host_path(&self) -> Option<String> {
        let binary = codevalanche_platform::executable!("codevalanche-native-host");
        let mut candidates = Vec::new();
        if let Some(path) = self.get("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH").map(js_trim).filter(|path| !path.is_empty()) {
            candidates.push(PathBuf::from(path));
        }
        if let Some(resources) = self
            .get("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
            .map(js_trim)
            .filter(|path| storage_paths::is_js_absolute(path))
        {
            candidates.push(storage_paths::resolve(Path::new(""), resources).ok()?.join("runtime").join("kernel-host").join(binary));
        }
        candidates.push(self.cwd.join("desktop").join("native").join("rust").join("target").join("release").join(binary));
        candidates
            .into_iter()
            .find(|candidate| candidate.exists())
            .and_then(|candidate| candidate.to_str().map(str::to_owned))
    }

    /// `resolveAiUsageLedgerRootPath`.
    fn ledger_root_path(&self) -> Option<String> {
        let path = if let Some(configured) = self.get("AI_USAGE_LEDGER_ROOT").map(js_trim).filter(|value| !value.is_empty()) {
            storage_paths::resolve(&self.cwd, configured).ok()?
        } else if let Some(profile) = self
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(js_trim)
            .filter(|dir| storage_paths::is_js_absolute(dir))
        {
            storage_paths::resolve(Path::new(""), profile).ok()?.join("ai-usage-ledger")
        } else {
            storage_paths::resolve(Path::new(""), self.cwd.to_str()?).ok()?.join(".creator").join("ai-usage-ledger")
        };
        path.to_str().map(str::to_owned)
    }

    /// `new Intl.Collator().resolvedOptions()` when the default locale is one
    /// of the subset's, where its options are the defaults; `null` otherwise.
    fn collator(&self) -> Value {
        match default_collation_locale(&self.env) {
            Some(locale) if icu_subset::COLLATION_LOCALES.contains(&locale.as_str()) => json!({
                "locale": locale, "usage": "sort", "sensitivity": "variant", "ignorePunctuation": false,
                "collation": "default", "numeric": false, "caseFirst": "false",
            }),
            _ => Value::Null,
        }
    }
}

/// The usage ledger the Usage page reads for this environment. Without a
/// profile or a configured folder there is none to write to.
pub fn usage_ledger_root(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let sources = Sources::new(env.clone(), std::env::current_dir().ok()?);
    let known = ["AI_USAGE_LEDGER_ROOT", "CODEVALANCHE_DESKTOP_USER_DATA_DIR"].iter().any(|key| sources.get(key).is_some_and(|value| !js_trim(value).is_empty()));
    known.then(|| sources.ledger_root_path()).flatten().map(PathBuf::from)
}

/// The remote kill switch as FN-7's owners read it: the profile's live
/// update authority, else the statement it persisted (the same reading as
/// `native_route_rust_domains`).
fn feature_disabled(profile: &Path, feature: &str) -> bool {
    let profile = dunce::canonicalize(profile).unwrap_or_else(|_| profile.to_path_buf());
    match crate::fn7_host::live_update_service(&profile) {
        Some(live) => live.is_feature_disabled(feature),
        None => codevalanche_desktop_domain_api::updates::persisted_feature_disabled(&profile.join("updates"), feature),
    }
}

/// ICU's default locale. On Windows, the user's locale
/// (`GetUserDefaultLocaleName`, which ICU reads; a sort-order suffix is left
/// to ICU). On a POSIX host `LC_ALL`, `LC_MESSAGES`, `LANG` of the sidecar's
/// environment, the first set; the C locale and no setting are `en-US`, and a
/// modifier is left to ICU.
#[cfg(windows)]
pub fn default_collation_locale(_env: &BTreeMap<String, String>) -> Option<String> {
    windows_user_locale().filter(|name| !name.contains('_'))
}

/// See the Windows variant.
#[cfg(not(windows))]
pub fn default_collation_locale(env: &BTreeMap<String, String>) -> Option<String> {
    posix_locale(env)
}

/// `GetUserDefaultLocaleName`: a BCP 47 name such as `en-US`.
#[cfg(windows)]
fn windows_user_locale() -> Option<String> {
    use windows::Win32::Globalization::GetUserDefaultLocaleName;
    // LOCALE_NAME_MAX_LENGTH, terminating NUL included.
    let mut buffer = [0u16; 85];
    // SAFETY: the call writes at most `buffer.len()` units into `buffer`.
    let written = unsafe { GetUserDefaultLocaleName(&mut buffer) };
    let length = usize::try_from(written).ok()?.checked_sub(1)?;
    String::from_utf16(buffer.get(..length)?).ok()
}

#[cfg(not(windows))]
fn posix_locale(env: &BTreeMap<String, String>) -> Option<String> {
    let raw = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(|key| env.get(key))
        .find(|value| !value.is_empty())
        .map(String::as_str)
        .unwrap_or("C");
    if raw.contains('@') {
        return None;
    }
    let tag = raw.split('.').next().unwrap_or("");
    if matches!(tag, "C" | "POSIX" | "") {
        return Some("en-US".into());
    }
    Some(tag.replace('_', "-"))
}

/// The system zone as `Intl.DateTimeFormat().resolvedOptions().timeZone`
/// spells it, from the operating system; a `TZ` the runtime would read first
/// is left to it.
fn system_time_zone(env: &BTreeMap<String, String>) -> Option<String> {
    if env.get("TZ").is_some_and(|zone| !zone.is_empty()) {
        return None;
    }
    let zone = iana_time_zone::get_timezone().ok()?;
    Some(if UTC_ALIASES.contains(&zone.as_str()) { "UTC".into() } else { zone })
}

/// `String.prototype.trim` for the ASCII and Unicode spaces the sidecar can carry.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}

/// The shell's own generation on the proxy's register.
pub struct Publisher {
    register: Weak<LiveStateRegister>,
    generation: String,
    started: Instant,
    pid: u32,
    seqs: [u64; KEY_COUNT],
    held: [Option<Value>; KEY_COUNT],
}

impl Publisher {
    /// Opens a generation on `register`. Only for a payload without Node: a
    /// Node generation installed later replaces it, and this publisher stops.
    pub fn open(register: &Arc<LiveStateRegister>, now: Instant) -> Self {
        let generation = format!("shell-{}", uuid::Uuid::new_v4());
        register.begin_generation_at(&generation, now);
        Self {
            register: Arc::downgrade(register),
            generation,
            started: now,
            pid: std::process::id().max(1),
            seqs: [0; KEY_COUNT],
            held: Default::default(),
        }
    }

    /// Re-reads every source: a changed value is fenced and settled, a gone
    /// one fenced (unreadable), an unchanged one leased. `false` once the
    /// register is gone or another generation holds it.
    pub fn tick(&mut self, sources: &Sources, now: Instant) -> bool {
        let Some(register) = self.register.upgrade() else {
            return false;
        };
        let sent_at = now.saturating_duration_since(self.started).as_millis() as u64;
        let mut lease = serde_json::Map::new();
        for (index, key) in LiveKey::ALL.into_iter().enumerate() {
            let value = sources.read(key);
            if value.is_some() && value == self.held[index] {
                lease.insert(key.name().into(), self.seqs[index].into());
                continue;
            }
            if value.is_none() && self.held[index].is_none() {
                continue;
            }
            if !self.publish(&register, key, index, value, sent_at, now) {
                return false;
            }
        }
        if lease.is_empty() {
            return true;
        }

        // A 200 only acknowledges the message. An expired lease cannot be
        // extended. Fence and settle the freshly sampled value at a new seq
        // on this same tick. No retry loop, and never take over a successor.
        let message = json!({"kind":"liveStateLease","protocolVersion":1,"generation":self.generation,"pid":self.pid,"seqs":lease,"sentAtMs":sent_at});
        let (status, reply) = register.apply(&message, now);
        if status != 200 {
            return status != 403;
        }
        let extended = reply["extended"].as_array();
        for (index, key) in LiveKey::ALL.into_iter().enumerate() {
            if message["seqs"].get(key.name()).is_none()
                || extended.is_some_and(|keys| keys.iter().any(|name| name == key.name())) {
                continue;
            }
            // Equality with the source was checked above, before the lease.
            let sampled = self.held[index].take();
            if !self.publish(&register, key, index, sampled, sent_at, now) {
                return false;
            }
        }
        true
    }

    fn publish(&mut self, register: &LiveStateRegister, key: LiveKey, index: usize,
        value: Option<Value>, sent_at: u64, now: Instant) -> bool {
        self.seqs[index] += 1;
        self.held[index] = None;
        let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":self.generation,"pid":self.pid,"key":key.name(),"seq":self.seqs[index]});
        let (status, _) = register.apply(&fence, now);
        if status != 200 {
            return status != 403;
        }
        if let Some(value) = value {
            let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":self.generation,"pid":self.pid,"key":key.name(),"seq":self.seqs[index],"value":value,"sentAtMs":sent_at});
            let (status, _) = register.apply(&settle, now);
            if status != 200 {
                return status != 403;
            }
            self.held[index] = Some(value);
        }
        true
    }
}

/// Starts the publisher for the proxy at `origin` when the flag is on, the
/// payload carries no Node, and the proxy reads native routes from its
/// register. The first values are settled before this returns.
pub fn start_at_boot(origin: &str, sidecar_env: &BTreeMap<String, String>, working_directory: &Path, node_backend: bool) -> bool {
    if node_backend || std::env::var(FLAG).ok().as_deref() != Some("1") {
        return false;
    }
    let register = live_state::register_for(origin);
    if !register.read_by_proxy() {
        return false;
    }
    let sources = Sources::new(sidecar_env.clone(), working_directory.to_path_buf());
    let mut publisher = Publisher::open(&register, Instant::now());
    publisher.tick(&sources, Instant::now());
    drop(register);
    let spawned = std::thread::Builder::new()
        .name("native-live-state".into())
        .spawn(move || {
            // Four refresh periods fit in one lease, including exact equality.
            debug_assert!(TICK * 4 <= LEASE);
            loop {
                std::thread::sleep(TICK);
                if !publisher.tick(&sources, Instant::now()) {
                    break;
                }
            }
        });
    spawned.is_ok()
}

#[cfg(test)]
#[path = "native_live_state_tests.rs"]
mod tests;
