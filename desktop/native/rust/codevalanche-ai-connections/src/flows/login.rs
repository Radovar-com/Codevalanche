//! `lib/desktop/codevalancheDesktopConnectionLoginFlows.ts`: the account-profile
//! login flow. A flow is one request of one session against one `acct_*` profile
//! of Codex or Claude Code; it owns the official login child for as long as it is
//! a writer, and the profile's readback decides whether it completed.
use super::{
    common::{digest, lock, Gate},
    store::{Clock, Flow, Store},
};
use crate::{
    accounts::owned_login::OwnedLoginControl,
    configured::{
        ojson::{write_string_wtf, J},
        schema::{exact, instance_id, revision, zod_uuid},
    },
};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

pub const HARNESSES: [&str; 2] = ["codex", "claude-code"];
const STATES: [&str; 5] = ["waiting", "completed", "cancelled", "failed", "pending"];
const PHASES: [&str; 5] = ["reserved", "running", "stopping", "closed", "settled"];
const ERRORS: [&str; 12] = [
    "connection_login_request_invalid",
    "connection_login_not_found",
    "connection_login_request_conflict",
    "connection_login_profile_unavailable",
    "connection_login_profile_changed",
    "connection_login_owner_lost",
    "connection_login_launch_failed",
    "connection_login_readback_failed",
    "connection_login_stop_unconfirmed",
    "connection_login_already_completed",
    "connection_login_store_unavailable",
    "connection_login_busy",
];
const MAX_ENTRIES: usize = 256;
const LIFETIME: Duration = Duration::from_secs(10 * 60);
const MONITOR: Duration = Duration::from_secs(1);

fn pick(list: &'static [&'static str], value: &J) -> Option<&'static str> {
    let text = value.as_str()?;
    list.iter().copied().find(|item| *item == text)
}
fn sha_hex(value: &J) -> Option<String> {
    value.as_str().filter(|v| super::store::is_hash(v)).map(str::to_owned)
}
/// `/^acct_[a-f0-9]{8}$/u`.
pub fn profile_id(value: &str) -> bool {
    value.strip_prefix("acct_").is_some_and(|rest| rest.len() == 8 && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}
/// The v4-only lowercase uuid of the login contract.
fn login_uuid(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && value.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => c == b'4',
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(c, b'0'..=b'9' | b'a'..=b'f'),
        })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub owner_hash: String,
    pub request_id: String,
    pub request_fingerprint: String,
    pub flow_id: String,
    pub profile_id: String,
    pub connection_id: Option<String>,
    pub harness: &'static str,
    pub state: &'static str,
    pub phase: &'static str,
    pub error: Option<&'static str>,
    pub created_at: u64,
    pub updated_at: u64,
    /// A record read back from the store is written in the order zod outputs it.
    pub stored: bool,
}
impl Flow for Record {
    const ROOT: &'static str = "connection-login-flows";
    fn owner_hash(&self) -> &str {
        &self.owner_hash
    }
    fn request_id(&self) -> &str {
        &self.request_id
    }
    fn flow_id(&self) -> &str {
        &self.flow_id
    }
    fn settled(&self) -> bool {
        self.phase == "settled"
    }
    fn updated_at(&self) -> u64 {
        self.updated_at
    }
    fn lease_name(&self) -> String {
        format!("{}-{}.lease", self.harness, self.profile_id)
    }
    fn fence_key(&self) -> String {
        format!("profile:{}:{}", self.harness, self.profile_id)
    }
    fn parse(value: &J) -> Option<Self> {
        let entries = exact(
            value,
            &["schemaVersion", "ownerHash", "requestFingerprint", "requestId", "flowId", "profileId", "configuredConnectionId", "harnessId", "state", "phase", "error", "createdAt", "updatedAt"],
            &[],
        )?;
        let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
        if !matches!(field("schemaVersion")?, J::Num(n) if *n == 1.0) {
            return None;
        }
        let uuid = |key: &str| field(key)?.as_str().filter(|v| zod_uuid(v)).map(str::to_owned);
        let record = Record {
            owner_hash: sha_hex(field("ownerHash")?)?,
            request_fingerprint: sha_hex(field("requestFingerprint")?)?,
            request_id: uuid("requestId")?,
            flow_id: uuid("flowId")?,
            profile_id: field("profileId")?.as_str().filter(|v| profile_id(v)).map(str::to_owned)?,
            connection_id: match field("configuredConnectionId")? {
                J::Null => None,
                other => Some(instance_id(other)?),
            },
            harness: pick(&HARNESSES, field("harnessId")?)?,
            state: pick(&STATES, field("state")?)?,
            phase: pick(&PHASES, field("phase")?)?,
            error: match field("error")? {
                J::Null => None,
                other => Some(pick(&ERRORS, other)?),
            },
            created_at: revision(field("createdAt")?)?,
            updated_at: revision(field("updatedAt")?)?,
            stored: true,
        };
        (record.phase != "settled" || matches!(record.state, "completed" | "cancelled" | "failed")).then_some(record)
    }
    fn render(&self) -> String {
        let mut out = String::from("{\"schemaVersion\":1");
        let mut text = |key: &str, value: &str| {
            out.push_str(",\"");
            out.push_str(key);
            out.push_str("\":");
            write_string_wtf(&mut out, value);
        };
        text("ownerHash", &self.owner_hash);
        if self.stored {
            text("requestFingerprint", &self.request_fingerprint);
            text("requestId", &self.request_id);
        } else {
            text("requestId", &self.request_id);
            text("requestFingerprint", &self.request_fingerprint);
        }
        text("flowId", &self.flow_id);
        text("profileId", &self.profile_id);
        let connection = self.connection_id.as_deref().map_or("null".to_owned(), |v| {
            let mut s = String::new();
            write_string_wtf(&mut s, v);
            s
        });
        out.push_str(&format!(",\"configuredConnectionId\":{connection}"));
        let mut text = |key: &str, value: &str| {
            out.push_str(",\"");
            out.push_str(key);
            out.push_str("\":\"");
            out.push_str(value);
            out.push('"');
        };
        text("harnessId", self.harness);
        text("state", self.state);
        text("phase", self.phase);
        out.push_str(&format!(",\"error\":{}", self.error.map_or("null".to_owned(), |v| format!("\"{v}\""))));
        out.push_str(&format!(",\"createdAt\":{},\"updatedAt\":{}}}", self.created_at, self.updated_at));
        out
    }
    fn same_flow(previous: &Self, next: &Self) -> bool {
        previous.flow_id == next.flow_id
            && previous.profile_id == next.profile_id
            && previous.harness == next.harness
            && previous.request_fingerprint == next.request_fingerprint
            && (previous.connection_id.is_none() || previous.connection_id == next.connection_id)
    }
}

