//! `lib/desktop/codevalancheDesktopNativeSetup.ts`: the source-scoped native setup
//! flow. A flow is one request of one session against one of the five official
//! sources; it owns the official login child for as long as it is a writer, and a
//! source's observation never grants execution.
use super::{
    common::{digest, json_list, lock, Gate},
    store::{Clock, Flow, Store},
};
use crate::{
    accounts::owned_login::OwnedLoginControl,
    configured::{
        ojson::{write_string_wtf, J},
        schema::{exact, instance_id, instance_id_str, revision, zod_uuid},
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

mod requests;

pub const SOURCES: [&str; 5] = ["codex-primary", "claude-primary", "kimi-primary", "zcode-primary", "gemini-primary"];
const INTENTS: [&str; 4] = ["login", "switch_account", "setup", "observe"];
const STATES: [&str; 5] = ["waiting", "pending", "observed", "cancelled", "failed"];
const OBSERVATIONS: [&str; 5] = ["unknown", "credential_present", "authenticated", "api_key_configured", "enterprise_configured"];
const EXECUTIONS: [&str; 3] = ["existing_route", "sign_in_only", "unqualified"];
const REPAIRS: [&str; 2] = ["zcode_setup", "google_api_setup"];
const ERRORS: [&str; 13] = [
    "native_setup_request_invalid",
    "native_setup_not_found",
    "native_setup_request_conflict",
    "native_setup_unavailable",
    "native_setup_lineage_changed",
    "native_setup_launch_failed",
    "native_setup_readback_failed",
    "native_setup_stop_unconfirmed",
    "native_setup_owner_lost",
    "native_setup_previous_writer_unconfirmed",
    "native_setup_source_requires_repair",
    "native_setup_store_unavailable",
    "native_setup_busy",
];
const PHASES: [&str; 4] = ["idle", "writer", "closing", "settled"];
const LIFETIME: Duration = Duration::from_secs(10 * 60);
const MONITOR: Duration = Duration::from_secs(1);

fn pick(list: &'static [&'static str], value: &J) -> Option<&'static str> {
    let text = value.as_str()?;
    list.iter().copied().find(|item| *item == text)
}
fn error_code(text: &str) -> &'static str {
    ERRORS.iter().copied().find(|e| *e == text).unwrap_or("native_setup_store_unavailable")
}
fn sha_hex(value: &J) -> Option<String> {
    value.as_str().filter(|v| super::store::is_hash(v)).map(str::to_owned)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub owner_hash: String,
    pub request_id: String,
    pub request_fingerprint: String,
    pub flow_id: String,
    pub connection_id: String,
    pub source: &'static str,
    pub intent: &'static str,
    pub phase: &'static str,
    pub state: &'static str,
    pub observation: &'static str,
    pub execution: &'static str,
    pub repair: Option<&'static str>,
    pub error: Option<&'static str>,
    pub created_at: u64,
    pub updated_at: u64,
}
impl Flow for Record {
    const ROOT: &'static str = "native-setup-flows";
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
        format!("{}.lease", self.source)
    }
    fn fence_key(&self) -> String {
        format!("slot:{}", self.source)
    }
    fn parse(value: &J) -> Option<Self> {
        let entries = exact(
            value,
            &["schemaVersion", "ownerHash", "requestFingerprint", "requestId", "intent", "phase", "createdAt", "updatedAt", "flowId", "configuredConnectionId", "source", "state", "observation", "execution", "repair", "error"],
            &[],
        )?;
        let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
        if !matches!(field("schemaVersion")?, J::Num(n) if *n == 1.0) {
            return None;
        }
        let uuid = |key: &str| field(key)?.as_str().filter(|v| zod_uuid(v)).map(str::to_owned);
        let nullable = |key: &str, list: &'static [&'static str]| match field(key)? {
            J::Null => Some(None),
            other => pick(list, other).map(Some),
        };
        let record = Record {
            owner_hash: sha_hex(field("ownerHash")?)?,
            request_fingerprint: sha_hex(field("requestFingerprint")?)?,
            request_id: uuid("requestId")?,
            flow_id: uuid("flowId")?,
            connection_id: instance_id(field("configuredConnectionId")?)?,
            source: pick(&SOURCES, field("source")?)?,
            intent: pick(&INTENTS, field("intent")?)?,
            phase: pick(&PHASES, field("phase")?)?,
            state: pick(&STATES, field("state")?)?,
            observation: pick(&OBSERVATIONS, field("observation")?)?,
            execution: pick(&EXECUTIONS, field("execution")?)?,
            repair: nullable("repair", &REPAIRS)?,
            error: nullable("error", &ERRORS)?,
            created_at: revision(field("createdAt")?)?,
            updated_at: revision(field("updatedAt")?)?,
        };
        (record.phase != "settled" || record.state != "waiting").then_some(record)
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
        text("requestId", &self.request_id);
        text("requestFingerprint", &self.request_fingerprint);
        text("flowId", &self.flow_id);
        text("configuredConnectionId", &self.connection_id);
        text("source", self.source);
        text("intent", self.intent);
        text("phase", self.phase);
        text("state", self.state);
        text("observation", self.observation);
        text("execution", self.execution);
        let optional = |value: Option<&str>| value.map_or("null".to_owned(), |v| format!("\"{v}\""));
        out.push_str(&format!(",\"repair\":{},\"error\":{}", optional(self.repair), optional(self.error)));
        out.push_str(&format!(",\"createdAt\":{},\"updatedAt\":{}}}", self.created_at, self.updated_at));
        out
    }
    fn same_flow(previous: &Self, next: &Self) -> bool {
        previous.flow_id == next.flow_id
            && previous.source == next.source
            && previous.request_fingerprint == next.request_fingerprint
            && (previous.connection_id.is_empty() || previous.connection_id == next.connection_id)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Binding {
    pub source: &'static str,
    pub connection_id: String,
    pub available: bool,
    pub repair_only: bool,
}
/// The isolated destination of an explicit login against a legacy source.
pub trait RepairLogin: Send + Sync {
    fn reuses_login(&self) -> bool;
    fn launch(&self, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool;
    fn verify(&self, abort: &Arc<AtomicBool>) -> Option<String>;
    fn publish(&self, verified_fingerprint: &str) -> bool;
}
/// The service's dependencies: the source adapter of the production service.
pub trait Deps: Send + Sync + 'static {
    fn resolve(&self, source: &'static str, create: bool, explicit_add: Option<&str>) -> Result<Option<Binding>, ()>;
    fn is_current(&self, binding: &Binding) -> bool;
    fn prepare(&self, binding: &Binding, intent: &str) -> bool;
    fn check_previous(&self, binding: &Binding) -> bool;
    fn launch(&self, binding: &Binding, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool;
    fn observe(&self, binding: &Binding, abort: &Arc<AtomicBool>) -> &'static str;
    fn repair_login(&self, _: &Binding) -> Result<Option<Arc<dyn RepairLogin>>, ()> {
        Ok(None)
    }
    fn stop_wait_ms(&self) -> u64 {
        100
    }
}

/// `CodevalancheNativeSetupResult`.
#[derive(Clone, Debug, PartialEq)]
pub struct Outcome {
    pub ok: bool,
    pub setup: Option<Setup>,
    pub error: Option<&'static str>,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Setup {
    pub flow_id: String,
    pub connection_id: String,
    pub source: &'static str,
    pub state: &'static str,
    pub observation: &'static str,
    pub execution: &'static str,
    pub can_cancel: bool,
    pub repair: Option<&'static str>,
    pub error: Option<&'static str>,
}
fn fail(error: &'static str) -> Outcome {
    Outcome { ok: false, setup: None, error: Some(error) }
}
impl Outcome {
    pub fn status(&self) -> u16 {
        if self.ok {
            return if matches!(self.setup.as_ref().map(|s| s.state), Some("pending" | "waiting")) { 202 } else { 200 };
        }
        match self.error {
            Some("native_setup_request_invalid") => 400,
            Some("native_setup_not_found") => 404,
            _ => 409,
        }
    }
    pub fn render(&self) -> String {
        let quoted = |value: &str| format!("\"{value}\"");
        let optional = |value: Option<&str>| value.map_or("null".to_owned(), quoted);
        let setup = match &self.setup {
            None => "null".to_owned(),
            Some(s) => format!(
                "{{\"flowId\":{},\"configuredConnectionId\":{},\"source\":{},\"state\":{},\"observation\":{},\"execution\":{},\"canCancel\":{},\"repair\":{},\"error\":{}}}",
                quoted(&s.flow_id),
                quoted(&s.connection_id),
                quoted(s.source),
                quoted(s.state),
                quoted(s.observation),
                quoted(s.execution),
                s.can_cancel,
                optional(s.repair),
                optional(s.error)
            ),
        };
        format!("{{\"ok\":{},\"setup\":{},\"error\":{}}}", self.ok, setup, optional(self.error))
    }
}

pub enum Action {
    Start { request_id: String, source: &'static str, intent: &'static str, connection_id: Option<String> },
    Cancel { flow_id: String, connection_id: String },
    Retry { request_id: String, flow_id: String, connection_id: String },
}
impl Action {
    /// `CodevalancheNativeSetupActionSchema`.
    pub fn parse(value: &J) -> Option<Self> {
        let action = value.get("action")?.as_str()?;
        let uuid = |entries: &[(String, J)], key: &str| entries.iter().find(|(k, _)| k == key)?.1.as_str().filter(|v| zod_uuid(v)).map(str::to_owned);
        let id = |entries: &[(String, J)]| instance_id(&entries.iter().find(|(k, _)| k == "configuredConnectionId")?.1);
        match action {
            "start" => {
                let e = exact(value, &["action", "requestId", "source", "intent"], &["configuredConnectionId"])?;
                let connection_id = match e.iter().find(|(k, _)| k == "configuredConnectionId") {
                    Some((_, v)) => Some(instance_id(v)?),
                    None => None,
                };
                Some(Action::Start {
                    request_id: uuid(e, "requestId")?,
                    source: pick(&SOURCES, &e.iter().find(|(k, _)| k == "source")?.1)?,
                    intent: pick(&INTENTS, &e.iter().find(|(k, _)| k == "intent")?.1)?,
                    connection_id,
                })
            }
            "cancel" => {
                let e = exact(value, &["action", "flowId", "configuredConnectionId"], &[])?;
                Some(Action::Cancel { flow_id: uuid(e, "flowId")?, connection_id: id(e)? })
            }
            "retry" => {
                let e = exact(value, &["action", "requestId", "flowId", "configuredConnectionId"], &[])?;
                Some(Action::Retry { request_id: uuid(e, "requestId")?, flow_id: uuid(e, "flowId")?, connection_id: id(e)? })
            }
            _ => None,
        }
    }
    /// `JSON.stringify` of the parsed action: only equality of two of these is ever asked.
    fn fingerprint(&self) -> String {
        match self {
            Action::Start { request_id, source, intent, connection_id } => format!("start|{request_id}|{source}|{intent}|{}", connection_id.as_deref().unwrap_or("-")),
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
    pub source: &'static str,
    pub connection_id: Option<String>,
}
impl Target {
    pub fn parse(value: &J) -> Option<Self> {
        let e = exact(value, &["flowId", "configuredConnectionId"], &[])?;
        let get = |key: &str| e.iter().find(|(k, _)| k == key).map(|(_, v)| v);
        Some(Self { flow_id: get("flowId")?.as_str().filter(|v| zod_uuid(v))?.to_owned(), connection_id: instance_id(get("configuredConnectionId")?)? })
    }
}
impl Recovery {
    pub fn parse(value: &J) -> Option<Self> {
        let e = exact(value, &["requestId", "source"], &["configuredConnectionId"])?;
        let get = |key: &str| e.iter().find(|(k, _)| k == key).map(|(_, v)| v);
        Some(Self {
            request_id: get("requestId")?.as_str().filter(|v| zod_uuid(v))?.to_owned(),
            source: pick(&SOURCES, get("source")?)?,
            connection_id: match get("configuredConnectionId") {
                Some(v) => Some(instance_id(v)?),
                None => None,
            },
        })
    }
}

fn writer_intent(intent: &str) -> bool {
    intent == "login" || intent == "switch_account"
}
fn valid_intent(source: &str, intent: &str) -> bool {
    intent == "observe"
        || match source {
            "gemini-primary" | "zcode-primary" => intent == "setup",
            "kimi-primary" => intent == "login",
            _ => intent == "login" || intent == "switch_account",
        }
}
fn execution(source: &str) -> &'static str {
    match source {
        "kimi-primary" => "sign_in_only",
        "gemini-primary" => "unqualified",
        _ => "existing_route",
    }
}
fn repair(source: &str) -> Option<&'static str> {
    match source {
        "zcode-primary" => Some("zcode_setup"),
        "gemini-primary" => Some("google_api_setup"),
        _ => None,
    }
}
/// Flows claimed by this process: one process-wide cell.
fn process_flows() -> &'static Mutex<HashSet<String>> {
    static FLOWS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FLOWS.get_or_init(Default::default)
}

struct Core {
    record: Record,
    binding: Binding,
    owner: bool,
    control: Option<OwnedLoginControl>,
    closed: bool,
    cancelled: bool,
    blocked: bool,
    launching: bool,
    repair_login: Option<Arc<dyn RepairLogin>>,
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

/// Owns source-scoped native setup; source observations never grant execution.
pub struct SetupService {
    deps: Arc<dyn Deps>,
    store: Store<Record>,
    now: Clock,
    entries: Mutex<Vec<(String, Cell)>>,
    requests: Mutex<HashMap<String, (String, Pending)>>,
}

impl SetupService {
    pub fn new(deps: Arc<dyn Deps>, user_data: &str, now: Clock) -> Option<Arc<Self>> {
        Some(Arc::new(Self { deps, store: Store::new(user_data, now.clone())?, now, entries: Mutex::default(), requests: Mutex::default() }))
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
    fn result(&self, entry: &Cell) -> Result<Outcome, ()> {
        let core = lock(&entry.core);
        let r = &core.record;
        // A terminal result invites an immediate new Start. The previous
        // writer still owns the lease until its settled record is saved.
        let saving = core.reconciling.is_some();
        let error = if saving { None } else { r.error };
        // The contract refuses an observation its source cannot hold.
        if (r.source == "kimi-primary" && (r.execution != "sign_in_only" || r.observation == "authenticated"))
            || (r.source == "gemini-primary" && (r.execution != "unqualified" || matches!(r.observation, "authenticated" | "credential_present")))
            || (r.source == "zcode-primary" && r.observation == "authenticated")
        {
            return Err(());
        }
        Ok(Outcome {
            ok: saving || r.state != "failed",
            setup: Some(Setup {
                flow_id: r.flow_id.clone(),
                connection_id: r.connection_id.clone(),
                source: r.source,
                state: if saving { "pending" } else { r.state },
                observation: if saving { "unknown" } else { r.observation },
                execution: r.execution,
                can_cancel: core.owner && core.control.is_some() && !core.closed,
                repair: r.repair,
                error,
            }),
            error,
        })
    }
    fn remember(&self, entry: Cell) -> Result<(), ()> {
        let flow_id = lock(&entry.core).record.flow_id.clone();
        let mut entries = lock(&self.entries);
        if let Some(slot) = entries.iter_mut().find(|(id, _)| *id == flow_id) {
            slot.1 = entry;
            return Ok(());
        }
        if entries.len() >= 128 {
            if let Some(index) = entries.iter().position(|(_, old)| lock(&old.core).record.phase == "settled") {
                entries.remove(index);
            }
        }
        if entries.len() >= 128 {
            return Err(());
        }
        entries.push((flow_id, entry));
        Ok(())
    }
    fn known(&self, flow_id: &str) -> Option<Cell> {
        lock(&self.entries).iter().find(|(id, _)| id == flow_id).map(|(_, e)| e.clone())
    }
    fn current(&self, entry: &Cell) -> bool {
        let binding = lock(&entry.core).binding.clone();
        self.deps.is_current(&binding)
    }
    fn new_entry(record: Record, binding: Binding, owner: bool) -> Cell {
        let closed = record.phase == "settled";
        let cancelled = record.state == "cancelled";
        Arc::new(Entry {
            core: Mutex::new(Core { record, binding, owner, control: None, closed, cancelled, blocked: false, launching: false, repair_login: None, reconciling: None }),
            abort: Arc::new(AtomicBool::new(false)),
            saving: Mutex::new(()),
            timers_done: Arc::new(AtomicBool::new(false)),
        })
    }

    fn hydrate(&self, record: Record) -> Result<Option<Cell>, ()> {
        if let Some(known) = self.known(&record.flow_id) {
            if lock(&known.core).owner {
                return Ok(Some(known));
            }
        }
        let Some(binding) = self.deps.resolve(record.source, false, None)? else { return Ok(None) };
        if binding.connection_id != record.connection_id {
            return Ok(None);
        }
        let mut saved = record.clone();
        if record.phase == "writer" || record.phase == "closing" {
            saved.state = "pending";
            saved.observation = "unknown";
            saved.error = Some("native_setup_owner_lost");
        }
        let entry = Self::new_entry(saved, binding, false);
        self.remember(entry.clone())?;
        Ok(Some(entry))
    }
    /// A writer or closing flow this process never claimed was left by an earlier sidecar
    /// process, and its writer ended with it. Recovery settles only this
    /// operation metadata, never the source or a prepared credential.
    fn settle_orphan(&self, record: Record) -> Result<Record, ()> {
        let completed = record.phase == "settled" && record.state != "pending";
        let idle_completed = record.phase == "idle" && record.state != "pending";
        if completed || idle_completed || lock(process_flows()).contains(&record.flow_id) {
            return Ok(record);
        }
        let settled = Record { phase: "settled", state: "failed", observation: "unknown", error: Some("native_setup_owner_lost"), updated_at: (self.now)(), ..record.clone() };
        if self.store.compare_and_save(&record, &settled)? { Ok(settled) }
        else { self.store.find_request(&record.owner_hash, &record.request_id)?.ok_or(()) }
    }

    fn observe(&self, entry: &Cell) -> Result<(), ()> {
        if !self.current(entry) {
            {
                let mut core = lock(&entry.core);
                core.record.state = "failed";
                core.record.observation = "unknown";
                core.record.error = Some("native_setup_lineage_changed");
            }
            return self.persist(entry);
        }
        let (binding, repair_login) = {
            let core = lock(&entry.core);
            (core.binding.clone(), core.repair_login.clone())
        };
        let verified = repair_login.as_ref().and_then(|login| login.verify(&entry.abort));
        let mut observation = if repair_login.is_none() { self.deps.observe(&binding, &entry.abort) } else { "unknown" };
        let current = self.current(entry);
        {
            let mut core = lock(&entry.core);
            if core.cancelled || entry.abort.load(Ordering::Acquire) {
                core.record.state = "cancelled";
                core.record.observation = "unknown";
                core.record.error = None;
            } else if !current {
                core.record.state = "failed";
                core.record.observation = "unknown";
                core.record.error = Some("native_setup_lineage_changed");
            } else {
                // Serialize selection with cancel. The candidate never becomes
                // the active session while the native writer is still running.
                if let (Some(login), Some(fingerprint)) = (&repair_login, verified) {
                    if login.publish(&fingerprint) {
                        observation = "authenticated";
                    }
                }
                let source = core.record.source;
                if source == "gemini-primary" && observation != "api_key_configured" && observation != "enterprise_configured" {
                    observation = "unknown";
                }
                if (source == "kimi-primary" || source == "zcode-primary") && observation == "authenticated" {
                    observation = "credential_present";
                }
                core.record.observation = observation;
                core.record.state = if observation == "unknown" { "failed" } else { "observed" };
                core.record.error = if observation == "unknown" { Some("native_setup_readback_failed") } else { None };
            }
            // A read-only observation has finished even when it could not
            // verify sign-in. A live writer is settled only by its close path.
            if core.record.phase == "idle" { core.record.phase = "settled"; }
        }
        self.persist(entry)
    }

    /// The child closed: this part runs in the close listener, before anything awaits.
    fn closed(self: &Arc<Self>, entry: &Cell, code: Option<i32>) {
        let gate = Gate::new();
        let observe = {
            let mut core = lock(&entry.core);
            core.closed = true;
            entry.timers_done.store(true, Ordering::Release);
            let observe = if core.cancelled {
                core.record.state = "cancelled";
                core.record.error = None;
                false
            } else if code != Some(0) {
                core.record.state = "failed";
                core.record.error = Some("native_setup_launch_failed");
                false
            } else {
                true
            };
            if !observe {
                core.record.phase = "settled";
            }
            core.reconciling = Some(gate.clone());
            observe
        };
        let (service, entry) = (self.clone(), entry.clone());
        std::thread::spawn(move || {
            let outcome = (|| -> Result<(), ()> {
                if observe {
                    service.observe(&entry)?;
                    lock(&entry.core).record.phase = "settled";
                }
                service.persist(&entry)
            })();
            {
                let mut core = lock(&entry.core);
                if outcome.is_err() {
                    core.record.state = "pending";
                    core.record.error = Some("native_setup_store_unavailable");
                }
                core.reconciling = None;
            }
            gate.finish(());
        });
    }

    fn stop(&self, entry: &Cell) -> Result<(), ()> {
        let control = {
            let mut core = lock(&entry.core);
            if (!core.owner && (core.record.phase == "writer" || core.record.phase == "closing"))
                || (core.repair_login.is_some() && core.record.state == "observed")
            {
                return Ok(());
            }
            core.cancelled = true;
            entry.abort.store(true, Ordering::Release);
            core.record.observation = "unknown";
            if core.control.is_none() && (core.blocked || core.launching) {
                core.record.state = "pending";
                core.record.error = Some(if core.blocked { "native_setup_previous_writer_unconfirmed" } else { "native_setup_stop_unconfirmed" });
                drop(core);
                return self.persist(entry);
            }
            if core.control.is_none() || core.closed {
                core.record.state = "cancelled";
                core.record.error = None;
                if core.reconciling.is_none() {
                    core.record.phase = "settled";
                }
                drop(core);
                return self.persist(entry);
            }
            core.record.phase = "closing";
            core.record.state = "pending";
            core.record.error = Some("native_setup_stop_unconfirmed");
            core.control.clone().expect("checked")
        };
        if self.persist(entry).is_err() {
            lock(&entry.core).record.error = Some("native_setup_store_unavailable");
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
                    let _ = service.stop(&entry);
                }
                if last.elapsed() >= MONITOR {
                    last = Instant::now();
                    if !service.current(&entry) {
                        let _ = service.stop(&entry);
                    }
                }
            }
        });
    }

    fn begin(self: &Arc<Self>, entry: &Cell, explicit_target: bool) -> Result<(), ()> {
        let (intent, repair_only, binding) = {
            let core = lock(&entry.core);
            (core.record.intent, core.binding.repair_only, core.binding.clone())
        };
        if !writer_intent(intent) {
            if intent == "observe" {
                self.observe(entry)?;
            }
            return Ok(());
        }
        let reconnect = explicit_target && binding.source == "codex-primary" && intent == "login";
        if repair_only && !reconnect {
            {
                let mut core = lock(&entry.core);
                core.record.state = "pending";
                core.record.error = Some("native_setup_source_requires_repair");
            }
            return self.persist(entry);
        }
        // Persist before logout/invalidation or any possible official writer.
        {
            let mut core = lock(&entry.core);
            core.launching = true;
            core.record.phase = "writer";
        }
        self.persist(entry)?;
        if !self.current(entry) {
            {
                let mut core = lock(&entry.core);
                core.launching = false;
                core.record.state = "failed";
                core.record.phase = "settled";
                core.record.error = Some("native_setup_lineage_changed");
            }
            return self.persist(entry);
        }
        let repair_login = if reconnect { self.deps.repair_login(&binding) } else { Ok(None) };
        let repair_failed = repair_login.is_err() || (repair_only && matches!(&repair_login, Ok(None)));
        let repair_login = repair_login.ok().flatten();
        let prepared = !repair_failed && (repair_login.is_some() || self.deps.prepare(&binding, intent));
        if !prepared {
            {
                let mut core = lock(&entry.core);
                core.launching = false;
                core.blocked = !repair_failed;
                if repair_failed {
                    core.record.state = "failed";
                    core.record.phase = "settled";
                    core.record.error = Some("native_setup_source_requires_repair");
                } else {
                    core.record.state = "pending";
                    core.record.error = Some("native_setup_previous_writer_unconfirmed");
                }
            }
            return self.persist(entry);
        }
        if lock(&entry.core).cancelled {
            {
                let mut core = lock(&entry.core);
                core.launching = false;
                core.record.state = "cancelled";
                core.record.phase = "settled";
                core.record.error = None;
            }
            return self.persist(entry);
        }
        if let Some(login) = &repair_login {
            let mut core = lock(&entry.core);
            core.repair_login = Some(login.clone());
            if login.reuses_login() {
                core.launching = false;
                drop(core);
                self.closed(entry, Some(0));
                return Ok(());
            }
        }
        let launched = {
            let (service, cell) = (self.clone(), entry.clone());
            let mut hook = |control: &OwnedLoginControl| -> Result<(), ()> {
                {
                    let mut core = lock(&cell.core);
                    if core.control.is_some() {
                        return Err(());
                    }
                    core.control = Some(control.clone());
                    core.record.state = "waiting";
                }
                let (listener_service, listener_cell) = (service.clone(), cell.clone());
                control.on_close(move |code| listener_service.closed(&listener_cell, code));
                if lock(&cell.core).cancelled || !service.current(&cell) {
                    let (s, c) = (service.clone(), cell.clone());
                    std::thread::spawn(move || {
                        let _ = s.stop(&c);
                    });
                }
                Ok(())
            };
            match &repair_login {
                Some(login) => login.launch(&mut hook),
                None => self.deps.launch(&binding, &mut hook),
            }
        };
        lock(&entry.core).launching = false;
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
                self.stop(entry)?;
            } else if !has_control {
                {
                    let mut core = lock(&entry.core);
                    core.record.state = "failed";
                    core.record.phase = "settled";
                    core.record.error = Some("native_setup_launch_failed");
                }
                self.persist(entry)?;
            }
            return Ok(());
        }
        if !lock(&entry.core).closed {
            self.timers(entry);
            self.persist(entry)?;
        }
        Ok(())
    }

    fn load(&self, target: &Target, owner_hash: &str, settle: bool) -> Result<Option<Cell>, ()> {
        // Do not race our own atomic replacement on Windows. The record on
        // disk remains authoritative for both the owner and the connection.
        let stored = {
            let known = self.known(&target.flow_id);
            let _order = known.as_ref().map(|entry| lock(&entry.saving));
            self.store.find_flow(owner_hash, &target.flow_id)?
        };
        let Some(stored) = stored else { return Ok(None) };
        if stored.connection_id != target.connection_id {
            return Ok(None);
        }
        if let Some(known) = self.known(&stored.flow_id) {
            if lock(&known.core).owner {
                return Ok(Some(known));
            }
        }
        let record = if settle { self.settle_orphan(stored)? } else { stored };
        self.hydrate(record)
    }

    fn start(self: &Arc<Self>, input: &Action, owner_hash: &str) -> Result<Outcome, ()> {
        let Action::Start { request_id, source, intent, connection_id } = input else { return Err(()) };
        if !valid_intent(source, intent) {
            return Ok(fail("native_setup_request_invalid"));
        }
        let fingerprint = digest(&json_list(&[Some(source), Some(intent), connection_id.as_deref()]));
        if let Some(previous) = self.store.find_request(owner_hash, request_id)? {
            if previous.request_fingerprint != fingerprint {
                return Ok(fail("native_setup_request_conflict"));
            }
            return self.replay(previous);
        }
        let binding = self.deps.resolve(source, true, if connection_id.is_some() { None } else { Some(request_id) })?;
        let Some(binding) = binding.filter(|b| b.available) else { return Ok(fail("native_setup_unavailable")) };
        if connection_id.as_deref().is_some_and(|id| id != binding.connection_id) {
            return Ok(fail("native_setup_lineage_changed"));
        }
        let listed = self.store.find_target(|r| r.source == *source)?;
        let active = match listed {
            Some(record) => Some(self.settle_orphan(record)?),
            None => None,
        };
        if let Some(active) = &active {
            if active.phase == "writer" || active.phase == "closing" {
                let found = if active.owner_hash == owner_hash { self.hydrate(active.clone())? } else { None };
                return match found {
                    Some(found) => self.result(&found),
                    None => Ok(fail("native_setup_busy")),
                };
            }
            if active.owner_hash == owner_hash {
                if let Some(superseded) = self.hydrate(active.clone())? {
                    self.stop(&superseded)?;
                }
            }
        }
        let timestamp = (self.now)();
        let record = Record {
            owner_hash: owner_hash.to_owned(),
            request_id: request_id.clone(),
            request_fingerprint: fingerprint,
            flow_id: uuid::Uuid::new_v4().to_string(),
            connection_id: binding.connection_id.clone(),
            source,
            intent,
            phase: "idle",
            state: "pending",
            observation: "unknown",
            execution: execution(source),
            repair: if *intent == "setup" { repair(source) } else { None },
            error: None,
            created_at: timestamp,
            updated_at: timestamp,
        };
        // Before the claim: a concurrent start in this process must never see this record as orphaned.
        lock(process_flows()).insert(record.flow_id.clone());
        if !self.store.claim(&record)? {
            return Ok(fail("native_setup_busy"));
        }
        let entry = Self::new_entry(record, binding, true);
        self.remember(entry.clone())?;
        self.begin(&entry, connection_id.is_some())?;
        self.result(&entry)
    }
}
#[allow(dead_code)]
fn _unused(_: &str) -> bool {
    instance_id_str("") || error_code("").is_empty()
}
