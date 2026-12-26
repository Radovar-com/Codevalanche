//! `POST /api/codevalanche-desktop/connections/configuration`: the managed
//! configuration of a connection (a local endpoint's first configuration, a
//! label or run policy patch, a delete that detaches it) and its store
//! (`managed-connection-configuration/state.json` with its anchor and locks).
use super::{
    fsx,
    identity::{self, Env},
    ojson::{self, write_string_wtf, J},
    schema::{self, exact, instance_id, revision, zod_uuid},
};
use crate::{local_ai, Context};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

pub const PATH: &str = "/api/codevalanche-desktop/connections/configuration";
const UNAVAILABLE: &str = "managed_configuration_unavailable";
const NOT_FOUND: &str = "managed_configuration_connection_not_found";
const MAX_JSON: u64 = 512 * 1024;
const MAX_SAFE: u64 = 9_007_199_254_740_991;

/// `new Error("managed_configuration_pending")` and the other thrown codes.
type Code = &'static str;

// ---------------------------------------------------------------- the store

#[derive(Clone, Debug, PartialEq)]
struct Record {
    connection_id: String,
    source_key: String,
    revision: u64,
    label: Option<String>,
    enabled: bool,
    detached: bool,
    policy_revision: Option<u64>,
    /// A record built by the route lists `policyRevision` after `revision`; one
    /// read back from the file lists it last, as the schema does.
    fresh_order: bool,
}
#[derive(Clone, Debug, PartialEq)]
struct Receipt {
    request_id: String,
    fingerprint: String,
    connection_id: String,
}
#[derive(Clone, Debug, PartialEq)]
struct State {
    store_id: String,
    entries: Vec<Record>,
    requests: Vec<Receipt>,
}

/// zod 4 counts a string's length in code points (`[...value].length`), not UTF-16 units.
fn utf16_at_most(value: &str, max: usize) -> bool {
    value.chars().count() <= max
}
fn source_key_ok(value: &str) -> bool {
    if let Some(slot) = value.strip_prefix("slot:") {
        return identity::SLOTS.contains(&slot);
    }
    let Some(rest) = value.strip_prefix("profile:") else { return false };
    let Some((harness, profile)) = rest.split_once(':') else { return false };
    matches!(harness, "codex" | "claude-code")
        && profile.strip_prefix("acct_").is_some_and(|h| h.len() == 8 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

fn parse_record(value: &J) -> Option<Record> {
    let entries = exact(value, &["connectionId", "sourceKey", "revision", "label", "enabledForNewRuns", "detached"], &["policyRevision"])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    let label = match field("label")? {
        J::Null => None,
        J::Str(s) if utf16_at_most(s, 256) => Some(s.clone()),
        _ => return None,
    };
    Some(Record {
        connection_id: instance_id(field("connectionId")?)?,
        source_key: field("sourceKey")?.as_str().filter(|s| source_key_ok(s)).map(str::to_owned)?,
        revision: revision(field("revision")?)?,
        label,
        enabled: schema::boolean(field("enabledForNewRuns")?)?,
        detached: schema::boolean(field("detached")?)?,
        policy_revision: match field("policyRevision") {
            Some(v) => Some(revision(v)?),
            None => None,
        },
        fresh_order: false,
    })
}
fn parse_receipt(value: &J) -> Option<Receipt> {
    let entries = exact(value, &["requestId", "fingerprint", "connectionId"], &[])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    Some(Receipt {
        request_id: field("requestId")?.as_str().filter(|s| zod_uuid(s)).map(str::to_owned)?,
        fingerprint: field("fingerprint")?.as_str().filter(|s| utf16_at_most(s, 1024)).map(str::to_owned)?,
        connection_id: instance_id(field("connectionId")?)?,
    })
}
fn unique<T: Ord + Clone>(mut values: impl Iterator<Item = T>) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    values.all(|v| seen.insert(v))
}
/// The refinement of `State`: nothing repeats.
fn consistent(state: &State) -> bool {
    state.entries.len() <= 1024
        && state.requests.len() <= 256
        && unique(state.entries.iter().map(|r| r.connection_id.clone()))
        && unique(state.entries.iter().map(|r| r.source_key.clone()))
        && unique(state.requests.iter().map(|r| r.request_id.clone()))
}
fn parse_state(value: &J) -> Option<State> {
    let entries = exact(value, &["schemaVersion", "storeId", "entries", "requests"], &[])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    if !matches!(field("schemaVersion")?, J::Num(n) if *n == 1.0) {
        return None;
    }
    let (J::Arr(rows), J::Arr(receipts)) = (field("entries")?, field("requests")?) else { return None };
    let state = State {
        store_id: field("storeId")?.as_str().filter(|s| zod_uuid(s)).map(str::to_owned)?,
        entries: rows.iter().map(parse_record).collect::<Option<_>>()?,
        requests: receipts.iter().map(parse_receipt).collect::<Option<_>>()?,
    };
    consistent(&state).then_some(state)
}
fn parse_anchor(value: &J) -> Option<String> {
    let entries = exact(value, &["schemaVersion", "storeId"], &[])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    if !matches!(field("schemaVersion")?, J::Num(n) if *n == 1.0) {
        return None;
    }
    field("storeId")?.as_str().filter(|s| zod_uuid(s)).map(str::to_owned)
}

pub(super) fn json_string(out: &mut String, value: &str) {
    write_string_wtf(out, value);
}
fn serialize_state(state: &State) -> String {
    let mut out = String::from("{\"schemaVersion\":1,\"storeId\":");
    json_string(&mut out, &state.store_id);
    out.push_str(",\"entries\":[");
    for (index, row) in state.entries.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"connectionId\":");
        json_string(&mut out, &row.connection_id);
        out.push_str(",\"sourceKey\":");
        json_string(&mut out, &row.source_key);
        out.push_str(&format!(",\"revision\":{}", row.revision));
        let policy = |out: &mut String| {
            if let Some(p) = row.policy_revision {
                out.push_str(&format!(",\"policyRevision\":{p}"));
            }
        };
        if row.fresh_order {
            policy(&mut out);
        }
        out.push_str(",\"label\":");
        match &row.label {
            Some(label) => json_string(&mut out, label),
            None => out.push_str("null"),
        }
        out.push_str(&format!(",\"enabledForNewRuns\":{},\"detached\":{}", row.enabled, row.detached));
        if !row.fresh_order {
            policy(&mut out);
        }
        out.push('}');
    }
    out.push_str("],\"requests\":[");
    for (index, receipt) in state.requests.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"requestId\":");
        json_string(&mut out, &receipt.request_id);
        out.push_str(",\"fingerprint\":");
        json_string(&mut out, &receipt.fingerprint);
        out.push_str(",\"connectionId\":");
        json_string(&mut out, &receipt.connection_id);
        out.push('}');
    }
    out.push_str("]}");
    out
}