/// `CodevalancheConnectionLoginBinding`.
#[derive(Clone, Debug, PartialEq)]
pub struct Binding {
    pub connection_id: String,
    pub profile_id: String,
    pub harness: &'static str,
}
/// The service's dependencies: the profile adapter of the production service.
pub trait Deps: Send + Sync + 'static {
    /// `Err` is a throw: the whole request answers `store_unavailable`.
    fn create_profile(&self, harness: &'static str, profile_id: &str, owner_hash: &str, request_id: &str, alias: Option<&str>) -> Result<Option<Binding>, ()>;
    fn resolve_profile(&self, harness: &'static str, connection_id: &str) -> Option<Binding>;
    fn recover_profile(&self, harness: &'static str, profile_id: &str, owner_hash: &str, request_id: &str) -> Option<Binding>;
    fn is_current(&self, binding: &Binding) -> bool;
    fn launch(&self, binding: &Binding, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool;
    fn probe(&self, binding: &Binding, abort: &Arc<AtomicBool>) -> bool;
    fn stop_wait_ms(&self) -> u64 {
        100
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FlowView {
    pub harness: &'static str,
    pub profile_id: String,
    pub connection_id: String,
    pub flow_id: String,
    pub state: &'static str,
    pub can_cancel: bool,
    pub error: Option<&'static str>,
}
/// `CodevalancheConnectionLoginResult`.
#[derive(Clone, Debug, PartialEq)]
pub struct Outcome {
    pub ok: bool,
    pub flow: Option<FlowView>,
    pub error: Option<&'static str>,
}
fn fail(error: &'static str) -> Outcome {
    Outcome { ok: false, flow: None, error: Some(error) }
}
impl Outcome {
    pub fn status(&self) -> u16 {
        if self.ok {
            return if matches!(self.flow.as_ref().map(|f| f.state), Some("waiting" | "pending")) { 202 } else { 200 };
        }
        match self.error {
            Some("connection_login_request_invalid") => 400,
            Some("connection_login_not_found") => 404,
            _ => 409,
        }
    }
    pub fn render(&self) -> String {
        let quoted = |value: &str| format!("\"{value}\"");
        let optional = |value: Option<&str>| value.map_or("null".to_owned(), quoted);
        let flow = match &self.flow {
            None => "null".to_owned(),
            Some(f) => format!(
                "{{\"harnessId\":{},\"profileId\":{},\"configuredConnectionId\":{},\"flowId\":{},\"state\":{},\"canCancel\":{},\"error\":{}}}",
                quoted(f.harness),
                quoted(&f.profile_id),
                quoted(&f.connection_id),
                quoted(&f.flow_id),
                quoted(f.state),
                f.can_cancel,
                optional(f.error)
            ),
        };
        format!("{{\"ok\":{},\"flow\":{},\"error\":{}}}", self.ok, flow, optional(self.error))
    }
}

pub enum Action {
    Start { request_id: String, harness: &'static str, connection_id: Option<String>, alias: Option<String> },
    Cancel { flow_id: String, connection_id: String },
    Retry { request_id: String, flow_id: String, connection_id: String },
}
/// `z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u)`.
fn alias_of(value: &J) -> Option<String> {
    let trimmed = crate::trim_ecma(value.as_str()?);
    let units = trimmed.encode_utf16().count();
    (units >= 1 && units <= 64 && !trimmed.chars().any(|c| c.is_control())).then(|| trimmed.to_owned())
}
fn get<'a>(entries: &'a [(String, J)], key: &str) -> Option<&'a J> {
    entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}
fn uuid_of(entries: &[(String, J)], key: &str) -> Option<String> {
    get(entries, key)?.as_str().filter(|v| login_uuid(v)).map(str::to_owned)
}
fn connection_of(entries: &[(String, J)]) -> Option<String> {
    instance_id(get(entries, "configuredConnectionId")?)
}
impl Action {
    /// `CodevalancheConnectionLoginActionSchema`.
    pub fn parse(value: &J) -> Option<Self> {
        let action = value.get("action")?.as_str()?;
        match action {
            "start" => {
                let e = exact(value, &["action", "requestId", "harnessId"], &["configuredConnectionId", "alias"])?;
                Some(Action::Start {
                    request_id: uuid_of(e, "requestId")?,
                    harness: pick(&HARNESSES, get(e, "harnessId")?)?,
                    connection_id: match get(e, "configuredConnectionId") {
                        Some(v) => Some(instance_id(v)?),
                        None => None,
                    },
                    alias: match get(e, "alias") {
                        Some(v) => Some(alias_of(v)?),
                        None => None,
                    },
                })
            }
            "cancel" => {
                let e = exact(value, &["action", "flowId", "configuredConnectionId"], &[])?;
                Some(Action::Cancel { flow_id: uuid_of(e, "flowId")?, connection_id: connection_of(e)? })
            }
            "retry" => {
                let e = exact(value, &["action", "requestId", "flowId", "configuredConnectionId"], &[])?;
                Some(Action::Retry { request_id: uuid_of(e, "requestId")?, flow_id: uuid_of(e, "flowId")?, connection_id: connection_of(e)? })
            }
            _ => None,
        }
    }
    /// Only equality of two of these is ever asked.
    fn fingerprint(&self) -> String {
        match self {
            Action::Start { request_id, harness, connection_id, alias } => {
                format!("start|{request_id}|{harness}|{}|{}", connection_id.as_deref().map_or("-".to_owned(), |v| format!("+{v}")), alias.as_deref().map_or("-".to_owned(), |v| format!("+{v}")))
            }
            Action::Cancel { flow_id, connection_id } => format!("cancel|{flow_id}|{connection_id}"),
            Action::Retry { request_id, flow_id, connection_id } => format!("retry|{request_id}|{flow_id}|{connection_id}"),
        }
    }
    fn request_id(&self) -> Option<&str> {
        match self {
            Action::Start { request_id, .. } | Action::Retry { request_id, .. } => Some(request_id),
            Action::Cancel { .. } => None,
        }
    }
}
pub struct Target {
    pub flow_id: String,
    pub connection_id: String,
}
pub struct Recovery {
    pub request_id: String,
    pub harness: &'static str,
    pub connection_id: Option<String>,
}
impl Target {
    pub fn parse(value: &J) -> Option<Self> {
        let e = exact(value, &["flowId", "configuredConnectionId"], &[])?;
        Some(Self { flow_id: uuid_of(e, "flowId")?, connection_id: connection_of(e)? })
    }
}
impl Recovery {
    pub fn parse(value: &J) -> Option<Self> {
        let e = exact(value, &["requestId", "harnessId"], &["configuredConnectionId"])?;
        Some(Self {
            request_id: uuid_of(e, "requestId")?,
            harness: pick(&HARNESSES, get(e, "harnessId")?)?,
            connection_id: match get(e, "configuredConnectionId") {
                Some(v) => Some(instance_id(v)?),
                None => None,
            },
        })
    }
}

/// Flows claimed by this process: one process-wide cell.
fn process_flows() -> &'static Mutex<HashSet<String>> {
    static FLOWS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FLOWS.get_or_init(Default::default)
}

struct Core {
    record: Record,
    binding: Option<Binding>,
    owner: bool,
    control: Option<OwnedLoginControl>,
    closed: bool,
    cancel_requested: bool,
    reconciling: Option<Arc<Gate<()>>>,
}
struct Entry {
    core: Mutex<Core>,
    abort: Arc<AtomicBool>,
    saving: Mutex<()>,
    /// Ends the lifetime and monitor timers.
    timers_done: Arc<AtomicBool>,
}
type Cell = Arc<Entry>;
type Pending = Arc<Gate<Outcome>>;

/// Owns the official writer of each login profile, independent of Settings lifetime.
pub struct LoginService {
    deps: Arc<dyn Deps>,
    store: Store<Record>,
    now: Clock,
    entries: Mutex<Vec<(String, Cell)>>,
    requests: Mutex<HashMap<String, (String, Pending)>>,
}

impl LoginService {
    pub fn new(deps: Arc<dyn Deps>, user_data: &str, now: Clock) -> Option<Arc<Self>> {
        Some(Arc::new(Self { deps, store: Store::new(user_data, now.clone())?, now, entries: Mutex::default(), requests: Mutex::default() }))
    }

    fn current(&self, entry: &Cell) -> bool {
        let binding = lock(&entry.core).binding.clone();
        binding.is_some_and(|b| self.deps.is_current(&b))
    }
    fn persist(&self, entry: &Cell) -> Result<(), ()> {
        let _order = lock(&entry.saving);
        let snapshot = {
            let mut core = lock(&entry.core);
            core.record.updated_at = (self.now)();
            core.record.clone()
        };
        self.store.save(&snapshot)
    }
    fn result(&self, entry: &Cell) -> Outcome {
        let core = lock(&entry.core);
        let Some(binding) = &core.binding else { return fail(core.record.error.unwrap_or("connection_login_profile_unavailable")) };
        Outcome {
            ok: core.record.state != "failed",
            flow: Some(FlowView {
                harness: binding.harness,
                profile_id: binding.profile_id.clone(),
                connection_id: binding.connection_id.clone(),
                flow_id: core.record.flow_id.clone(),
                state: core.record.state,
                can_cancel: core.owner && core.control.is_some() && !core.closed,
                error: core.record.error,
            }),
            error: core.record.error,
        }
    }
    fn remember(&self, entry: Cell) -> Result<(), ()> {
        let flow_id = lock(&entry.core).record.flow_id.clone();
        let mut entries = lock(&self.entries);
        if entries.len() >= MAX_ENTRIES {
            if let Some(index) = entries.iter().position(|(_, old)| lock(&old.core).record.phase == "settled") {
                entries.remove(index);
            }
        }
        if entries.len() >= MAX_ENTRIES {
            return Err(());
        }
        // A map keeps the position of an overwritten key.
        if let Some(slot) = entries.iter_mut().find(|(id, _)| *id == flow_id) {
            slot.1 = entry;
            return Ok(());
        }
        entries.push((flow_id, entry));
        Ok(())
    }
    fn known(&self, flow_id: &str) -> Option<Cell> {
        lock(&self.entries).iter().find(|(id, _)| id == flow_id).map(|(_, e)| e.clone())
    }
    fn new_entry(record: Record, binding: Option<Binding>, owner: bool) -> Cell {
        let closed = record.phase == "settled" && !owner;
        Arc::new(Entry {
            core: Mutex::new(Core { record, binding, owner, control: None, closed, cancel_requested: false, reconciling: None }),
            abort: Arc::new(AtomicBool::new(false)),
            saving: Mutex::new(()),
            timers_done: Arc::new(AtomicBool::new(false)),
        })
    }

    fn from_record(&self, record: Record) -> Result<Cell, ()> {
        if let Some(known) = self.known(&record.flow_id) {
            if lock(&known.core).owner {
                return Ok(known);
            }
        }
        let binding = match &record.connection_id {
            Some(id) => self.deps.resolve_profile(record.harness, id),
            None => self.deps.recover_profile(record.harness, &record.profile_id, &record.owner_hash, &record.request_id),
        };
        let mut recovered = record.clone();
        if record.phase != "settled" {
            // No PID census or guessed stop proof after a restart/HMR owner loss.
            recovered.state = "pending";
            recovered.error = Some("connection_login_owner_lost");
        }
        let entry = Self::new_entry(recovered, binding, false);
        self.remember(entry.clone())?;
        Ok(entry)
    }
    /// An unsettled flow this process never claimed was left by an earlier sidecar
    /// process, and its writer ended with it. Recovery can settle this operation
    /// metadata too; it never creates a profile or changes a credential.
    fn settle_orphan(&self, record: Record) -> Result<Record, ()> {
        if record.phase == "settled" || lock(process_flows()).contains(&record.flow_id) {
            return Ok(record);
        }
        let settled = Record { state: "failed", phase: "settled", error: Some("connection_login_owner_lost"), updated_at: (self.now)(), ..record.clone() };
        if self.store.compare_and_save(&record, &settled)? { Ok(settled) }
        else { self.store.find_request(&record.owner_hash, &record.request_id)?.ok_or(()) }
    }

    /// The child closed: this part runs in the close listener, before anything awaits.
    fn closed(self: &Arc<Self>, entry: &Cell, code: Option<i32>) {
        let gate = Gate::new();
        let probing = {
            let current = self.current(entry);
            let mut core = lock(&entry.core);
            core.closed = true;
            entry.timers_done.store(true, Ordering::Release);
            core.record.phase = "closed";
            let probing = if core.cancel_requested || !current {
                core.record.state = "cancelled";
                core.record.error = if current { None } else { Some("connection_login_profile_changed") };
                false
            } else if code != Some(0) {
                core.record.state = "failed";
                core.record.error = Some("connection_login_launch_failed");
                false
            } else {
                core.record.state = "pending";
                true
            };
            core.reconciling = Some(gate.clone());
            probing
        };
        let (service, entry) = (self.clone(), entry.clone());
        std::thread::spawn(move || {
            let outcome = (|| -> Result<(), ()> {
                if probing {
                    service.persist(&entry)?;
                    let binding = lock(&entry.core).binding.clone();
                    let verified = binding.is_some_and(|b| service.deps.probe(&b, &entry.abort));
                    let current = service.current(&entry);
                    let mut core = lock(&entry.core);
                    if core.cancel_requested || !current {
                        core.record.state = "cancelled";
                        core.record.error = if current { None } else { Some("connection_login_profile_changed") };
                    } else {
                        core.record.state = if verified { "completed" } else { "failed" };
                        core.record.error = if verified { None } else { Some("connection_login_readback_failed") };
                    }
                }
                lock(&entry.core).record.phase = "settled";
                service.persist(&entry)
            })();
            if outcome.is_err() {
                let mut core = lock(&entry.core);
                core.record.state = "pending";
                core.record.error = Some("connection_login_store_unavailable");
            }
            gate.finish(());
        });
    }

    fn request_stop(&self, entry: &Cell) -> Result<(), ()> {
        let control = {
            let mut core = lock(&entry.core);
            if !core.owner || core.control.is_none() {
                return Ok(());
            }
            core.cancel_requested = true;
            entry.abort.store(true, Ordering::Release);
            if core.closed {
                core.record.state = "cancelled";
                core.record.error = None;
                // A prior auth readback must finish before replacement is allowed.
                if core.reconciling.is_none() {
                    core.record.phase = "settled";
                }
                drop(core);
                return self.persist(entry);
            }
            core.record.state = "pending";
            core.record.phase = "stopping";
            core.record.error = Some("connection_login_stop_unconfirmed");
            core.control.clone().expect("checked")
        };
        if self.persist(entry).is_err() {
            lock(&entry.core).record.error = Some("connection_login_store_unavailable");
        }
        control.request_stop();
        control.wait_owned_closed(Duration::from_millis(self.deps.stop_wait_ms().clamp(1, 500)));
        let waiting = {
            let core = lock(&entry.core);
            if core.closed { core.reconciling.clone() } else { None }
        };
        if let Some(gate) = waiting {
            gate.wait();
        }
        Ok(())
    }

    fn timers(self: &Arc<Self>, entry: &Cell) {
        let (service, entry, done) = (self.clone(), entry.clone(), entry.timers_done.clone());
        std::thread::spawn(move || {
            let started = Instant::now();
            let (mut lifetime, mut last) = (false, Instant::now());
            while !done.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(10));
                if done.load(Ordering::Acquire) {
                    break;
                }
                if !lifetime && started.elapsed() >= LIFETIME {
                    lifetime = true;
                    let _ = service.request_stop(&entry);
                }
                if last.elapsed() >= MONITOR {
                    last = Instant::now();
                    if !service.current(&entry) {
                        let _ = service.request_stop(&entry);
                    }
                }
            }
        });
    }

    fn begin(self: &Arc<Self>, entry: &Cell) -> Result<(), ()> {
        {
            let mut core = lock(&entry.core);
            core.record.phase = "running";
            core.record.state = "waiting";
            core.record.error = None;
        }
        // Intent is durable BEFORE the first possible official credential writer.
        self.persist(entry)?;
        if !self.current(entry) {
            {
                let mut core = lock(&entry.core);
                core.record.state = "failed";
                core.record.phase = "settled";
                core.record.error = Some("connection_login_profile_changed");
            }
            return self.persist(entry);
        }
        let binding = lock(&entry.core).binding.clone().expect("a begun flow has a binding");
        let launched = {
            let (service, cell) = (self.clone(), entry.clone());
            let mut hook = |control: &OwnedLoginControl| -> Result<(), ()> {
                {
                    let mut core = lock(&cell.core);
                    if core.control.is_some() {
                        return Err(());
                    }
                    core.control = Some(control.clone());
                    core.reconciling = None;
                }
                let (listener_service, listener_cell) = (service.clone(), cell.clone());
                control.on_close(move |code| listener_service.closed(&listener_cell, code));
                if !service.current(&cell) {
                    let (s, c) = (service.clone(), cell.clone());
                    std::thread::spawn(move || {
                        let _ = s.request_stop(&c);
                    });
                }
                Ok(())
            };
            self.deps.launch(&binding, &mut hook)
        };
        // A child that closed before the launch reported has its close handled before the launch is judged.
        let early = lock(&entry.core).control.clone();
        if let Some(control) = early.filter(|control| control.closed().is_some()) {
            let _ = control;
            let waited = Instant::now();
            while !lock(&entry.core).closed && waited.elapsed() < Duration::from_secs(2) {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        let (has_control, closed) = {
            let core = lock(&entry.core);
            (core.control.is_some(), core.closed)
        };
        if !launched || !has_control {
            if has_control && !closed {
                self.request_stop(entry)?;
            } else if !has_control {
                {
                    let mut core = lock(&entry.core);
                    core.record.state = "failed";
                    core.record.phase = "settled";
                    core.record.error = Some("connection_login_launch_failed");
                }
                self.persist(entry)?;
            }
            return Ok(());
        }
        if !lock(&entry.core).closed {
            self.timers(entry);
        }
        Ok(())
    }

    fn load(&self, target: &Target, owner_hash: &str, settle: bool) -> Result<Option<Cell>, ()> {
        // As in setup, don't read across our own atomic replacement on
        // Windows. Still require the persisted owner and connection.
        let stored = {
            let known = self.known(&target.flow_id);
            let _order = known.as_ref().map(|entry| lock(&entry.saving));
            self.store.find_flow(owner_hash, &target.flow_id)?
        };
        let Some(stored) = stored else { return Ok(None) };
        if stored.connection_id.as_deref().is_some_and(|id| id != target.connection_id) {
            return Ok(None);
        }
        if let Some(known) = self.known(&stored.flow_id) {
            if lock(&known.core).owner {
                return Ok(self.matching(known, target));
            }
        }
        let record = if settle { self.settle_orphan(stored)? } else { stored };
        let loaded = self.from_record(record)?;
        Ok(self.matching(loaded, target))
    }
    fn matching(&self, entry: Cell, target: &Target) -> Option<Cell> {
        let same = lock(&entry.core).binding.as_ref().is_some_and(|b| b.connection_id == target.connection_id);
        same.then_some(entry)
    }

    fn start(self: &Arc<Self>, input: &Action, owner_hash: &str, retry: Option<Binding>) -> Result<Outcome, ()> {
        let Action::Start { request_id, harness, connection_id, alias } = input else { return Err(()) };
        let fingerprint = {
            let mut text = String::from("{\"harnessId\":");
            write_string_wtf(&mut text, harness);
            text.push_str(",\"configuredConnectionId\":");
            match connection_id {
                Some(id) => write_string_wtf(&mut text, id),
                None => text.push_str("null"),
            }
            text.push_str(",\"alias\":");
            match alias {
                Some(alias) => write_string_wtf(&mut text, alias),
                None => text.push_str("null"),
            }
            text.push('}');
            digest(&text)
        };
        if let Some(previous) = self.store.find_request(owner_hash, request_id)? {
            if previous.request_fingerprint != fingerprint {
                return Ok(fail("connection_login_request_conflict"));
            }
            let settled = self.settle_orphan(previous)?;
            return Ok(self.result(&self.from_record(settled)?));
        }
        let binding = match retry {
            Some(binding) => Some(binding),
            None => connection_id.as_deref().and_then(|id| self.deps.resolve_profile(harness, id)),
        };
        if connection_id.is_some() && binding.is_none() {
            return Ok(fail("connection_login_profile_unavailable"));
        }
        let profile = binding.as_ref().map_or_else(|| format!("acct_{}", &digest(&format!("{owner_hash}{request_id}{harness}"))[..8]), |b| b.profile_id.clone());
        if let Some(incumbent) = self.store.find_target(|r| r.profile_id == profile && r.harness == *harness)? {
            if self.settle_orphan(incumbent.clone())?.phase != "settled" {
                return if incumbent.owner_hash == owner_hash { Ok(self.result(&self.from_record(incumbent)?)) } else { Ok(fail("connection_login_busy")) };
            }
        }
        let timestamp = (self.now)();
        let record = Record {
            owner_hash: owner_hash.to_owned(),
            request_id: request_id.clone(),
            request_fingerprint: fingerprint,
            flow_id: uuid::Uuid::new_v4().to_string(),
            profile_id: profile.clone(),
            connection_id: binding.as_ref().map(|b| b.connection_id.clone()),
            harness,
            state: "pending",
            phase: "reserved",
            error: None,
            created_at: timestamp,
            updated_at: timestamp,
            stored: false,
        };
        // Before the claim: a concurrent start in this process must never see this record as orphaned.
        lock(process_flows()).insert(record.flow_id.clone());
        if !self.store.claim(&record)? {
            return match self.store.find_request(owner_hash, request_id)? {
                Some(claimed) => Ok(self.result(&self.from_record(claimed)?)),
                None => Ok(fail("connection_login_busy")),
            };
        }
        let entry = Self::new_entry(record, binding.clone(), true);
        self.remember(entry.clone())?;
        let mut bound = binding;
        if bound.is_none() {
            bound = self.deps.create_profile(harness, &profile, owner_hash, request_id, alias.as_deref())?;
            lock(&entry.core).binding = bound.clone();
        }
        let valid = bound.as_ref().is_some_and(|b| b.profile_id == profile && b.harness == *harness) && self.current(&entry);
        if !valid {
            {
                let mut core = lock(&entry.core);
                core.binding = None;
                core.record.state = "failed";
                core.record.phase = "settled";
                core.record.error = Some("connection_login_profile_unavailable");
            }
            self.persist(&entry)?;
            return Ok(self.result(&entry));
        }
        lock(&entry.core).record.connection_id = bound.map(|b| b.connection_id);
        self.begin(&entry)?;
        Ok(self.result(&entry))
    }

    pub fn execute(self: &Arc<Self>, action: &Action, session_key: &str) -> Outcome {
        if session_key.is_empty() || session_key.chars().count() > 4096 {
            return fail("connection_login_request_invalid");
        }
        let owner_hash = digest(session_key);
        let key = action.request_id().map(|id| format!("{owner_hash}{id}"));
        let fingerprint = digest(&action.fingerprint());
        let (pending, owned) = {
            let mut requests = lock(&self.requests);
            if let Some(key) = &key {
                if let Some((previous, gate)) = requests.get(key) {
                    return if *previous == fingerprint { gate.wait() } else { fail("connection_login_request_conflict") };
                }
                if requests.len() >= MAX_ENTRIES {
                    return fail("connection_login_busy");
                }
            }
            let gate = Gate::new();
            if let Some(key) = &key {
                requests.insert(key.clone(), (fingerprint, gate.clone()));
            }
            (gate, key)
        };
        let outcome = self.operate(action, &owner_hash).unwrap_or_else(|_| fail("connection_login_store_unavailable"));
        if let Some(key) = owned {
            lock(&self.requests).remove(&key);
        }
        pending.finish(outcome.clone());
        outcome
    }
    fn operate(self: &Arc<Self>, action: &Action, owner_hash: &str) -> Result<Outcome, ()> {
        let (target, request_id) = match action {
            Action::Start { .. } => return self.start(action, owner_hash, None),
            Action::Cancel { flow_id, connection_id } => (Target { flow_id: flow_id.clone(), connection_id: connection_id.clone() }, None),
            Action::Retry { request_id, flow_id, connection_id } => (Target { flow_id: flow_id.clone(), connection_id: connection_id.clone() }, Some(request_id.clone())),
        };
        let Some(entry) = self.load(&target, owner_hash, true)? else { return Ok(fail("connection_login_not_found")) };
        let Some(request_id) = request_id else {
            if lock(&entry.core).record.state != "completed" {
                self.request_stop(&entry)?;
            }
            return Ok(self.result(&entry));
        };
        {
            let core = lock(&entry.core);
            if core.record.state == "completed" {
                return Ok(fail("connection_login_already_completed"));
            }
            if !core.owner && core.record.phase != "settled" {
                drop(core);
                return Ok(self.result(&entry));
            }
        }
        if !lock(&entry.core).closed {
            self.request_stop(&entry)?;
        }
        if !lock(&entry.core).closed {
            return Ok(self.result(&entry));
        }
        let reconciling = lock(&entry.core).reconciling.clone();
        if let Some(gate) = reconciling {
            gate.wait();
        }
        let unsettled_cancel = {
            let mut core = lock(&entry.core);
            if core.record.phase != "settled" && core.cancel_requested {
                core.record.state = "cancelled";
                core.record.phase = "settled";
                core.record.error = None;
                true
            } else {
                false
            }
        };
        if unsettled_cancel {
            self.persist(&entry)?;
        }
        if lock(&entry.core).record.phase != "settled" {
            return Ok(self.result(&entry));
        }
        if !self.current(&entry) {
            return Ok(fail("connection_login_profile_changed"));
        }
        let (harness, binding) = {
            let core = lock(&entry.core);
            (core.record.harness, core.binding.clone().expect("a current entry has a binding"))
        };
        self.start(&Action::Start { request_id, harness, connection_id: Some(binding.connection_id.clone()), alias: None }, owner_hash, Some(binding))
    }

    pub fn read(&self, target: &Target, session_key: &str) -> Outcome {
        if session_key.is_empty() || session_key.chars().count() > 4096 {
            return fail("connection_login_request_invalid");
        }
        (|| -> Result<Outcome, ()> {
            Ok(match self.load(target, &digest(session_key), true)? {
                Some(entry) => self.result(&entry),
                None => fail("connection_login_not_found"),
            })
        })()
        .unwrap_or_else(|_| fail("connection_login_store_unavailable"))
    }
    pub fn recover(&self, input: &Recovery, session_key: &str) -> Outcome {
        if session_key.is_empty() || session_key.chars().count() > 4096 {
            return fail("connection_login_request_invalid");
        }
        (|| -> Result<Outcome, ()> {
            let Some(record) = self.store.find_request(&digest(session_key), &input.request_id)? else { return Ok(fail("connection_login_not_found")) };
            if record.harness != input.harness || input.connection_id.as_deref().is_some_and(|id| record.connection_id.as_deref() != Some(id)) {
                return Ok(fail("connection_login_not_found"));
            }
            // A reserved profile is not a public configured identity. Recovery never creates one.
            if record.connection_id.is_none() {
                return Ok(fail("connection_login_busy"));
            }
            let record = self.settle_orphan(record)?;
            Ok(self.result(&self.from_record(record)?))
        })()
        .unwrap_or_else(|_| fail("connection_login_store_unavailable"))
    }
}
