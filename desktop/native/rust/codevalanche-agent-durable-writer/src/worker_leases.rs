//! Worker execution leases, distinct from the journal's append-owner leases.
//! The caller supplies its root and clock. Only this process's canonical
//! generation may claim, refresh or release an execution lease.
use crate::{disk, encoding, identity};
use chrono::{DateTime, SecondsFormat};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
type Result<T> = std::result::Result<T, String>;
pub const TTL_MS: i64 = 2_000;
pub const HEARTBEAT_MS: i64 = 500;

pub struct WorkerLeases {
    root: PathBuf,
    process_id: u32,
    fingerprint: String,
}
impl WorkerLeases {
    pub fn current(root: &Path) -> Result<Self> {
        let fingerprint = match identity::observe(std::process::id()) {
            identity::Process::Live(Some(g)) => g,
            _ => return Err("run_worker_process_identity_unavailable".into()),
        };
        Self::for_execution(root, std::process::id(), &fingerprint)
    }
    /// Explicit identity is accepted only for the current execution process.
    pub fn for_execution(root: &Path, process_id: u32, fingerprint: &str) -> Result<Self> {
        if process_id != std::process::id()
            || !fingerprint_valid(fingerprint)
            || identity::observe(process_id) != identity::Process::Live(Some(fingerprint.into()))
        {
            return Err("run_worker_process_identity_unavailable".into());
        }
        if !root.is_absolute() {
            return Err("run_worker_lease_root_invalid".into());
        }
        disk::plain(root)?;
        Ok(Self {
            root: root.into(),
            process_id,
            fingerprint: fingerprint.into(),
        })
    }
    pub fn process_id(&self) -> u32 {
        self.process_id
    }
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }
    pub fn path(&self, run_id: &str) -> Result<PathBuf> {
        let run = js_trim(run_id);
        if !crate::valid_run(run) {
            return Err("run_worker_lease_run_id_invalid".into());
        }
        Ok(self
            .root
            .join("worker-leases")
            .join(format!("{run}.worker.json")))
    }
    pub fn claim(
        &self,
        run_id: &str,
        owner_id: &str,
        runtime_id: &str,
        now: &str,
    ) -> Result<Value> {
        self.assert_identity()?;
        let path = self.path(run_id)?;
        let owner = require_identity(owner_id, "owner")?;
        let runtime = require_identity(runtime_id, "runtime")?;
        let now = canonical_time(now)?;
        let snapshot = json!({"v":1,"runId":js_trim(run_id),"ownerId":owner,"runtimeInstanceId":runtime,"processId":self.process_id,"processScope":"shared_runtime","processStartFingerprint":self.fingerprint,"token":encoding::uuid(),"acquiredAt":now,"heartbeatAt":now,"expiresAt":crate::add_ms(&now,TTL_MS)?});
        let _lock = worker_lock(&path)?;
        if matches!(classify(&read_snapshot(&path), &now), "live" | "unknown") {
            return Err(format!("run_worker_lease_held:{run_id}"));
        }
        disk::atomic(&path, &snapshot)?;
        Ok(snapshot)
    }
    pub fn refresh(&self, expected: &Value, now: &str) -> Result<&'static str> {
        // Retry only acquisition and I/O. Every attempt reopens the lease
        // under its lock and proves ownership before writing anything.
        let mut pauses = [10, 30, 80, 160, 240].into_iter();
        loop {
            let path = self.path(self.expected_run_id(expected)?)?;
            let failure = match worker_lock(&path) {
                Err(error) => error,
                Ok(_lock) => match disk::optional(&path) {
                    Ok(None) => return Ok("missing"),
                    Ok(Some(mut current)) => {
                        if !valid_snapshot(&current) {
                            return Err("run_worker_lease_state_unknown".into());
                        }
                        if !same_owner(&current, expected) {
                            return Ok("superseded");
                        }
                        let now = canonical_time(now)?;
                        current["heartbeatAt"] = json!(now);
                        current["expiresAt"] = json!(crate::add_ms(&now, TTL_MS)?);
                        match disk::atomic(&path, &current) {
                            Ok(()) => return Ok("refreshed"),
                            Err(error) => error,
                        }
                    }
                    Err(_) => "run_worker_lease_state_unknown".into(),
                },
            };
            let Some(ms) = pauses.next() else { return Err(failure) };
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
    }
    pub fn release(&self, expected: &Value) -> Result<&'static str> {
        let path = self.path(self.expected_run_id(expected)?)?;
        let _lock = worker_lock(&path)?;
        let current = match read_snapshot(&path) {
            Snapshot::Missing => return Ok("missing"),
            Snapshot::Invalid => return Err("run_worker_lease_state_unknown".into()),
            Snapshot::Valid(v) => v,
        };
        if !same_owner(&current, expected) {
            return Ok("superseded");
        }
        disk::remove(&path)?;
        match read_snapshot(&path) {
            Snapshot::Invalid => Err("run_worker_lease_cleanup_unconfirmed".into()),
            Snapshot::Valid(v) if v["token"] == expected["token"] => {
                Err("run_worker_lease_cleanup_unconfirmed".into())
            }
            _ => Ok("released"),
        }
    }
    /// `removeCodevalancheAgentRunWorkerLeaseIfDead`: under the lease's own
    /// lock, removes it only when it classifies as provably dead and a re-read
    /// still shows the same lease. Any process may sweep a dead lease.
    pub fn remove_if_dead(&self, run_id: &str, now: &str) -> Result<bool> {
        let now = canonical_time(now)?;
        let path = self.path(run_id)?;
        let _lock = worker_lock(&path)?;
        let observed = read_snapshot(&path);
        let Snapshot::Valid(lease) = &observed else {
            return Ok(false);
        };
        if classify(&observed, &now) != "dead" {
            return Ok(false);
        }
        let Snapshot::Valid(confirmed) = read_snapshot(&path) else {
            return Ok(false);
        };
        if ["token", "runtimeInstanceId", "processStartFingerprint"]
            .iter()
            .any(|key| confirmed[key] != lease[key])
        {
            return Ok(false);
        }
        disk::remove(&path)?;
        Ok(true)
    }
    /// Same four-way classification exposed by the existing TypeScript reader.
    pub fn liveness(&self, run_id: &str, now: &str) -> Result<&'static str> {
        let now = canonical_time(now)?;
        Ok(classify(&read_snapshot(&self.path(run_id)?), &now))
    }
    fn assert_identity(&self) -> Result<()> {
        if identity::observe(self.process_id)
            == identity::Process::Live(Some(self.fingerprint.clone()))
        {
            Ok(())
        } else {
            Err("run_worker_process_identity_unavailable".into())
        }
    }
    fn expected_run_id<'a>(&self, expected: &'a Value) -> Result<&'a str> {
        let run_id = expected["runId"]
            .as_str()
            .filter(|_| {
                valid_snapshot(expected)
                    && expected["processId"] == self.process_id
                    && expected["processStartFingerprint"] == self.fingerprint
            })
            .ok_or("run_worker_process_identity_unavailable")?;
        self.assert_identity()?;
        Ok(run_id)
    }
    /// Lease-specific WriterCommand admission and error/outcome projection.
    pub fn command(
        &self,
        command: &Value,
        now: &str,
    ) -> std::result::Result<Value, LeaseCommandError> {
        match command["op"].as_str() {
            Some("lease-claim") => {
                let run = command["runId"].as_str().filter(|run| crate::valid_run(run));
                let identity = &command["runtimeIdentity"];
                let field = |key: &str| {
                    identity[key]
                        .as_str()
                        .filter(|s| !js_trim(s).is_empty() && s.encode_utf16().count() <= 200)
                };
                let (Some(run), Some(owner), Some(runtime)) =
                    (run, field("ownerId"), field("runtimeInstanceId"))
                else {
                    return Err(LeaseCommandError::not_submitted(
                        "durable_writer_input_invalid",
                    ));
                };
                self.claim(run, owner, runtime, now)
                .map_err(|error| {
                    if error.starts_with("run_worker_lease_held:") {
                        LeaseCommandError::not_submitted("durable_writer_lease_held")
                    } else {
                        LeaseCommandError::unknown("durable_writer_lease_failed")
                    }
                })
            }
            Some(op @ ("lease-refresh" | "lease-release")) => {
                let expected = &command["expected"];
                if !valid_snapshot(expected)
                    || expected["processId"] != self.process_id
                    || expected["processStartFingerprint"] != self.fingerprint
                {
                    return Err(LeaseCommandError::not_submitted(
                        "durable_writer_lease_identity_refused",
                    ));
                }
                let status = if op == "lease-refresh" {
                    self.refresh(expected, now)
                } else {
                    self.release(expected)
                }
                .map_err(|_| LeaseCommandError::unknown("durable_writer_lease_failed"))?;
                Ok(json!({"kind":"lease","status":status}))
            }
            _ => Err(LeaseCommandError::not_submitted(
                "durable_writer_input_invalid",
            )),
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
pub struct LeaseCommandError {
    pub code: &'static str,
    pub outcome: &'static str,
}
impl LeaseCommandError {
    fn not_submitted(code: &'static str) -> Self {
        Self {
            code,
            outcome: "not_submitted",
        }
    }
    fn unknown(code: &'static str) -> Self {
        Self {
            code,
            outcome: "unknown",
        }
    }
}
fn require_identity<'a>(value: &'a str, label: &str) -> Result<&'a str> {
    let value = js_trim(value);
    if value.is_empty() || value.encode_utf16().count() > 200 {
        return Err(format!("run_worker_lease_{label}_invalid"));
    }
    Ok(value)
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn fingerprint_valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn canonical_time(value: &str) -> Result<String> {
    let date = DateTime::parse_from_rfc3339(value)
        .map_err(|_| "run_worker_lease_time_invalid".to_owned())?;
    let canonical = date
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    if canonical != value {
        return Err("run_worker_lease_time_invalid".into());
    }
    Ok(canonical)
}
pub fn valid_snapshot(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let required = [
        "v",
        "runId",
        "ownerId",
        "runtimeInstanceId",
        "processId",
        "processStartFingerprint",
        "token",
        "acquiredAt",
        "heartbeatAt",
        "expiresAt",
    ];
    if object.len() != required.len() + usize::from(object.contains_key("processScope"))
        || !required.iter().all(|key| object.contains_key(*key))
    {
        return false;
    }
    value["v"] == 1
        && value["runId"].as_str().is_some_and(crate::valid_run)
        && ["ownerId", "runtimeInstanceId"]
            .iter()
            .all(|key| value[key].as_str().is_some_and(|s| !s.is_empty()))
        && value["processId"]
            .as_u64()
            .is_some_and(|pid| pid > 0 && pid <= 9_007_199_254_740_991)
        && object
            .get("processScope")
            .is_none_or(|v| v == "shared_runtime" || v == "exclusive_run")
        && value["processStartFingerprint"]
            .as_str()
            .is_some_and(fingerprint_valid)
        && value["token"].as_str().is_some_and(|s| {
            s.len() == 36
                && s.bytes()
                    .all(|c| c == b'-' || c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        })
        && ["acquiredAt", "heartbeatAt", "expiresAt"]
            .iter()
            .all(|key| {
                value[key]
                    .as_str()
                    .is_some_and(|s| canonical_time(s).is_ok())
            })
}
enum Snapshot {
    Missing,
    Invalid,
    Valid(Value),
}
fn read_snapshot(path: &Path) -> Snapshot {
    match disk::optional(path) {
        Ok(None) => Snapshot::Missing,
        Ok(Some(v)) if valid_snapshot(&v) => Snapshot::Valid(v),
        _ => Snapshot::Invalid,
    }
}
fn classify(snapshot: &Snapshot, now: &str) -> &'static str {
    let lease = match snapshot {
        Snapshot::Missing => return "missing",
        Snapshot::Invalid => return "unknown",
        Snapshot::Valid(v) => v,
    };
    let expires = lease["expiresAt"].as_str().and_then(|s| crate::time(s).ok());
    let (Some(expires), Ok(now)) = (expires, crate::time(now)) else {
        return "unknown";
    };
    if expires > now {
        return "live";
    }
    let Some(pid) = lease["processId"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
    else {
        return "unknown";
    };
    match identity::observe(pid) {
        identity::Process::Dead => "dead",
        identity::Process::Live(Some(g)) if fingerprint_valid(&g) => {
            if lease["processStartFingerprint"] == g {
                "live"
            } else {
                "dead"
            }
        }
        _ => "unknown",
    }
}
/// Whether another process that is not provably gone holds the run's worker lease.
pub(crate) fn held_by_another_process(root: &Path, run: &str, now: &str) -> bool {
    let snapshot = read_snapshot(&root.join("worker-leases").join(format!("{run}.worker.json")));
    matches!(&snapshot, Snapshot::Valid(lease) if lease["processId"] != std::process::id())
        && classify(&snapshot, now) != "dead"
}
fn same_owner(current: &Value, expected: &Value) -> bool {
    [
        "token",
        "runId",
        "ownerId",
        "runtimeInstanceId",
        "processId",
        "processStartFingerprint",
    ]
    .iter()
    .all(|key| current[key] == expected[key])
}
fn worker_lock(path: &Path) -> Result<disk::Lock> {
    disk::plain(path)?;
    fs::create_dir_all(path.parent().ok_or("run_worker_lease_path_invalid")?).map_err(disk::err)?;
    disk::plain(path)?;
    disk::Lock::take_for_append(path.with_extension("json.lock")).map(disk::Lock::for_worker).map_err(|error| {
        if error == "journal_lock_held" {
            "run_worker_lease_lock_held".into()
        } else {
            error
        }
    })
}