struct Locations {
    user_data: PathBuf,
    root: PathBuf,
    anchor: PathBuf,
}
/// `paths(env)`: the declared root must be a real directory.
fn paths(env: &Env) -> Result<Locations, Code> {
    let user_data = env.absolute().ok_or(UNAVAILABLE)?;
    if !fsx::real_directory(&user_data) {
        return Err(UNAVAILABLE);
    }
    Ok(Locations {
        root: fsx::join(&user_data, "managed-connection-configuration"),
        anchor: fsx::join(&user_data, "managed-connection-configuration.anchor.json"),
        user_data,
    })
}
/// Write-side doors may create the declared root itself; reads never do.
fn writable_paths(env: &Env) -> Result<Locations, Code> {
    if let Some(user_data) = env.absolute() {
        if !fsx::exists(&user_data).map_err(|_| UNAVAILABLE)? {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&user_data).map_err(|_| UNAVAILABLE)?;
        }
    }
    paths(env)
}
fn exists(path: &std::path::Path) -> Result<bool, Code> {
    fsx::exists(path).map_err(|_| UNAVAILABLE)
}
fn real_directory(path: &std::path::Path) -> Result<(), Code> {
    if fsx::real_directory(path) {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

fn read_store(env: &Env) -> Result<Option<State>, Code> {
    // A declared user-data root that does not exist yet holds no policy record at
    // all: that is the legacy (nothing configured) answer, not tampering.
    if let Some(declared) = env.declared() {
        let path = PathBuf::from(declared);
        if path.is_absolute() && !exists(&path)? {
            return Ok(None);
        }
    }
    let location = paths(env)?;
    let (has_anchor, has_root) = (exists(&location.anchor)?, exists(&location.root)?);
    if !has_anchor && !has_root {
        return Ok(None);
    }
    if !has_root {
        return Err(UNAVAILABLE);
    }
    real_directory(&location.root)?;
    let file = fsx::join(&location.root, "state.json");
    let has_file = exists(&file)?;
    if !has_anchor && !has_file {
        return Ok(None);
    }
    if !has_anchor || !has_file {
        return Err(UNAVAILABLE);
    }
    let anchor = fsx::read_json_file(&location.anchor, MAX_JSON).map_err(|_| UNAVAILABLE)?;
    let state = fsx::read_json_file(&file, MAX_JSON).map_err(|_| UNAVAILABLE)?;
    let (Some(anchor), Some(state)) = (parse_anchor(&anchor), parse_state(&state)) else { return Err(UNAVAILABLE) };
    if state.store_id != anchor {
        return Err(UNAVAILABLE);
    }
    paths(env)?;
    real_directory(&location.root)?;
    Ok(Some(state))
}

/// n10 native rule (Maintainer, 15 Nov 2026, 15:43Z): when the store cannot be read,
/// agents start as in their terminal and the owner is told (the feed marks the
/// policy `configuration_unreadable`). While this app stays open, the last store
/// it read still decides, so a source he turned off stays off until a restart.
fn last_good_memory() -> &'static std::sync::Mutex<std::collections::HashMap<PathBuf, State>> {
    static LAST: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<PathBuf, State>>> = std::sync::OnceLock::new();
    LAST.get_or_init(Default::default)
}
#[cfg(test)]
pub(crate) fn forget_last_good_in_memory(env: &Env) {
    if let Ok(location) = paths(env) {
        last_good_memory().lock().unwrap_or_else(|e| e.into_inner()).remove(&location.root);
    }
}
/// `read_store` for deciding a run: a store read now is remembered; one that
/// cannot be read falls back to the last one this process read; `Err` when it
/// read none (the caller then lets the CLI start as in its terminal).
fn read_store_for_runs(env: &Env) -> Result<Option<State>, Code> {
    let key = paths(env).ok().map(|l| l.root);
    match read_store(env) {
        Ok(state) => {
            if let (Some(key), Some(state)) = (key, state.as_ref()) {
                last_good_memory().lock().unwrap_or_else(|e| e.into_inner()).insert(key, state.clone());
            }
            Ok(state)
        }
        Err(code) => {
            let remembered = key.and_then(|k| last_good_memory().lock().unwrap_or_else(|e| e.into_inner()).get(&k).cloned());
            match remembered {
                Some(state) => {
                    eprintln!("[codevalanche] managed connection policy unreadable; the last readable one still decides");
                    Ok(Some(state))
                }
                None => Err(code),
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum Snapshot {
    Legacy,
    Current,
    Invalid,
}
/// `readCodevalancheDesktopManagedConnectionConfiguration(env).state`.
fn snapshot(env: &Env) -> Snapshot {
    if env.declared().is_none() {
        return Snapshot::Legacy;
    }
    match read_store(env) {
        Ok(Some(_)) => Snapshot::Current,
        Ok(None) => Snapshot::Legacy,
        Err(_) => Snapshot::Invalid,
    }
}

/// One row of the managed store as the authentication source reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    pub connection_id: String,
    pub source_key: String,
    pub revision: u64,
    pub policy_revision: Option<u64>,
    pub detached: bool,
}
/// `readCodevalancheDesktopManagedConnectionConfiguration(env)`: the rows, or
/// `None` when the store is invalid. No declared root, or no store, has no rows.
pub fn read_policy(env: &Env) -> Option<Vec<Policy>> {
    if env.declared().is_none() {
        return Some(Vec::new());
    }
    match read_store(env) {
        Ok(Some(state)) => Some(
            state
                .entries
                .into_iter()
                .map(|r| Policy {
                    connection_id: r.connection_id,
                    source_key: r.source_key,
                    revision: r.revision,
                    policy_revision: r.policy_revision,
                    detached: r.detached,
                })
                .collect(),
        ),
        Ok(None) => Some(Vec::new()),
        Err(_) => None,
    }
}

/// [`read_policy`] for deciding a run: an unreadable store falls back to the
/// last readable one; `None` only when none was ever readable.
pub fn read_policy_for_runs(env: &Env) -> Option<Vec<Policy>> {
    if env.declared().is_none() {
        return Some(Vec::new());
    }
    read_store_for_runs(env).ok().map(|state| state.map(policy_rows).unwrap_or_default())
}
fn policy_rows(state: State) -> Vec<Policy> {
    state
        .entries
        .into_iter()
        .map(|r| Policy { connection_id: r.connection_id, source_key: r.source_key, revision: r.revision, policy_revision: r.policy_revision, detached: r.detached })
        .collect()
}

// Only the registry is process-wide. The permit spans one source, including
// the interval between a failed unlink and the next attempt to finish it.
enum SourceState {
    Busy(std::thread::ThreadId),
    Retired(fsx::SourceProof),
}
type Gates = (std::sync::Mutex<std::collections::HashMap<PathBuf, SourceState>>, std::sync::Condvar);

fn fence_gate() -> &'static Gates {
    static GATE: std::sync::OnceLock<Gates> = std::sync::OnceLock::new();
    GATE.get_or_init(Default::default)
}

struct GateHold {
    path: PathBuf,
    proof: Option<fsx::SourceProof>,
    // As with the original MutexGuard, the thread that entered must leave.
    _local: std::marker::PhantomData<std::sync::MutexGuard<'static, ()>>,
}

impl GateHold {
    fn enter(path: PathBuf) -> Result<Self, Code> {
        let (gates, ready) = fence_gate();
        let mut states = gates.lock().unwrap_or_else(|e| e.into_inner());
        let me = std::thread::current().id();
        while matches!(states.get(&path), Some(SourceState::Busy(_))) {
            // Neither wait on our own permit nor nest a wait under another permit.
            if states.values().any(|s| matches!(s, SourceState::Busy(owner) if *owner == me)) {
                return Err("managed_configuration_pending");
            }
            states = ready.wait(states).unwrap_or_else(|e| e.into_inner());
        }
        let proof = match states.insert(path.clone(), SourceState::Busy(me)) {
            Some(SourceState::Retired(proof)) => Some(proof),
            _ => None,
        };
        Ok(Self { path, proof, _local: std::marker::PhantomData })
    }

    fn finish_release(&mut self, env: &Env) -> Result<(), Code> {
        let Some(proof) = &self.proof else { return Ok(()) };
        let mut pauses = [10, 30, 80].into_iter();
        loop {
            if paths(env).is_ok() && proof.remove(&self.path).is_ok() {
                self.proof = None;
                return Ok(());
            }
            let Some(ms) = pauses.next() else { return Err("managed_configuration_pending") };
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
    }
}

impl Drop for GateHold {
    fn drop(&mut self) {
        let (gates, ready) = fence_gate();
        let mut states = gates.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(proof) = self.proof.take() {
            states.insert(self.path.clone(), SourceState::Retired(proof));
        } else {
            states.remove(&self.path);
        }
        drop(states);
        ready.notify_all();
    }
}
/// One row of the managed store as the configured-connection inventory overlays it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Overlay {
    pub connection_id: String,
    pub source_key: String,
    pub revision: u64,
    pub label: Option<String>,
    pub enabled_for_new_runs: bool,
    pub detached: bool,
}
/// [`read_policy`] with the label and the new-run switch; `None` when the store is invalid.
pub fn read_overlay(env: &Env) -> Option<Vec<Overlay>> {
    if env.declared().is_none() {
        return Some(Vec::new());
    }
    match read_store(env) {
        Ok(Some(state)) => Some(
            state
                .entries
                .into_iter()
                .map(|r| Overlay {
                    connection_id: r.connection_id,
                    source_key: r.source_key,
                    revision: r.revision,
                    label: r.label,
                    enabled_for_new_runs: r.enabled,
                    detached: r.detached,
                })
                .collect(),
        ),
        Ok(None) => Some(Vec::new()),
        Err(_) => None,
    }
}

/// The exact source mutex: policy mutations and a fresh native input cannot cross.
pub(super) struct Fence {
    file: Option<fs::File>,
    env: Env,
    gate: GateHold,
}
impl Fence {
    pub(super) fn acquire(env: &Env, source_key: &str) -> Result<Self, Code> {
        let location = writable_paths(env)?;
        let digest: String = Sha256::digest(source_key.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let root = fsx::realpath(&location.user_data).map_err(|_| UNAVAILABLE)?;
        let path = fsx::join(&root, &format!("managed-connection-source-{digest}.lock"));
        let mut gate = GateHold::enter(path)?;
        gate.finish_release(env)?;
        // The root may have changed while waiting. Never open under a different one.
        let current = paths(env)?;
        if fsx::realpath(&current.user_data).map_err(|_| UNAVAILABLE)? != root {
            return Err(UNAVAILABLE);
        }
        let (file, proof) = fsx::open_source_lock(&gate.path)?;
        gate.proof = Some(proof);
        Ok(Self { file: Some(file), env: env.clone(), gate })
    }

    pub(super) fn release(self) {
        drop(self);
    }
}

impl Drop for Fence {
    fn drop(&mut self) {
        drop(self.file.take());
        let _ = self.gate.finish_release(&self.env);
    }
}

/// Exclusive private lock + atomic replacement; never repairs or replaces malformed state.
/// [`read_overlay`] for deciding a run: an unreadable store falls back to the
/// last readable one; `None` only when none was ever readable. The feed keeps
/// using [`read_overlay`], so an unreadable store still shows as invalid.
pub fn read_overlay_for_runs(env: &Env) -> Option<Vec<Overlay>> {
    if env.declared().is_none() {
        return Some(Vec::new());
    }
    read_store_for_runs(env).ok().map(|state| {
        state
            .map(|state| {
                state
                    .entries
                    .into_iter()
                    .map(|r| Overlay { connection_id: r.connection_id, source_key: r.source_key, revision: r.revision, label: r.label, enabled_for_new_runs: r.enabled, detached: r.detached })
                    .collect()
            })
            .unwrap_or_default()
    })
}

fn mutate<T>(
    env: &Env,
    source_key: &str,
    change: impl FnOnce(&mut State) -> Result<(bool, T), Code>,
) -> Result<T, Code> {
    let location = writable_paths(env)?;
    if exists(&location.root)? {
        real_directory(&location.root)?;
    } else {
        fs::create_dir(&location.root).map_err(|_| UNAVAILABLE)?;
    }
    fsx::ensure_private_directory(&location.root).map_err(|_| UNAVAILABLE)?;
    paths(env)?;
    real_directory(&location.root)?;
    let source = Fence::acquire(env, source_key)?;
    let lock = fsx::join(&location.root, "writer.lock");
    let lock_file = match fsx::open_owned_lock(&lock) {
        Ok(file) => file,
        Err(code) => {
            source.release();
            return Err(code);
        }
    };
    let owned_lock = fsx::fstat(&lock_file);
    let temp = fsx::join(&location.root, &format!("state.{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<T, Code> {
        let prior = read_store(env)?;
        let mut state = prior.clone().unwrap_or_else(|| State {
            store_id: uuid::Uuid::new_v4().to_string(),
            entries: Vec::new(),
            requests: Vec::new(),
        });
        let (changed, value) = change(&mut state)?;
        if !changed {
            return Ok(value);
        }
        // `State.parse(state)`: a revision past the safe integers, a repeated
        // source, too many rows.
        let safe = state.entries.iter().all(|r| r.revision <= MAX_SAFE && r.policy_revision.is_none_or(|p| p <= MAX_SAFE));
        if !safe || !consistent(&state) {
            return Err(UNAVAILABLE);
        }
        // Anchor first: an interrupted first write cannot turn a lost policy into legacy defaults.
        if prior.is_none() {
            let mut anchor = String::from("{\"schemaVersion\":1,\"storeId\":");
            json_string(&mut anchor, &state.store_id);
            anchor.push_str("}\n");
            fsx::write_exclusive(&location.anchor, anchor.as_bytes()).map_err(|_| UNAVAILABLE)?;
        }
        fsx::write_exclusive(&temp, format!("{}\n", serialize_state(&state)).as_bytes()).map_err(|_| UNAVAILABLE)?;
        paths(env)?;
        real_directory(&location.root)?;
        if let Some(prior) = &prior {
            if read_store(env)?.as_ref() != Some(prior) {
                return Err(UNAVAILABLE);
            }
        }
        codevalanche_fs_atomic::atomic::move_entry(&temp, &fsx::join(&location.root, "state.json")).map_err(|_| UNAVAILABLE)?;
        Ok(value)
    })();
    let _ = fs::remove_file(&temp);
    drop(lock_file);
    if let Ok(owned) = owned_lock {
        fsx::remove_if_owned(&lock, &owned);
    }
    source.release();
    result
}

// ---------------------------------------------------------- what the flows need

/// The exact source mutex of one source (`acquireCodevalancheDesktopManagedConnectionSourceFence`).
/// Held for a moment around a read-compare-write of a flow store, never across a wait.
pub struct SourceFence(Fence);
impl SourceFence {
    pub fn release(self) {
        self.0.release();
    }
}
/// `Source.parse(sourceKey)` and then the fence; a contended or unusable source is an error.
pub fn acquire_source_fence(env: &Env, source_key: &str) -> Result<SourceFence, Code> {
    if !source_key_ok(source_key) {
        return Err(UNAVAILABLE);
    }
    Fence::acquire(env, source_key).map(SourceFence)
}

/// `isCodevalancheDesktopManagedConnectionDetached`.
pub fn is_detached(env: &Env, connection_id: &str) -> bool {
    read_policy(env).is_some_and(|rows| rows.iter().any(|row| row.connection_id == connection_id && row.detached))
}

/// `reattachCodevalancheDesktopNativeSetupSource`: the explicit Add of a detached native source.
pub fn reattach_native_source(env: &Env, source: &str, connection_id: &str, request_id: &str) -> Result<(), Code> {
    let source_key = format!("slot:{source}");
    let mut fingerprint = String::from("{\"action\":\"reattach_native\",\"source\":");
    json_string(&mut fingerprint, source);
    fingerprint.push_str(",\"connectionId\":");
    json_string(&mut fingerprint, connection_id);
    fingerprint.push('}');
    mutate(env, &source_key, |state| {
        if identity::read_slot(env, source).as_deref() != Some(connection_id) {
            return Err("managed_configuration_connection_changed");
        }
        if let Some(previous) = state.requests.iter().find(|r| r.request_id == request_id) {
            if previous.fingerprint != fingerprint || previous.connection_id != connection_id {
                return Err("managed_configuration_request_conflict");
            }
            return Ok((false, ()));
        }
        let Some(position) = state.entries.iter().position(|r| r.source_key == source_key && r.connection_id == connection_id && r.detached) else {
            return Ok((false, ()));
        };
        if state.requests.len() >= 256 {
            return Err("managed_configuration_pending");
        }
        let record = &mut state.entries[position];
        let policy = record.policy_revision.unwrap_or(record.revision);
        record.revision += 1;
        record.policy_revision = Some(policy + 1);
        record.detached = false;
        record.enabled = true;
        state.requests.push(Receipt { request_id: request_id.to_owned(), fingerprint, connection_id: connection_id.to_owned() });
        Ok((true, ()))
    })
}

// ---------------------------------------------------------------- the action

#[derive(Debug)]
enum Action {
    ConfigureLocal { slot: String, request_id: String, label: Option<String> },
    Patch { connection_id: String, expected_revision: u64, label: Option<String>, enabled: Option<bool> },
    Delete { connection_id: String, expected_revision: u64 },
}

fn label_of(value: Option<&J>) -> Option<Option<String>> {
    match value {
        None => Some(None),
        Some(J::Str(s)) if utf16_at_most(s, 256) => Some(Some(s.clone())),
        _ => None,
    }
}
/// `CodevalancheManagedConnectionConfigurationActionSchema`.
fn parse_action(value: &J) -> Option<Action> {
    let J::Obj(_) = value else { return None };
    let get = |key: &str| value.get(key);
    match get("action")?.as_str()? {
        "configure_local" => {
            let entries = exact(value, &["action", "slot", "requestId"], &["label"])?;
            let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
            let slot = field("slot")?.as_str().filter(|s| ["creator-local", "lmstudio", "openai-compatible-local"].contains(s))?;
            Some(Action::ConfigureLocal {
                slot: slot.to_owned(),
                request_id: field("requestId")?.as_str().filter(|s| zod_uuid(s)).map(str::to_owned)?,
                label: label_of(field("label"))?,
            })
        }
        "patch" => {
            let entries = exact(value, &["action", "connectionId", "expectedRevision", "patch"], &[])?;
            let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
            let patch = field("patch")?;
            let fields = exact(patch, &[], &["label", "enabledForNewRuns"])?;
            if fields.is_empty() {
                return None;
            }
            let pick = |key: &str| fields.iter().find(|(k, _)| k == key).map(|(_, v)| v);
            Some(Action::Patch {
                connection_id: instance_id(field("connectionId")?)?,
                expected_revision: revision(field("expectedRevision")?)?,
                label: label_of(pick("label"))?,
                enabled: match pick("enabledForNewRuns") {
                    None => None,
                    Some(v) => Some(schema::boolean(v)?),
                },
            })
        }
        "delete" => {
            let entries = exact(value, &["action", "connectionId", "expectedRevision"], &[])?;
            let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
            Some(Action::Delete {
                connection_id: instance_id(field("connectionId")?)?,
                expected_revision: revision(field("expectedRevision")?)?,
            })
        }
        _ => None,
    }
}

struct Target {
    connection_id: String,
    source_key: String,
}
/// `resolveTarget`: an account home first, then a native slot, by the identity each holds today.
fn resolve_target(env: &Env, connection_id: &str) -> Option<Target> {
    for (harness, _) in identity::HARNESSES {
        if let Some(profile) = identity::configured_profiles(env, harness).into_iter().find(|p| p.configured_connection_id == connection_id) {
            return Some(Target { connection_id: connection_id.into(), source_key: format!("profile:{}:{}", profile.harness_id, profile.profile_id) });
        }
    }
    identity::SLOTS
        .iter()
        .find(|slot| identity::read_slot(env, slot).as_deref() == Some(connection_id))
        .map(|slot| Target { connection_id: connection_id.into(), source_key: format!("slot:{slot}") })
}

struct Outcome {
    connection_id: String,
    revision: u64,
    enabled: bool,
    detached: bool,
}
fn outcome(row: &Record) -> Outcome {
    Outcome { connection_id: row.connection_id.clone(), revision: row.revision, enabled: row.enabled, detached: row.detached }
}

/// `executeCodevalancheDesktopManagedConnectionConfiguration`, after the action parsed.
fn execute(env: &Env, settings: &serde_json::Value, action: &Action) -> Result<Outcome, Code> {
    if snapshot(env) == Snapshot::Invalid {
        return Err(UNAVAILABLE);
    }
    let target = match action {
        Action::ConfigureLocal { slot, .. } => {
            let endpoint = settings["providers"]
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["providerId"].as_str() == Some(slot.as_str())))
                .and_then(|row| row["baseUrlOverride"].as_str())
                .map(crate::trim_ecma)
                .filter(|text| !text.is_empty());
            if !endpoint.is_some_and(|text| local_ai::endpoint_accepted(slot, text)) {
                return Err("managed_configuration_local_endpoint_invalid");
            }
            let connection_id = identity::ensure_slot(env, slot).ok_or(UNAVAILABLE)?;
            resolve_target(env, &connection_id)
        }
        Action::Patch { connection_id, .. } | Action::Delete { connection_id, .. } => resolve_target(env, connection_id),
    };
    let captured = target.ok_or(NOT_FOUND)?;
    let source_key = captured.source_key.clone();
    mutate(env, &source_key, |state| {
        if resolve_target(env, &captured.connection_id).is_none_or(|t| t.source_key != captured.source_key) {
            return Err(NOT_FOUND);
        }
        let previous = state.entries.iter().find(|r| r.connection_id == captured.connection_id).cloned();
        if previous.as_ref().is_some_and(|p| p.source_key != captured.source_key) {
            return Err(UNAVAILABLE);
        }
        let base = previous.unwrap_or_else(|| Record {
            connection_id: captured.connection_id.clone(),
            source_key: captured.source_key.clone(),
            revision: 0,
            label: None,
            enabled: true,
            detached: false,
            policy_revision: Some(0),
            fresh_order: true,
        });
        let policy = base.policy_revision.unwrap_or(base.revision);
        let next = match action {
            Action::ConfigureLocal { slot, request_id, label } => {
                let trimmed = label.as_deref().map(crate::trim_ecma);
                let mut fingerprint_input = String::from("[");
                json_string(&mut fingerprint_input, slot);
                fingerprint_input.push(',');
                match trimmed {
                    Some(text) => json_string(&mut fingerprint_input, text),
                    None => fingerprint_input.push_str("null"),
                }
                fingerprint_input.push(']');
                let fingerprint: String = Sha256::digest(fingerprint_input.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
                if let Some(receipt) = state.requests.iter().find(|r| &r.request_id == request_id) {
                    if receipt.fingerprint != fingerprint || receipt.connection_id != captured.connection_id {
                        return Err("managed_configuration_request_conflict");
                    }
                    return Ok((false, outcome(&base)));
                }
                if state.requests.len() >= 256 {
                    return Err("managed_configuration_pending");
                }
                let next = Record {
                    revision: base.revision + 1,
                    policy_revision: Some(policy + u64::from(base.detached)),
                    detached: false,
                    enabled: if base.detached { true } else { base.enabled },
                    label: match trimmed {
                        None => base.label.clone(),
                        Some(text) if text.is_empty() => None,
                        Some(text) => Some(text.to_owned()),
                    },
                    ..base.clone()
                };
                state.requests.push(Receipt { request_id: request_id.clone(), fingerprint, connection_id: captured.connection_id.clone() });
                next
            }
            Action::Patch { expected_revision, label, enabled, .. } => {
                if base.revision != *expected_revision {
                    return Err("managed_configuration_revision_conflict");
                }
                if base.detached {
                    return Err("managed_configuration_connection_detached");
                }
                let changes_enabled = enabled.is_some_and(|e| e != base.enabled);
                Record {
                    revision: base.revision + 1,
                    policy_revision: Some(policy + u64::from(changes_enabled)),
                    label: match label.as_deref().map(crate::trim_ecma) {
                        None => base.label.clone(),
                        Some(text) if text.is_empty() => None,
                        Some(text) => Some(text.to_owned()),
                    },
                    enabled: enabled.unwrap_or(base.enabled),
                    ..base.clone()
                }
            }
            Action::Delete { expected_revision, .. } => {
                if base.revision != *expected_revision {
                    return Err("managed_configuration_revision_conflict");
                }
                if base.detached {
                    return Err("managed_configuration_connection_detached");
                }
                Record { revision: base.revision + 1, policy_revision: Some(policy + 1), detached: true, enabled: false, ..base.clone() }
            }
        };
        let result = outcome(&next);
        state.entries.retain(|r| r.connection_id != captured.connection_id);
        state.entries.push(next);
        Ok((true, result))
    })
}

// ---------------------------------------------------------------- the route

/// Whether `path` is this route, spelled either way the desktop serves it.
pub fn owns(path: &str) -> bool {
    path == PATH || path == "/api/creator-desktop/connections/configuration"
}

pub struct Reply {
    pub status: u16,
    pub body: String,
    pub no_store: bool,
}
fn refusal(status: u16, error: &str, issues: bool, no_store: bool) -> Reply {
    let mut body = String::from("{\"ok\":false,\"error\":");
    json_string(&mut body, error);
    if issues {
        body.push_str(",\"issues\":[{\"code\":\"invalid_json\",\"path\":[],\"message\":\"Request body is not valid JSON.\"}]");
    }
    body.push('}');
    Reply { status, body, no_store }
}
fn answer(result: Result<Outcome, Code>) -> Reply {
    match result {
        Ok(done) => {
            let mut body = String::from("{\"ok\":true,\"configuredConnectionId\":");
            json_string(&mut body, &done.connection_id);
            body.push_str(&format!(
                ",\"managedConfiguration\":{{\"revision\":{},\"enabledForNewRuns\":{}}},\"detached\":{},\"error\":null}}",
                done.revision, done.enabled, done.detached
            ));
            Reply { status: 200, body, no_store: true }
        }
        Err(code) => {
            let mut body = String::from("{\"ok\":false,\"configuredConnectionId\":null,\"managedConfiguration\":null,\"detached\":null,\"error\":");
            json_string(&mut body, code);
            body.push('}');
            let status = if code == NOT_FOUND { 404 } else { 409 };
            Reply { status, body, no_store: true }
        }
    }
}

/// `readCodevalancheRouteJsonObjectBody(request, { error })`: the body as a JSON
/// object, or the route's own refusal (400, `issues` only for text that is not JSON).
pub fn object_body(body: &[u8], invalid: &str) -> Result<J, Reply> {
    let Some(parsed) = ojson::parse_request_body_wtf(body) else {
        return Err(refusal(400, invalid, true, false));
    };
    if !matches!(parsed, J::Obj(_)) {
        return Err(refusal(400, invalid, false, false));
    }
    Ok(parsed)
}

/// The route's POST: `readCodevalancheRouteJsonObjectBody`, the action schema,
/// the Settings document, then the configuration.
pub fn serve(ctx: &Context, body: &[u8]) -> Reply {
    const INVALID: &str = "managed_configuration_request_invalid";
    let parsed = match object_body(body, INVALID) {
        Ok(parsed) => parsed,
        Err(reply) => return reply,
    };
    let Some(action) = parse_action(&parsed) else {
        return refusal(400, INVALID, false, false);
    };
    let Some(settings) = local_ai::settings_file(ctx) else {
        return refusal(409, "managed_configuration_settings_unavailable", false, false);
    };
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    answer(execute(&env, &settings, &action))
}

#[cfg(test)]
mod n10_last_good_tests {
    use super::*;

    /// While the app stays open, a broken store is decided by the last store
    /// it read (the owner's decision stands); after a restart nothing was read,
    /// so the CLI starts as in its terminal. The feed's strict read keeps
    /// reporting the store as invalid either way.
    #[test]
    fn a_broken_store_is_decided_by_the_last_read_until_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        // The crate's own realpath: on Windows `std::fs::canonicalize` returns a
        // verbatim `\\?\C:\...` path, which no real profile root is (W75N5).
        let root = fsx::realpath(dir.path()).unwrap();
        let env = Env::new(Some(root.to_str().unwrap()));
        mutate(&env, "slot:claude-primary", |state| {
            state.entries.push(Record {
                connection_id: "cvconn_00000001-0000-4000-8000-000000000001".into(),
                source_key: "slot:claude-primary".into(),
                revision: 1,
                label: None,
                enabled: false,
                detached: false,
                policy_revision: None,
                fresh_order: true,
            });
            Ok((true, ()))
        })
        .unwrap();
        assert!(!read_overlay_for_runs(&env).unwrap()[0].enabled_for_new_runs);
        std::fs::write(root.join("managed-connection-configuration/state.json"), "{ broken").unwrap();
        assert!(read_overlay(&env).is_none(), "the feed still sees an invalid store");
        let rows = read_overlay_for_runs(&env).expect("the last read decides while the app is open");
        assert!(!rows[0].enabled_for_new_runs, "the owner's decision stands");
        assert_eq!(read_policy_for_runs(&env).unwrap().len(), 1);
        forget_last_good_in_memory(&env);
        assert!(read_overlay_for_runs(&env).is_none(), "after a restart nothing was read: the caller lets the CLI start");
        assert!(!root.join("managed-connection-configuration.last-good.json").exists(), "nothing extra on disk");
    }
}
